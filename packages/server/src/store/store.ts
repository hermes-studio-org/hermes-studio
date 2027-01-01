// SQLite persistence via node:sqlite (Node >=22.5, zero deps).
// Design: sessions row carries `pid` (orphan-reclaim anchor, AC5);
// messages carry monotonic per-session `seq` (reconnect replay anchor, AC6).
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BackendId, EdgeKind, PlanSnapshot, SessionStage, SessionStatus, SideMessage, StatusNoteItem, StoredMessage, WatchAttentionView, WatchEventKind, WatchEventView, WatchObserverView, WatchReminderView, WatchState, WatchTargetView, WatchView, WatchMode, WatchSchedule, WatchPatrol, WatchWakePolicy, WatchSensorPolicy, WatchRunView, WatchWakeAttemptView, WatchWakeJobView, GoalView, GoalStepView, PlanProposalView, EvaluationView, LearnedRuleView, WatchFeedbackView, ObserverLookView, MorningBriefItem } from "../../../shared/src/index.js";
import type { BackendHandshake, BackendHealth, BackendKind, BackendRow } from "../acp/registry.js";
import { normalizeItems } from "../plan/plan.js";
import { DEFAULT_NATIVE_PLAN_SOURCE } from "../acp/backends.js";

/** Text that is genuinely NEW in `incoming`, given what we already accumulated.
 *
 *  Borrowed from hermes-studio (`agent-runner/coding-agent-run-manager.appendedTextDelta`), which
 *  hit the same upstream behaviour: the agent re-sends text it has already sent — a full snapshot of
 *  the message so far, or a re-emission of an earlier message as one block — so a naive append both
 *  duplicates content and splits one message into several rows.
 *
 *   · `next` starts with `existing`      → a snapshot: the new part is the tail
 *   · `next` overlaps `existing`'s end   → drop the overlap (≥16 chars, so a coincidence is not one)
 *   · otherwise                          → a genuine delta
 */
function appendedTextDelta(existing: string, next: string): string {
  if (!existing || !next) return next;
  if (next.startsWith(existing)) return next.slice(existing.length);
  const max = Math.min(existing.length, next.length);
  for (let length = max; length >= 16; length--) {
    if (existing.endsWith(next.slice(0, length))) return next.slice(length);
  }
  return next;
}

/** All whitespace removed: the agent's re-emissions differ from our accumulation by formatting only
 *  (a leading blank line, a trailing space), so containment has to be tested on the content. */
function normalizeText(s: string): string {
  return s.replace(/\s+/g, "");
}

/** ACP `tool_diff_content` block: the conversation's only durable copy of an edit's diff. */
function isDiffBlock(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && (v as { type?: unknown }).type === "diff");
}

function diffBlockKey(block: Record<string, unknown>): string {
  return JSON.stringify([block.path ?? "", block.oldText ?? "", block.newText ?? ""]);
}

/** Shallow merge for `tool_call_update`, except `content`: a completion frame often carries
 *  result prose only, and shallow-spreading it used to drop the diff block the start frame
 *  sent — so a refresh/history replay lost the real diff. Keep any diff blocks the update did
 *  not restate, appended after the new content. */
function mergeToolPayload(previous: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...previous, ...incoming };
  const prevContent = Array.isArray(previous.content) ? previous.content : [];
  const prevDiffs = prevContent.filter(isDiffBlock);
  if (!prevDiffs.length || !("content" in incoming)) return merged;
  if (incoming.content != null && !Array.isArray(incoming.content)) return merged;
  const nextContent = Array.isArray(incoming.content) ? incoming.content : [];
  const nextKeys = new Set(nextContent.filter(isDiffBlock).map(diffBlockKey));
  const missing = prevDiffs.filter((d) => !nextKeys.has(diffBlockKey(d)));
  if (missing.length) merged.content = [...nextContent, ...missing];
  return merged;
}

/** Below this, an id-less frame is a fragment, not a re-sent message — see `reemissionTarget`. */
const ANON_MIN = 24;
/** …and it has to cover this much of the block it matches, or it is a coincidence, not a re-send. */
const ANON_COVER = 0.6;
/** How far back an anonymous re-emission is looked for. */
const ANON_SCAN_ROWS = 80;

/**
 * Is this row a FRAGMENT of a message rather than a message?
 *
 * The store has to tell "one more frame of the reply being built" from "the next message". With no
 * messageId (qoder) and no turn id (rows written before it existed) the only honest signal left is
 * shape: a streamed frame is a few characters and never contains a line break. Two short messages in
 * a row are still two messages, because a tool call or the operator's turn sits between them — and
 * this is only ever used to decide whether to glue a row onto the row directly above it.
 */
/** Print the fold state once per store FILE per process (tests open several). */
const foldStateLogged = new Set<string>();

function isFragmentText(text: string): boolean {
  return text.length > 0 && text.length <= 24 && !text.includes("\n");
}

/**
 * How far apart two id-less fragments can be written and still belong to one streamed message.
 *
 * Frames of one reply land milliseconds apart; a conversation's two short messages are minutes or
 * hours apart. This is the second half of the pair test — see `sameStream`.
 */
const FRAGMENT_WINDOW_MS = 2_000;

/** Where "a full stop" stops being a frame boundary and starts being the end of a message. */
const FRAGMENT_BOUNDARY_MS = 750;

/** Text that closes a sentence — a plausible end of a message, never the middle of one. */
const SENTENCE_FINAL = /[。．.!?！？…;；:：]\s*$/;
/** A frame that is nothing but punctuation: a stream really does end "…works" + "." */
const PUNCT_ONLY = /^[\s\p{P}\p{S}]+$/u;

/**
 * Is this row provably the next frame of the SAME streamed message as the row above it?
 *
 * Adjacency in the table is NOT adjacency in the stream: the replay dedupe (`#dedupeReplayedRows`)
 * and the live tool-call upsert both remove rows that used to sit between two messages, so on every
 * real store two unrelated short messages can end up neighbours. Measured on the operator's own DB:
 * 24 rows ended up holding two messages ("Operation interrupted." ×2, hours apart) because of it.
 *
 * So a pair needs a second witness — the turn both rows belong to, or, for rows written before the
 * turn id existed, a tight time window plus the fact that no chunk boundary lands after a full stop.
 */
function sameStream(prev: RawMessageRow, prevAt: number, cur: RawMessageRow, prevFrame: string, text: string): boolean {
  // The clock is measured from the LAST FRAME, not from the row's first one: `prev` is the surviving
  // row and its `created_at` never moves, so using it means "how long has this message been growing"
  // — which cuts a long stream at its first full stop after 750 ms and unconditionally after 2 s.
  const gap = Math.abs(cur.created_at - prevAt);
  // The clock is the one witness that cannot lie. Frames of one reply are milliseconds apart; two
  // messages a minute apart are two messages — whatever their turn ids say, because a turn holds
  // MANY messages and the rows between them are exactly what the replay cleanup deletes.
  if (gap > FRAGMENT_WINDOW_MS) return false;
  const a = prev.turn_id;
  const b = cur.turn_id;
  // A matching turn id is a second witness, never a substitute for the clock: `turnSeq` restarts at 0
  // after a server restart, so turn 1 of this run and turn 1 of the last run compare equal.
  if (a !== null && a !== undefined && b !== null && b !== undefined && a !== b) return false;
  // Judged on the previous FRAME, never on the accumulated text: a reply passes many full stops, and
  // a full stop deep inside the accumulation says nothing about where this frame begins. A sentence
  // end is evidence of a boundary only when the write also took long enough to be a real pause.
  const looksLikeBoundary = SENTENCE_FINAL.test(prevFrame) && !PUNCT_ONLY.test(text);
  return !(looksLikeBoundary && gap > FRAGMENT_BOUNDARY_MS);
}

/**
 * Is `incoming` the same block as `blockText` rather than new content?
 *
 * Both directions matter: the agent re-sends an earlier message untouched (the incoming is contained
 * in what we hold) and sometimes re-sends it with a little more text (it contains what we hold). A
 * SHORT id-less frame is never folded — "好的" arriving twice is two messages, and it would otherwise
 * match every long block that happens to contain it.
 */
function reemissionTarget(blockText: string, incoming: string): "same" | "grew" | null {
  const a = normalizeText(blockText);
  const b = normalizeText(incoming);
  if (b.length < ANON_MIN) return null;
  if (a === b) return "same";
  if (a.includes(b) && b.length >= ANON_COVER * a.length) return "same";
  if (b.includes(a) && a.length >= ANON_COVER * b.length) return "grew";
  return null;
}
/** A page also stops on bytes, so one 30 KB message cannot overflow a phone-sized fetch. */
const PAGE_BYTES = 256 * 1024;

/** Provenance of a session's name, ranked: a name may only be overwritten by a BETTER source
 *  (or by the operator asking for a new one). See `setAutoTitle`. */
export type TitleSrc = "derived" | "agent" | "llm" | "operator";
/** Who wins, in order. `llm` sits ABOVE `agent` because the two arrive through the same channel and
 *  the same field: the agent announces a slice of the operator's own message when a turn starts and
 *  the model's title a few seconds later, both as `session_info_update` (issue #89). Ranked equal,
 *  the slice — which arrives first — won, and the model's name lost the tie. Ranked apart, the
 *  upgrade happens once and every later recomputation still loses to the name already there. */
const TITLE_RANK: Record<TitleSrc, number> = { derived: 1, agent: 2, llm: 3, operator: 4 };

export interface SessionRow {
  id: string;
  backend: BackendId;
  acpSessionId: string | null;
  cwd: string;
  title: string;
  /** the generated name, kept aside so a rename is reversible and an automatic title can
   *  never stomp the operator's own (see the interface comment in @hermes-studio/shared) */
  autoTitle?: string | null;
  /** session id of whoever renamed it through the cockpit CLI; null = the operator's own name */
  titleBy?: string | null;
  /** Where the CURRENT name came from — see the `title_src` migration below. Not part of SessionInfo:
   *  it is bookkeeping that decides who may overwrite the row, not something the page draws. */
  titleSrc?: TitleSrc | null;
  status: SessionStatus;
  pid: number | null;
  createdAt: number;
  closedAt: number | null;
  /** When the OPERATOR put this session away (已归档). Null = it belongs in 工作空间. A storage
   *  state: it says nothing about whether a process is running (see SessionInfo.archivedAt). */
  archivedAt: number | null;
  /** The operator's label (未分类/待办/进行中/已完成) and who set it. Optional on the ROW type so every
   *  existing insert stays valid: an upsert that says nothing about the label must not be able to
   *  move it (same rule as `archivedAt` — a status change is not a statement about the work). */
  stage?: SessionStage | null;
  stageSource?: string | null;
  stageAt?: number | null;
  /** A session the COCKPIT owns rather than the operator (issue #16's observer): a real ACP
   *  session, kept out of the rail and out of the cockpit CLI's scope. Written on insert only —
   *  like `home`, it is a fact about how the row was born, not something a rename can change. */
  system?: boolean;
  /** 'main' = the 主 agent (issue #84). See the sessions.role column. */
  role?: string | null;
  /** The session this one was FORKED from (null = not a branch). Written on insert only: where a
   *  conversation branched from is a fact about how it was born, not something a later write may
   *  change. Two readers: the rail's lineage note, and `resume`'s rule that a BRANCH may stand up a
   *  fresh agent session when the agent no longer has the forked id — the transcript is ours (a
   *  copy), so losing the agent's context is recoverable, while for an ordinary session it means the
   *  operator's conversation is gone and must be said out loud instead (#104). */
  forkedFrom?: string | null;
  /** JSON round-trip of the ACP mode state + config options, so a resumed
   *  session (M4-lite) comes back with the operator's mode/effort intact. */
  modes?: unknown;
  configOptions?: unknown;
  /** context-usage gauge + advertised slash commands, persisted so a reload or a
   *  cold-slot resume shows the same picture (AionUi F-DISPLAY-07/10). */
  usage?: unknown;
  commands?: unknown;
  /** Models the agent advertised (JSON) + the operator's context-window override. */
  models?: unknown;
  contextLimit?: number | null;
  pendingModelId?: string | null;
  /** The directory the cockpit works in for this slot: the file/terminal panel's
   *  root, and the cwd a cold slot is resumed with. Deliberately separate from
   *  `cwd` — a live ACP child cannot be re-cd'd (its cwd was fixed at newSession),
   *  so re-pointing a *running* slot changes the panels and the next resume, not
   *  the process. hermes-studio draws the same line (session.workspace).
   *  Empty/undefined = "same as cwd". */
  workspace?: string | null;
  /** The agent HOME (HERMES_HOME) this session's agent-side state lives in — resolved at spawn
   *  and written ONCE, at creation. It is what makes "can this cold slot come back?" answerable:
   *  the agent looks its session up in whatever home it is given NOW, so a row whose home has
   *  changed (or a session made under a home that is gone) can never be restored. Measured
   *  2026-10-06: `session/load` answered nothing, `session/prompt` answered `refusal`, and the
   *  slot sat there saying "ready" while every message vanished without a trace. */
  home?: string | null;
}

interface RawSessionRow {
  id: string; backend: BackendId; acp_session_id: string | null; cwd: string;
  title: string; auto_title?: string | null; title_by?: string | null; title_src?: string | null;
  status: SessionStatus; pid: number | null;
  created_at: number; closed_at: number | null; archived_at?: number | null;
  stage?: string | null; stage_source?: string | null; stage_at?: number | null;
  modes?: string | null; config_options?: string | null;
  usage?: string | null; commands?: string | null;
  workspace?: string | null;
  home?: string | null;
  models?: string | null; context_limit?: number | null;
  pending_model_id?: string | null;
  system?: number | null;
  role?: string | null;
  forked_from?: string | null;
}

function parseJson(v: string | null | undefined): unknown {
  if (v == null || v === "") return null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

/** One row of `messages`, as it comes back from SQLite. */
interface RawMessageRow {
  seq: number; session_id: string; kind: StoredMessage["kind"];
  payload: string; tool_call_id: string | null; block_key?: string | null; created_at: number;
  turn_id?: number | null;
}

/** Parse an ACP tool-call `title` into a display name + MCP flag for the usage preview. The
 *  transcript keeps the full title untouched. Real titles come in four shapes:
 *   - `mcp__<server>__<tool>` (Hermes MCP calls) → preserved whole, mcp=true;
 *   - `<tool> (<server> MCP Server)` (Qoder MCP calls) → normalized to the same `mcp__` shape
 *     so both backends' calls to one tool land in ONE row;
 *   - `terminal: <cmd>` / `skill_view: <name>` → part before the colon;
 *   - `Read /abs/path` / `cd /dir && …` (Qoder built-ins) → the leading verb, never the path.
 *  Used only by the aggregation; the client-facing name is also what /api/tools/schema is queried
 *  with, so keep it stable and free of per-call arguments. */
function toolNameFromTitle(title: string): { name: string; mcp: boolean } {
  const t = title.trim();
  if (!t) return { name: "", mcp: false };
  if (t.startsWith("mcp__")) return { name: t.split(/\s/)[0], mcp: true };
  // Qoder form: `update_plan (agentus-plan MCP Server)` — the parenthesized server is authoritative.
  const mcpMatch = /^(.+?)\s+\((.+?)\s+MCP Server\)$/.exec(t);
  if (mcpMatch) {
    const server = mcpMatch[2].replace(/[^A-Za-z0-9_]/g, "_");
    return { name: `mcp__${server}__${mcpMatch[1]}`, mcp: true };
  }
  const colon = t.indexOf(":");
  const head = (colon > 0 ? t.slice(0, colon) : t.split(/\s/)[0]).trim();
  return { name: head, mcp: false };
}

function rowToMessage(r: RawMessageRow): StoredMessage {
  return {
    seq: r.seq,
    sessionId: r.session_id,
    kind: r.kind,
    payload: parseJson(r.payload),
    toolCallId: r.tool_call_id ?? undefined,
    createdAt: r.created_at,
    ...(typeof r.turn_id === "number" ? { turnId: r.turn_id } : {}),
  };
}

/** The streamed text inside an `agent`/`thought` payload (ACP: `content.text`). */
export function textOf(payload: unknown): string {
  const c = (payload as { content?: unknown } | null)?.content;
  if (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string") {
    return (c as { text: string }).text;
  }
  // some frames put the text at the top level
  const t = (payload as { text?: unknown } | null)?.text;
  return typeof t === "string" ? t : "";
}

/** Same payload with the streamed text replaced (everything else preserved). */
export function withText(payload: unknown, text: string): unknown {
  const p = (payload ?? {}) as Record<string, unknown>;
  const c = p.content;
  if (c && typeof c === "object") return { ...p, content: { ...(c as object), text } };
  // A row that keeps its text at the top level (an operator turn: `{text}`) must stay in sync —
  // writing `content` instead would leave the bubble reading the stale `text` (#103).
  if (typeof p.text === "string") return { ...p, text };
  return { ...p, content: { type: "text", text } };
}

/**
 * #144: SQLite's EXTENDED result codes carry what the generic message does not. `6410` is
 * `SQLITE_IOERR_GETTEMPPATH` — a sorter could not obtain a temp directory — and in a log line it
 * reads exactly like `11 = SQLITE_CORRUPT`, which sent the operator to "repair" a database whose
 * `integrity_check` had already passed and whose writes never stopped. Name the code and keep
 * `errstr` so the two are tellable apart without a debugger. Codes outside the table still print,
 * just without a gloss — the number is the point, the gloss is only for the ones that mislead.
 */
const SQLITE_CODE_NOTES: Record<number, string> = {
  11: "SQLITE_CORRUPT — the file itself is damaged",
  6410: "SQLITE_IOERR_GETTEMPPATH — no usable temp directory for a sorter/spill; the database is fine",
};

export function describeStoreError(err: unknown): string {
  const e = err as { code?: string; errcode?: number; errstr?: string; message?: string } | null;
  const parts = [e?.code ?? e?.message ?? String(err)];
  const code = typeof e?.errcode === "number" ? e.errcode : undefined;
  if (code !== undefined) {
    const note = SQLITE_CODE_NOTES[code];
    parts.push(`errcode=${code}${note ? ` (${note})` : ""}`);
  }
  if (e?.errstr) parts.push(String(e.errstr));
  return parts.join(" · ");
}

/** The identity of one logical message: `kind:messageId`. Absent when the agent sent no id (its
 *  history recaps arrive that way) — those are folded by content instead (see `#rowContaining`). */
function blockKeyOf(kind: string, payload: unknown): string | null {
  const mid = (payload as { messageId?: unknown } | null)?.messageId;
  return typeof mid === "string" && mid ? `${kind}:${mid}` : null;
}

function rowToSession(r: RawSessionRow): SessionRow {
  return {
    id: r.id, backend: r.backend, acpSessionId: r.acp_session_id, cwd: r.cwd,
    title: r.title, autoTitle: r.auto_title ?? null, titleBy: r.title_by ?? null,
    titleSrc: (r.title_src as TitleSrc | null) ?? null, status: r.status, pid: r.pid,
    createdAt: r.created_at, closedAt: r.closed_at, archivedAt: r.archived_at ?? null,
    stage: (r.stage as SessionStage | null) ?? null,
    stageSource: r.stage_source ?? null,
    stageAt: r.stage_at ?? null,
    modes: parseJson(r.modes), configOptions: parseJson(r.config_options) ?? [],
    usage: parseJson(r.usage), commands: parseJson(r.commands) ?? [],
    workspace: r.workspace ?? null,
    home: r.home ?? null,
    system: Boolean(r.system),
    role: r.role ?? null,
    models: parseJson(r.models),
    contextLimit: r.context_limit ?? null,
    pendingModelId: r.pending_model_id ?? null,
    forkedFrom: r.forked_from ?? null,
  };
}

interface RawBackendRow {
  id: string; label: string; kind: string; cmd: string; args: string; env: string;
  home: string | null; profile: string | null; cwd: string | null; notes: string;
  default_mode: string | null;
  native_plan_source: string | null;
  builtin: number; created_at: number; updated_at: number;
  // health snapshot (M6.1) — system-written, see registry.BackendHealth
  last_check_status: string | null; last_check_kind: string | null;
  last_check_error_code: string | null; last_check_error_message: string | null;
  last_check_guidance: string | null; last_check_latency_ms: number | null;
  last_check_at: number | null; last_success_at: number | null; last_failure_at: number | null;
  // cached ACP handshake (M6.1) — what the agent advertised the last time a slot started
  handshake: string | null; handshake_at: number | null;
}

function rowToBackend(r: RawBackendRow): BackendRow {
  return {
    id: r.id,
    label: r.label,
    kind: r.kind as BackendKind,
    // A row predating this column (or one written by an older build) says nothing, so it follows the
    // same default as every other backend: MCP-driven. Deriving it from the kind here would smuggle
    // the old "Hermes is special" rule back in behind the registry — a NULL row would report `acp`
    // while the intent (and every freshly seeded row) says `none`, i.e. the flip would silently not
    // apply to exactly the rows an upgrade leaves behind.
    nativePlanSource: r.native_plan_source === "none" || r.native_plan_source === "acp"
      ? r.native_plan_source
      : DEFAULT_NATIVE_PLAN_SOURCE,
    cmd: r.cmd,
    args: (parseJson(r.args) as string[] | null) ?? [],
    env: (parseJson(r.env) as Record<string, string> | null) ?? {},
    home: r.home ?? null,
    profile: r.profile ?? null,
    cwd: r.cwd ?? null,
    // A row predating the column (or a seeded one) says nothing: send no mode at all, so the agent
    // keeps its own default. No mode name is invented here — "缺省" must mean "不上手".
    defaultMode: (r.default_mode ?? "").trim() || null,
    notes: r.notes ?? "",
    builtin: r.builtin === 1,
    health: {
      status: (r.last_check_status as BackendHealth["status"] | null) ?? "unchecked",
      kind: (r.last_check_kind as BackendHealth["kind"]) ?? null,
      errorCode: (r.last_check_error_code as BackendHealth["errorCode"]) ?? null,
      message: r.last_check_error_message ?? null,
      guidance: r.last_check_guidance ?? null,
      latencyMs: r.last_check_latency_ms ?? null,
      at: r.last_check_at ?? null,
      lastSuccessAt: r.last_success_at ?? null,
      lastFailureAt: r.last_failure_at ?? null,
    },
    handshake: (parseJson(r.handshake) as BackendRow["handshake"]) ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

interface RawPlanRow {
  session_id: string;
  revision: number;
  items: string;
  title: string | null;
  explanation: string | null;
  source: string;
  terminal: string | null;
  updated_at: number;
}

/** 语音通话状态的一行（issue #48）—— 见 `voice_mode` 表。 */
export interface VoiceRow {
  sessionId: string;
  inCall: boolean;
  boundary: "enter" | "exit" | null;
  turns: number;
  thoughtBefore: string | null;
  thoughtTouched: boolean;
  updatedAt: number;
}

export type VoiceModePatch = Partial<Omit<VoiceRow, "sessionId" | "updatedAt">>;

interface RawVoiceRow {
  session_id: string;
  in_call: number;
  boundary: string | null;
  turns: number;
  thought_before: string | null;
  thought_touched: number;
  updated_at: number;
}

/** What a plan write carries. `explanation: undefined` means "keep the remark that is there"
 *  (only an agent writes one, and most plan updates carry none) — see `upsertPlan`. */
export interface PlanPatch {
  items: unknown;
  /** `undefined` keeps the title that is there — the same rule as `explanation`, and the reason a
   *  routine `items`-only update does not erase the one phrase the completion card reads. */
  title?: string | null;
  explanation?: string | null;
  source: PlanSnapshot["source"];
  terminal?: string | null;
}

function rowToPlan(r: RawPlanRow): PlanSnapshot {
  return {
    sessionId: r.session_id,
    revision: r.revision,
    items: normalizeItems(parseJson(r.items)),
    title: r.title,
    explanation: r.explanation,
    source: r.source === "acp" || r.source === "mcp" ? r.source : "server",
    terminal: r.terminal,
    updatedAt: r.updated_at,
  };
}

/** 一行关系（`edges` 表）。`recordEdge` 写、`listEdges` 读、`/api/topology` 出。 */
export interface EdgeRow {
  origin: string;
  target: string;
  kind: EdgeKind;
  n: number;
  firstAt: number;
  lastAt: number;
}

/** 一行回执登记（turn_replies 表）。0.39.0：跨会话 --reply-on-done 的持久真相源。
 *  phase: waiting-turn（回合还在跑）→ waiting-idle（回合结束、等链真闲）→
 *    neutral-sent（30min 中性回执，非终态）→ delivered（真闲「跑完了」）|
 *    timed-out（2h 停止等待）| cancelled（发起方取消）。
 *  终态行保留 24h 供 list 查询，之后清理。 */
export interface TurnReplyRow {
  id: string;
  target: string;
  origin: string;
  origin_title: string | null;
  brief: string;
  at: number;
  turn_seq: number | null;
  phase: "waiting-turn" | "waiting-idle" | "neutral-sent" | "timed-out" | "cancelled" | "settled" | "delivered";
  arm_at: number | null;
  duration_ms: number | null;
  stop_reason: string | null;
  last_activity_at: number | null;
  neutral_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  /** #133: the target's last agent text of this turn, frozen at settle. NULL on old rows. */
  body?: string | null;
  body_truncated?: number | null;
  /** #133: the caller's 完成判据 (≤200 chars), frozen at registration. */
  done_when?: string | null;
}

export type TurnReplyPhase = TurnReplyRow["phase"];

export class Store {
  #db: DatabaseSync;
  /** Kept for the one-time fold's backup file (see #foldStreamedChunks). */
  #path: string;

  constructor(path: string) {
    this.#path = path;
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      pragma journal_mode = wal;
      create table if not exists sessions (
        id text primary key, backend text not null, acp_session_id text,
        cwd text not null, title text not null, status text not null,
        pid integer, created_at integer not null, closed_at integer, home text,
        -- The operator's own label (未分类/待办/进行中/已完成) — the rail's second grouping. Never derived
        -- from a run event: only a drag or the cockpit CLI writes these three columns.
        stage text, stage_source text, stage_at integer,
        -- 1 = a session the COCKPIT spawned for itself (the 工作播报 observer), never the operator's
        -- work: filtered out of the rail and out of the cockpit CLI's scope. See SessionRow.system.
        system integer not null default 0,
        -- 'main' = the one 主 agent (issue #84): visible and listable (unlike a system session), living in the
        -- cockpit's own <data>/main-bot directory, and the ONE session allowed to hand work to other
        -- sessions while 驾驶舱互发消息 is off. Written once, by ensureMainBot() — no API can
        -- promote an existing session into this role.
        role text
      );
      create table if not exists messages (
        seq integer not null, session_id text not null, kind text not null,
        payload text not null, tool_call_id text, created_at integer not null,
        primary key (session_id, seq)
      );
      create index if not exists idx_messages_ts on messages (session_id, seq);
      -- the operator's declared window per MODEL (studio keeps one per provider+model; the
      -- model id already carries the provider here). ACP has no setter, so this is a
      -- remembered declaration, not a request to the agent.
      create table if not exists model_context (
        model_id text primary key, context_limit integer not null, updated_at integer not null
      );
      -- Operator settings (voice / theme / call / prefs), one row per section, as JSON. They
      -- used to be a 0600 file beside the DB; anything the operator changes belongs in the
      -- store, not in a browser's localStorage (that copy is a first-frame mirror only).
      create table if not exists settings (
        key text primary key, value text not null, updated_at integer not null
      );
      -- Operator-managed backends (M6): which COMMAND to spawn, which HERMES_HOME it gets and
      -- which hermes profile it runs as (hermes -p PROFILE acp). Before this, "which hermes"
      -- was two env vars fixed at server start (HERMES_STUDIO_HERMES_CMD / HERMES_STUDIO_HERMES_HOME),
      -- so isolating a slot meant restarting the cockpit. Seeded once from the builtin rows, so
      -- an existing cockpit keeps behaving exactly as before until a row is edited.
      create table if not exists backends (
        id text primary key, label text not null, kind text not null,
        cmd text not null, args text not null default '[]', env text not null default '{}',
        home text, profile text, cwd text, notes text not null default '',
        -- the ACP mode a NEW session from this row starts in (null = the agent's own default)
        default_mode text,
        builtin integer not null default 0,
        created_at integer not null, updated_at integer not null
      );
      -- The session's plan, ONE row per session. Deliberately not derived from the message log:
      -- a plan frame in the transcript records what an agent once SAID, while this row is what the
      -- session HAS — the difference is the restart case, where the agent's own todo state died with
      -- its process and the frames on screen are stale (design-plan-service.md §1).
      create table if not exists plans (
        session_id text primary key, revision integer not null default 0,
        items text not null, title text, explanation text, source text not null,
        terminal text, updated_at integer not null
      );
      -- 会话之间的「谁把活交给了谁」（2026-11-03 会话拓扑面板）。每次从一个会话投递到另一个
      -- 会话都写一行，按 (origin,target,kind) 聚合成一条边 —— 不是一消息一行，因为面板要的是
      -- 「他们之间有几条线」而不是「发过几句话」。
      --
      -- 为什么单独一张表：关系本来就存在（目标会话的 user 消息 payload 里有 origin），但读它要
      -- 全表扫 messages（实测 125k 行 / 1.3s）。写侧是 O(1) 的 upsert，读侧是一次索引扫描。
      --
      -- kind: 'handoff'  = 输入框 @ 转交（/api/bridge，可能顺手建了新会话）
      --       'dispatch' = session send --reply-on-done 派活
      --       'spawn'    = 某个会话用 cockpit create 建了新会话（没有消息，只有这件事）
      -- 'background' 不是会话，永远不写（后台任务完成回推的 origin 是它）。
      create table if not exists edges (
        origin text not null,
        target text not null,
        kind text not null,
        n integer not null default 1,
        first_at integer not null,
        last_at integer not null,
        primary key (origin, target, kind)
      );
      create index if not exists idx_edges_last on edges (last_at);
      -- 语音通话模式（issue #48）. The two boundaries must SURVIVE a reload, an idle-reap and a
      -- cold start: if the exit boundary were only in memory, a page refresh after hanging up would
      -- leave the model believing it is still on a call (the transcript's last turns all sound like
      -- one). Same待遇 as the plan row: state the cockpit owns, not something the transcript records.
      create table if not exists voice_mode (
        session_id text primary key,
        in_call integer not null default 0,
        boundary text,                    -- 'enter' | 'exit' | null (owed, rides the next prompt)
        turns integer not null default 0, -- prompts spoken inside this call (the exit block quotes it)
        thought_before text,              -- thinking depth to restore on hang-up (null = none taken)
        thought_touched integer not null default 0, -- operator changed depth during the call
        updated_at integer not null
      );
      -- Which one-time repairs have run, and at what version. The user_version pragma is a single
      -- number, so two passes that both write it overwrite each other's answer: the store ended up
      -- at 4 with the fold recorded as done while 311,638 unfolded rows were still in it.
      create table if not exists repairs (
        name text primary key,
        version integer not null,
        at integer not null
      );
      -- 跨会话 --reply-on-done 的回执登记（0.39.0 根治）：0.38 及以前它只在内存里，
      -- 服务端重启就静默丢；而且回合结束即结算，误把「派了子代理就收工」当成完成（假完成）。
      -- 现在登记挂起直到整条链真闲，并把状态持久化以扛重启。这是持久真相源，内存 map 只是
      -- 运行期索引（还额外持有 timer 等非持久字段）。终态行保留 24h 供 session replies list
      -- 查询历史，之后由 purgeTurnRepliesBefore 清掉。
      -- phase: waiting-turn | waiting-idle | neutral-sent | timed-out | cancelled | settled | delivered
      --        (中性回执不是终态：之后真闲了仍会再投一条「跑完了」)
      create table if not exists turn_replies (
        id text primary key,
        target text not null,
        origin text not null,
        origin_title text,
        brief text not null,
        at integer not null,
        turn_seq integer,
        phase text not null,
        arm_at integer,
        duration_ms integer,
        stop_reason text,
        last_activity_at integer,
        neutral_at integer,
        delivered_at integer,
        cancelled_at integer,
        -- #133: the target's last words in that turn, plus the caller's 完成判据 and whether the
        -- body was cut. All nullable — a receipt registered without them behaves as before.
        body text,
        body_truncated integer,
        done_when text
      );
      create index if not exists idx_turn_replies_target on turn_replies (target);
      create index if not exists idx_turn_replies_origin on turn_replies (origin);
      -- Activity / watches (issue #157). Quiet-by-default supervision objects: the watcher/cron
      -- emits typed events, the server owns routing/dedupe/digest. No scheduler lives here.
      create table if not exists watches (
        id text primary key,
        key text unique,
        title text not null,
        owner_session_id text,
        state text not null default 'active',
        revision integer not null default 1,
        chat_digest integer not null default 0,
        targets text not null default '[]',
        progress text,
        summary text,
        snooze_until integer,
        created_at integer not null,
        updated_at integer not null,
        last_event_at integer,
        stopped_at integer
      );
      create table if not exists watch_events (
        id integer primary key autoincrement,
        watch_id text not null,
        kind text not null,
        fingerprint text,
        summary text,
        at integer not null
      );
      create index if not exists idx_watch_events_watch on watch_events (watch_id, id);
      -- One row per (watch, fingerprint): a repeated attention while open is a no-op. notified_at
      -- is the delivery watermark (quiet hours / snooze hold it null until the window ends).
      create table if not exists watch_attentions (
        watch_id text not null,
        fingerprint text not null,
        summary text not null,
        since integer not null,
        resolved_at integer,
        notified_at integer,
        primary key (watch_id, fingerprint)
      );
      -- Explicit reminders are their own namespace: never swallowed by watches off or quiet hours
      -- (quiet hours only defers delivery to the window end, once).
      create table if not exists watch_reminders (
        id text primary key,
        text text not null,
        deliver_at integer not null,
        delivered_at integer,
        owner_session_id text,
        created_at integer not null
      );
      -- v0.60.0 reliability layer (issue #157 §7.3 #10/#12): a durable delivery outbox. source_key
      -- is UNIQUE so a crashed/retried delivery cannot double-write; claim is a status transition
      -- (pending -> claimed -> done -> finalized). Recovery finalizes done rows first, then
      -- re-queues claimed rows once.
      create table if not exists watch_outbox (
        id integer primary key autoincrement,
        source_key text not null unique,
        session_id text,
        watch_id text,
        kind text not null,
        payload text not null default '{}',
        deliver_at integer not null,
        status text not null default 'pending',
        attempts integer not null default 0,
        claimed_at integer,
        delivered_at integer,
        finalized_at integer,
        created_at integer not null
      );
      create index if not exists idx_watch_outbox_status on watch_outbox (status, deliver_at);
      -- Idempotency key for notes written by the outbox: retrying a delivery after a crash finds
      -- the key and returns the existing row instead of appending a duplicate bubble.
      create table if not exists note_keys (
        key text primary key,
        session_id text not null,
        seq integer not null,
        created_at integer not null
      );
      -- Per-window digest accumulation: one line per changed target, flushed as <=8 lines.
      create table if not exists watch_digest_pending (
        watch_id text not null,
        target_id text not null,
        line text not null,
        at integer not null,
        primary key (watch_id, target_id)
      );
      -- Global cookie for the Activity surface: every watch mutation appends its snapshot here
      -- so a reconnecting client can ask for changes after its last cursor.
      create table if not exists watch_changes (
        seq integer primary key autoincrement,
        watch_id text not null,
        kind text not null default 'upsert',
        payload text not null,
        at integer not null
      );
      -- Intent / evaluation ledger (issue #157 §7.3 #11).
      create table if not exists goals (
        id text primary key, title text not null, state text not null default 'active',
        created_at integer not null, updated_at integer not null
      );
      create table if not exists goal_steps (
        goal_id text not null, id text not null, title text not null,
        state text not null default 'pending', updated_at integer not null,
        primary key (goal_id, id)
      );
      create table if not exists plan_proposals (
        id text primary key, goal_id text not null, title text not null,
        reason text not null default '', steps text not null default '[]',
        status text not null default 'pending', created_at integer not null, decided_at integer
      );
      create table if not exists evaluations (
        id text primary key, goal_id text, contract_hash text not null, run_id text not null,
        attempt integer not null, verdict text not null, decision text not null,
        evidence_digest text not null, summary text not null default '', created_at integer not null,
        unique (contract_hash, run_id, attempt)
      );
      -- Feedback / learned rules / observer isolation audit (issue #157 §7.3 #13/#14).
      create table if not exists learned_rules (
        id text primary key, text text not null, enabled integer not null default 1,
        source text, created_at integer not null, updated_at integer not null
      );
      create table if not exists watch_feedback (
        id text primary key, watch_id text not null, fingerprint text,
        value text not null, at integer not null
      );
      create table if not exists observer_looks (
        id text primary key, watch_id text, at integer not null,
        verdict text not null, decision text not null, summary text not null default '',
        reason text, held_back text, error text, duration_ms integer, budget_used integer
      );
      create table if not exists observer_state (
        id integer primary key check (id = 1), paused integer not null default 0,
        paused_reason text, paused_at integer, raised_without_interaction integer not null default 0,
        budget text not null default '{}'
      );
      create table if not exists morning_brief (
        id text primary key, watch_id text, title text not null, body text not null,
        at integer not null, kind text not null default 'other'
      );
      -- /btw side threads: a separate store so side answers never enter the main transcript,
      -- prompt history, fork lineage or export. Deleted with their parent session.
      create table if not exists side_messages (
        id integer primary key autoincrement,
        session_id text not null,
        role text not null,
        text text not null,
        created_at integer not null
      );
      create index if not exists idx_side_messages_session on side_messages (session_id, id);
    `);
    // 0.44.4 issue #131：0.44.3 引入的排队整体撤回——DROP 掉那张表，别在用户机上留死表。
    // 同时把 0.44.3 遗留的 phase='queued' 登记（消息载荷已随表删除，永远不会被投递）终态化为
    // cancelled：否则 #restoreTurnReplies 把它当挂起行恢复，调用方会永久等一条不会来的回执。
    this.#db.exec("drop table if exists queued_dispatches");
    try {
      this.#db.prepare("update turn_replies set phase = 'cancelled', cancelled_at = ? where phase = 'queued'").run(Date.now());
    } catch { /* 老库还没有 phase 列/nullable 差异时跳过，无害 */ }
    // The DB now holds the speech endpoint's key, so it is the operator's secret material:
    // 0600 like the file it replaced (a default 0644 sqlite file would be a downgrade).
    try {
      fs.chmodSync(path, 0o600);
    } catch { /* someone else's filesystem: nothing to tighten */ }
    // additive migration: mode/config persistence for resume (M4-lite)
    // v0.60.0 Activity columns: additive so existing 0.58/0.59 DBs upgrade in place.
    for (const [table, col, def] of [
      ["watches", "level", "text"],
      ["watches", "escalate_after", "integer"],
      ["watches", "stale_after", "integer"],
      ["watches", "last_tick_at", "integer"],
      ["watches", "stale_at", "integer"],
      ["watches", "result_body", "text"],
      ["watches", "result_final", "integer not null default 0"],
      ["watches", "result_quiet", "integer not null default 0"],
      ["watch_attentions", "urgency", "text not null default 'now'"],
      ["watch_attentions", "acked_at", "integer"],
      ["watch_attentions", "escalated_at", "integer"],
      [ "watch_events", "source_key", "text"],
      ["watch_events", "quiet", "integer not null default 0"],
      ["watch_events", "result", "text"],
      ["watch_reminders", "source_key", "text"],
      // v0.61.0 Watch Runtime v2 columns (additive, legacy watches default to external mode).
      ["watches", "mode", "text not null default 'external'"],
      ["watches", "goal", "text"],
      ["watches", "instruction", "text"],
      ["watches", "schedule", "text"],
      ["watches", "patrol", "text"],
      ["watches", "wake_policy", "text"],
      ["watches", "sensor", "text"],
      ["watches", "next_run_at", "integer"],
      ["watches", "last_look_at", "integer"],
      ["watches", "depends_on", "text not null default '[]'"],
      ["watches", "group_id", "text"],
      ["watches", "deadline", "integer"],
      ["watches", "until", "text"],
      ["watches", "patrol_checks", "integer not null default 0"],
      ["watches", "no_change_checks", "integer not null default 0"],
      ["watches", "wake_no_interaction", "integer not null default 0"],
      ["watches", "wake_paused", "integer not null default 0"],
      ["watches", "quiet_checks", "integer not null default 0"],
      ["watches", "sensor_live", "text"],
      ["watches", "last_wake_at", "integer"],
      ["watches", "continue_on_failure", "integer not null default 0"],
    ] as const) {
      const have = new Set((this.#db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
      if (!have.has(col)) this.#db.exec(`alter table ${table} add column ${col} ${def}`);
    }
    // v0.61.0 Watch Runtime durable tables: sensor bindings, patrol/schedule/wake audit runs,
    // dependency-safe wake job queue + per-item dedupe + wake attempts. All additive.
    this.#db.exec(`
      create table if not exists watch_sensors (
        watch_id text not null, session_id text not null, status text not null default 'active',
        last_seen_at integer, last_seq integer, created_at integer not null,
        primary key (watch_id, session_id)
      );
      -- v0.62.0 Fork Patrol: one warm read-only observer fork per watch + incremental evidence cursor +
      -- the observer's own judgment notes. All additive; survives restarts.
      create table if not exists watch_observers (
        watch_id text primary key, observer_session_id text not null, forked_from text not null,
        source_seq integer not null default 0, source_at integer,
        created_at integer not null, updated_at integer not null, last_used_at integer,
        mode text, backend text, last_error text
      );
      create index if not exists idx_watch_observers_session on watch_observers (observer_session_id);
      create table if not exists watch_patrol_cursors (
        watch_id text not null, target_id text not null, last_seq integer not null default 0,
        updated_at integer not null, primary key (watch_id, target_id)
      );
      create table if not exists watch_observer_notes (
        watch_id text primary key, notes text not null, updated_at integer not null
      );
      create table if not exists watch_runs (
        id integer primary key autoincrement, watch_id text not null, kind text not null,
        at integer not null, verdict text, decision text, summary text, error text,
        duration_ms integer, run_key text unique, evidence text
      );
      create index if not exists idx_watch_runs_watch on watch_runs (watch_id, id);
      create table if not exists watch_wake_jobs (
        id text primary key, watch_id text, owner_session_id text, reason text not null,
        summary text, prompt text, source_key text unique, status text not null default 'pending',
        attempts integer not null default 0, available_at integer not null, claimed_at integer,
        delivered_at integer, last_error text, created_at integer not null, updated_at integer not null
      );
      create index if not exists idx_watch_wake_jobs_status on watch_wake_jobs (status, available_at);
      create table if not exists watch_wake_items (
        item_key text primary key, job_id text not null, watch_id text, title text,
        reason text not null, summary text, at integer not null
      );
      create index if not exists idx_watch_wake_items_job on watch_wake_items (job_id);
      create table if not exists watch_wake_attempts (
        id integer primary key autoincrement, job_id text not null, watch_id text,
        owner_session_id text, at integer not null, channel text not null,
        woken integer not null default 0, delivered integer not null default 0,
        error text, reason text
      );
      create index if not exists idx_watch_wake_attempts_watch on watch_wake_attempts (watch_id, at);
    `);
    this.#db.exec("create unique index if not exists idx_watch_events_source on watch_events (watch_id, source_key) where source_key is not null");
    this.#db.exec("create unique index if not exists idx_watch_reminders_source on watch_reminders (source_key) where source_key is not null");

    const cols = new Set(
      (this.#db.prepare("pragma table_info(sessions)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const col of ["modes", "config_options", "usage", "commands", "workspace", "models", "auto_title", "home", "forked_from", "stage", "stage_source"]) {
      if (!cols.has(col)) this.#db.exec(`alter table sessions add column ${col} text`);
    }
    // `title` is the DISPLAY title (the operator's name once they rename it);
    // `auto_title` keeps the generated one so a rename can be cleared back to it.
    this.#db.exec("update sessions set auto_title = title where auto_title is null or auto_title = ''");
    // integer column, so it gets its own migration (the loop above assumes text)
    if (!cols.has("context_limit")) this.#db.exec("alter table sessions add column context_limit integer");
    // #62-2: a cold slot has no agent to send session/set_model to, so the operator's pick is
    // PARKED here and replayed on the next resume. text, so it rides the loop above.
    if (!cols.has("pending_model_id")) this.#db.exec("alter table sessions add column pending_model_id text");
    // WHICH PERMISSION MODE THIS SESSION WAS PUT IN, by whoever put it there (the operator's pick, or
    // the row's default applied on creation). NULL = "nobody ever chose for this session", which is
    // the state every row predating this column is in — and the state a resume reads as "this
    // conversation has no answer of its own, the row default is the right one". Without the column
    // there is nothing to tell an operator's 「Default」 apart from an agent that never had a policy,
    // so a session that came over a Hermes upgrade asking on every edit could never be told apart
    // from one the operator deliberately left on ask.
    if (!cols.has("mode_id")) this.#db.exec("alter table sessions add column mode_id text");
    // WHICH SESSIONS THE COCKPIT OWNS (issue #16): 1 = the 工作播报 observer, 0 = the operator's work.
    // Its own column rather than a title convention, because this flag decides whether a row is
    // allowed into the rail, the warm-slot ranking and the cockpit CLI's scope — a rename must not be
    // able to move a session between those worlds.
    if (!cols.has("system")) this.#db.exec("alter table sessions add column system integer not null default 0");
    // issue #84: the 主 agent role. NULL on every existing row = "an ordinary session", which is the
    // right answer — the role is never inferred from a title, a cwd or a name.
    if (!cols.has("role")) this.#db.exec("alter table sessions add column role text");
    // WHEN THE OPERATOR PUT THE SESSION AWAY (已归档 — a STORAGE state). Before this column the rail
    // inferred "archived" from "has no process", so a slot that merely crashed (or was killed by an
    // idle reap) filed itself under 已归档 next to the ones the operator really put away, and
    // 「我在归档一栏里看到的」 stopped meaning anything. NULL is the honest default for every existing
    // row: nobody ever archived them, they were just dead. The 已归档 section starts empty and fills
    // with what the operator actually archives.
    if (!cols.has("archived_at")) this.#db.exec("alter table sessions add column archived_at integer");
    // WHEN the label (stage) was last set — same shape as archived_at: an integer column, so its own
    // migration. The label itself ("stage"/"stage_source") rides the text loop above.
    if (!cols.has("stage_at")) this.#db.exec("alter table sessions add column stage_at integer");
    // WHO GAVE THIS SESSION ITS NAME. `title` says what a slot is called; nothing said who called it
    // that, so another agent could quietly rename the operator's conversation to 「已完成 ✓」 and the
    // rail would show it as fact. NULL = the operator (every existing row), a session id = that
    // session's agent renamed it through the cockpit CLI.
    if (!cols.has("title_by")) this.#db.exec("alter table sessions add column title_by text");
    // WHERE THE CURRENT NAME CAME FROM, which `title_by` cannot answer: a generated name has no author
    // (title_by is NULL) — exactly like a name the operator typed. Without this column the store cannot
    // tell 「the operator named this」 from 「we generated this」, so every later generated name looked
    // like the first one and moved the display title. Measured 2026-10-17: Hermes regenerates a title
    // on EVERY turn (auxiliary `title_generation`), so a running conversation was renamed each time.
    //   'derived'  — truncated from the operator's first prompt (no model, instant)
    //   'agent'    — the agent announced a name (session_info_update / the 重新生成 fork)
    //   'operator' — the operator typed it; nothing generated may move it
    // NULL on existing rows = generated before this column existed; treated as 'agent'.
    if (!cols.has("title_src")) this.#db.exec("alter table sessions add column title_src text");
    // Existing rows get NULL here, i.e. "no generated name was ever recorded" — harmless: a legacy row
    // that already wears a generated name is protected by `#autoTitleFrom`'s placeholder test, which
    // only ever re-derives a name for a row still showing "Hermes @ tmp".
    // The session's own ACTIVITY clock — when the operator or the agent last really said something
    // in it. A COLUMN, not a derived `max(messages.created_at)` (AionUi's model: `modified_at` on
    // the conversation row, indexed, which is what its sidebar sorts by): every ingestion path
    // writes rows, so a derived max() counts a history REPLAY as activity. Measured 2026-10-08 in
    // the operator's own store — after one restart the rail said 「刚刚」 for eleven sessions at once,
    // ordered by the order their agents happened to be resumed (10:44:52, :54, :58, 10:45:01, …).
    const hadActivityClock = cols.has("last_activity_at");
    if (!hadActivityClock) this.#db.exec("alter table sessions add column last_activity_at integer");
    // messages: the identity of one streamed block, so the chunks of one message accumulate into one
    // row instead of one row per token (see appendTextChunk).
    const mcols = new Set(
      (this.#db.prepare("pragma table_info(messages)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!mcols.has("block_key")) this.#db.exec("alter table messages add column block_key text");
    this.#db.exec("create index if not exists idx_messages_block on messages (session_id, block_key)");
    // Which turn a row belongs to (issue #56). Qoder's live stream carries no `messageId`, so the
    // only identity an id-less chunk has is "the message being built in THIS turn" — without it a
    // reply is one row per token (measured: 311,638 thought rows in one session, 186 MB store), and
    // folding on "same kind as the row above" alone would merge two genuinely separate replies.
    if (!mcols.has("turn_id")) this.#db.exec("alter table messages add column turn_id integer");
    this.#db.exec("create index if not exists idx_messages_turn on messages (session_id, turn_id)");
    // #133: the receipt carries the target's answer, so the registration needs somewhere to keep it
    // (a restart between settle and delivery must not send an empty card). Additive and nullable:
    // rows written before this release keep NULL and behave exactly as they did.
    const rcols = new Set(
      (this.#db.prepare("pragma table_info(turn_replies)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!rcols.has("body")) this.#db.exec("alter table turn_replies add column body text");
    if (!rcols.has("body_truncated")) this.#db.exec("alter table turn_replies add column body_truncated integer");
    if (!rcols.has("done_when")) this.#db.exec("alter table turn_replies add column done_when text");
    // tool-usage preview: aggregate a session's tool rows by time window (最近一天) without a
    // full scan. The existing idx_messages_ts is (session_id, seq) — seq order and created_at order
    // diverge when a replay carries an older frame, so it cannot serve a created_at range filter.
    this.#db.exec("create index if not exists idx_messages_created on messages (session_id, created_at)");
    // memory page (0.44.0): the recall notes are queried across ALL sessions by (kind, time), so
    // idx_messages_created cannot serve it — its leading column is session_id. Without this, the
    // 60s recall cache would rescan 170k+ rows on the request path each time it expires.
    this.#db.exec("create index if not exists idx_messages_kind_created on messages (kind, created_at)");
    // #144: `listSessions` sorts the WHOLE sessions table by created_at, and both of its callers are
    // on user-visible paths — the rail's cold pool on every WS upgrade, the warm set on a 30s tick.
    // With no index that is a full scan plus a sorter, and `select *` drags every wide JSON column
    // (modes / config_options / usage / commands / models / system / coco_detail) into it; past the
    // memory budget the sorter spills to a temp file, so a momentarily unavailable temp dir turns one
    // read into SQLITE_IOERR_GETTEMPPATH (6410). Measured on a 660-session store: 27 throws in one
    // 7-minute window — 12 on the upgrade path (the page would not load), 14 on the tick (which also
    // skipped that round's idle reclaim). The store was intact throughout: integrity_check ok, writes
    // never stopped. An index makes the ordering free, so the sorter never forms.
    this.#db.exec("create index if not exists idx_sessions_created on sessions (created_at)");
    // plans: the one-line TITLE a completion notification reads (issue #11). Additive, and null for
    // every existing plan — a card that has never been given a title falls back to its remark, and
    // then to the last step it closed, so an old store keeps behaving exactly as before.
    const pcols = new Set(
      (this.#db.prepare("pragma table_info(plans)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!pcols.has("title")) this.#db.exec("alter table plans add column title text");
    // additive migration (M6.1): the health snapshot + cached handshake on a backend row. Kept
    // as its own column block so a row insert/update never has to carry them (they are written
    // by recordBackendCheck alone, and by nothing else).
    const beCols = new Set(
      (this.#db.prepare("pragma table_info(backends)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const col of [
      "last_check_status", "last_check_kind", "last_check_error_code", "last_check_error_message",
      "last_check_guidance", "last_check_at", "last_success_at", "last_failure_at",
      "handshake", "handshake_at",
      // P1 (plan service): which channel carries this backend's plan, `acp` | `none`. Nullable on
      // purpose — a row that predates it follows the same default as a seeded one (see rowToBackend).
      "native_plan_source",
      // The permission mode a new session starts in. Nullable like the rest: a row that predates the
      // column means "send nothing" (the agent's own default), not "some mode we invented".
      "default_mode",
    ]) {
      if (!beCols.has(col)) this.#db.exec(`alter table backends add column ${col} text`);
    }
    if (!beCols.has("last_check_latency_ms")) {
      this.#db.exec("alter table backends add column last_check_latency_ms integer");
    }
    this.#migrateLegacyRepairVersions();
    this.#upgradeHermesDefaultMode();
    this.#foldStreamedChunks();
    // …then the one-time removal of what the REPLAYS already wrote (see #dedupeReplayedRows), and the
    // clock for a store that predates the column — computed after the cleanup, so a session's time is
    // when it was last talked to and not when its agent was last resumed.
    this.#dedupeReplayedRows();
    if (!hadActivityClock) this.#backfillActivity();
    this.#backfillEdges();
  }

  /**
   * 一次性把「关系」从转录里抽出来，写进 `edges`（会话拓扑面板的数据源）。
   *
   * 关系本来就存在：投递到另一个会话的 user 消息 payload 里带 `origin {sessionId,title}`。
   * 但读它要全表扫 messages（实测 125k 行 / 1.3 s），所以这里扫一次，之后写入就是 O(1) 的 upsert。
   *
   * 历史行分不出 handoff 与 dispatch（`kind` 是这一版才有的），只能用桥接信封的固定开头来判：
   * `[跨工作空间转交]` 是 `/api/bridge` 拼的那句，别的都是 `send` 派过去的。这是**历史行**的
   * 最佳解释，不是新写入的规则 —— 新行由调用方显式给 kind。
   *
   * 没有 `origin` 的（操作者自己建的会话）不产生边：不猜。
   */
  #backfillEdges(): void {
    if (this.#repairVersion("edges", 0) >= 1) return;
    const started = Date.now();
    const info = this.#db.prepare(`
      insert into edges (origin, target, kind, n, first_at, last_at)
      select json_extract(payload, '$.origin.sessionId'),
             session_id,
             case when json_extract(payload, '$.text') like '[跨工作空间转交]%' then 'handoff' else 'dispatch' end,
             count(*), min(created_at), max(created_at)
        from messages
       where kind = 'user'
         and json_extract(payload, '$.origin.sessionId') is not null
         and json_extract(payload, '$.origin.sessionId') != 'background'
         and json_extract(payload, '$.origin.sessionId') != session_id
       group by 1, 2, 3
      on conflict (origin, target, kind) do nothing
    `).run();
    this.#setRepairVersion("edges", 1);
    console.log(`[hermes-studio] edges backfilled: ${Number(info.changes ?? 0)} rows in ${Date.now() - started} ms`);
  }

  /**
   * Has this one-time repair already run, and at which version?
   *
   * Repairs used to share `pragma user_version`, which is ONE number for the whole file: the fold
   * set it to 2, the replay cleanup then set it to 4, and the next fold read 4 — "already done" —
   * while the 311,638 unfolded rows it was written for were still in the table. Each pass keeps its
   * own row here now. `legacy` is what a store that predates the table reports (it only ever had
   * user_version to go by), so upgrading in place does not re-walk an already-folded file from 0.
   */
  #repairVersion(name: string, legacy: number): number {
    const row = this.#db.prepare("select version from repairs where name = ?").get(name) as
      | { version?: number } | undefined;
    if (row && typeof row.version === "number") return row.version;
    // Past the one-time migration below, a missing row really does mean "this pass never ran here".
    return Math.min(this.#legacyUv(), legacy);
  }

  #legacyUv(): number {
    const uv = this.#db.prepare("pragma user_version").get() as { user_version?: number } | undefined;
    return Number(uv?.user_version ?? 0);
  }

  /**
   * `pragma user_version` was the shared counter of the pre-`repairs` era, and one pass's number
   * could satisfy another's — a store whose counter read 4 "had run" the cleanup even when only the
   * fold had ever recorded anything. Read it as legacy exactly once, write what it implies into
   * per-pass rows, and leave a marker so the reading never happens again. Without the marker, a
   * destructive pass runs on a store whose record it cannot interpret (measured on the operator's
   * file: 767 rows and 15 session clocks moved on a boot that had nothing to do).
   */
  #migrateLegacyRepairVersions(): void {
    const marker = this.#db.prepare("select version from repairs where name = ?").get("per-pass-rows");
    if (marker) return;
    const any = this.#db.prepare("select count(*) as c from repairs").get() as { c?: number } | undefined;
    if (Number(any?.c ?? 0) === 0 && this.#legacyUv() === 0) return;   // brand-new store: nothing to seed
    const uv = this.#legacyUv();
    const ins = this.#db.prepare("insert into repairs (name, version, at) values (?,?,?) on conflict(name) do nothing");
    ins.run("fold", Math.min(uv, 2), Date.now());
    ins.run("dedupe", uv >= 4 ? 4 : 0, Date.now());
    ins.run("per-pass-rows", 1, Date.now());
  }

  /**
   * 0.49.8: Studio's official Hermes runtime starts NEW sessions in `dont_ask`.
   *
   * Fresh installs get it from `seedRows()`; this one-time repair covers an existing row. It only
   * touches the builtin Hermes row whose value is NULL/empty — an operator who explicitly chose
   * another mode is never overwritten. It runs once, not on every boot, so clearing the setting
   * later stays cleared.
   */
  #upgradeHermesDefaultMode(): void {
    if (this.repairRan("hermes-default-mode", 1)) return;
    const info = this.#db.prepare(
      "update backends set default_mode = 'dont_ask', updated_at = ? " +
      "where id = 'hermes' and builtin = 1 and (default_mode is null or trim(default_mode) = '')",
    ).run(Date.now());
    if (Number(info.changes ?? 0) > 0) {
      console.log("[store] 内置 Hermes 新会话默认权限 -> dont_ask（只改未显式选择过的行）");
    }
    this.markRepair("hermes-default-mode", 1);
  }

  #setRepairVersion(name: string, version: number): void {
    this.#db.prepare("insert into repairs (name, version, at) values (?,?,?) on conflict(name) do update set version = excluded.version, at = excluded.at")
      .run(name, version, Date.now());
    // …and keep the old reading monotonic for a build that still asks user_version.
    const uv = this.#db.prepare("pragma user_version").get() as { user_version?: number } | undefined;
    const cur = Number(uv?.user_version ?? 0);
    if (version > cur) this.#db.prepare(`pragma user_version = ${version}`).run();
  }

  /**
   * One-time repair of transcripts written by the chunk-per-row era.
   *
   * Until `appendTextChunk` existed, every `agent_message_chunk` (1–3 characters) was its own row: a
   * single reply was 1259 rows, which made "show earlier messages" cut a markdown table in half at an
   * arbitrary byte offset, and made the agent's re-emissions of its own text show up as extra
   * messages. This folds those rows in place — the surviving row keeps its `seq`, so paging anchors
   * stay valid and nothing is renumbered — after copying the DB aside once.
   *
   * Deliberately conservative: a row is only folded away when it is provably the same block (same
   * `messageId`) or a whitespace-insensitive re-emission of a block we already hold. Anything else is
   * left exactly as it is.
   */
  #foldStreamedChunks(): void {
    // v2: the anonymous-re-emission rule got sharper (a short block is no longer a fold candidate,
    // but a ≥24-char one that covers most of a block is) — an already-folded DB is worth re-walking.
    // v3: id-less FRAGMENTS are glued onto the row directly above (the qoder word-per-line era).
    // v4: that rule was too eager (it merged messages that only LOOKED adjacent, once the replay
    // cleanup had removed the rows between them) and too timid (it stopped folding after 24
    // accumulated characters). A re-walk cannot un-merge what v3 glued — that is
    // `scripts/repair-glued-rows.py`'s job — but it does re-join rows v3 split and stops new damage.
    const FOLD_VERSION = 4;
    // A store that predates the repairs table recorded its fold in user_version (2 = the rules
    // shipped with it). Anything at 0/1 never folded at all.
    // Two different questions: whether the pass must run again (the version gate below) and whether
    // this file was EVER folded — the un-windowed replay rule is only safe on a store that never was,
    // and it has no time window, so a genuine repeat reads as a copy and the second message is
    // deleted. `user_version >= 2` is the legacy record of a fold that never wrote a `repairs` row
    // (a boot whose backup failed returns before recording anything).
    const seenFold = this.#repairVersion("fold", 2) >= 2 || this.#legacyUv() >= 2;
    if (this.#repairVersion("fold", 2) >= FOLD_VERSION) {
      // v3 shipped a rule that could glue two DISTINCT messages when the replay cleanup had removed
      // the rows between them; a store folded by it keeps those rows — no re-run can un-merge them
      // (the second half's row is gone). Say the version once per process so "clean" and "folded
      // before the fix" are not indistinguishable in the log; the split lives in
      // tasks/20261001-agentus/scripts/repair-glued-rows.py.
      if (!foldStateLogged.has(this.#path)) {
        foldStateLogged.add(this.#path);
        console.log(`[store] 分片折叠：v${FOLD_VERSION}（已是当前版本，本次不改动历史行）`);
      }
      return;
    }
    if (!this.#backup("fold", FOLD_VERSION)) return;
    // One transaction for the whole walk: this is a per-row update pass over every message in the
    // file (430k rows on the operator's store) and autocommit is what made it 46 seconds of boot.
    this.#db.exec("begin");
    let before = 0;
    let after = 0;
    try {
    const sessions = this.#db.prepare("select distinct session_id as id from messages").all() as unknown as { id: string }[];
    const upd = this.#db.prepare("update messages set payload = ?, block_key = ? where session_id = ? and seq = ?");
    const del = this.#db.prepare("delete from messages where session_id = ? and seq = ?");
    for (const { id } of sessions) {
      const rows = this.#db
        .prepare("select * from messages where session_id = ? order by seq asc")
        .all(id) as unknown as RawMessageRow[];
      before += rows.length;
      const kept: { row: RawMessageRow; text: string | null; frame: string; frameAt: number }[] = [];
      const doomed: number[] = [];
      for (const r of rows) {
        if (r.kind !== "agent" && r.kind !== "thought") {
          kept.push({ row: r, text: null, frame: "", frameAt: r.created_at });
          continue;
        }
        const payload = parseJson(r.payload);
        const text = textOf(payload);
        const key = blockKeyOf(r.kind, payload);
        // A word-per-line stream: rows written before the turn id existed (qoder sends no messageId,
        // so the era's rows are "There" / " are" / ")" — 311,638 of them in one session). Both sides
        // must be fragments and the target must be the row immediately above: a real message that
        // happens to be short twice in a row is separated by the tool/operator row between them.
        const prev = kept[kept.length - 1];
        // "Is this a fragment" is a property of ONE FRAME, so it is judged on the last frame that went
        // into the row above, not on the row's accumulated text: otherwise folding stops as soon as
        // the message passes 24 characters, which is every message worth folding (measured on the
        // operator's store: 311,638 one-word thought frames only reached ~6 per row for this reason).
        if (!key && prev && prev.row.kind === r.kind && prev.text !== null
            && isFragmentText(prev.frame) && isFragmentText(text)
            && blockKeyOf(prev.row.kind, parseJson(prev.row.payload)) === null
            && sameStream(prev.row, prev.frameAt, r, prev.frame, text)) {
          prev.text += text;
          prev.frame = text;
          prev.frameAt = r.created_at;
          doomed.push(r.seq);
          continue;
        }
        // Walk back to the block this row belongs to: the same messageId, or a block whose text
        // already contains this one (the agent replays its own text without an id).
        let hitIdx = -1;
        for (let i = kept.length - 1; i >= 0; i--) {
          const cand = kept[i];
          if (cand.text === null || cand.row.kind !== r.kind) continue;
          const candText: string = cand.text;
          if (key && blockKeyOf(cand.row.kind, parseJson(cand.row.payload)) === key) { hitIdx = i; break; }
          // Replays are only judged here for a store that has never been folded. On a store that has,
          // the evidence-based pass (#dedupeReplayedRows) owns them — this walk has no time window,
          // so a genuine repeat would read as a copy.
          if (!key && !seenFold && reemissionTarget(candText, text)) { hitIdx = i; break; }
          if (kept.length - i > ANON_SCAN_ROWS) break;
        }
        if (hitIdx >= 0) {
          const target = kept[hitIdx];
          const delta = key ? appendedTextDelta(target.text ?? "", text) : "";
          // Same id, same text: that is a REPLAY, and judging replays is #dedupeReplayedRows' job
          // (it has the time window and the evidence). Deleting here would also eat a genuine short
          // repeat — "好的" sent twice is a conversation.
          if (key && !delta) {
            kept.push({ row: r, text, frame: text, frameAt: r.created_at });
            continue;
          }
          if (delta) target.text = (target.text ?? "") + delta;
          doomed.push(r.seq);
          continue;
        }
        kept.push({ row: r, text, frame: text, frameAt: r.created_at });
      }
      for (const seq of doomed) del.run(id, seq);
      for (const k of kept) {
        if (k.text === null) continue;
        const payload = withText(parseJson(k.row.payload), k.text);
        const key = blockKeyOf(k.row.kind, payload);
        upd.run(JSON.stringify(payload), key, id, k.row.seq);
      }
      after += kept.length;
    }
    this.#setRepairVersion("fold", FOLD_VERSION);
    this.#db.exec("commit");
    } catch (e) {
      this.#db.exec("rollback");
      throw e;
    }
    console.log(`[store] 历史分片已折叠：${before} 行 → ${after} 行`);
  }

  /**
   * Copy the DB aside ONCE, before a destructive repair pass. False means no backup could be made
   * (a read-only filesystem, a locked file) — the caller must then leave the data alone.
   */
  #backup(tag: string, version: number): boolean {
    // The name carries the pass version AND the moment: a per-tag name (the old behaviour) meant the
    // second-ever destructive pass silently reused the first one's copy. Measured on the operator's
    // machine: the fold that rewrote 430,318 rows "backed up" to a file from 19 days earlier that did
    // not even contain the session being folded, so a bad rule had no safety net at all.
    const bak = `${this.#path}.pre-${tag}-v${version}-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
    try {
      this.#db.exec(`vacuum into '${bak.replace(/'/g, "''")}'`);
      console.log(`[store] 修复前已备份：${bak}`);
      // Keep the newest copy of every pass version (the run before a rule change is the one that may
      // hold rows the newer rule no longer produces) plus the newest three overall; a 400k-row store
      // copies to hundreds of MB, so this must not grow with every version bump.
      try {
        const dir = path.dirname(this.#path);
        const base = path.basename(this.#path);
        const mine = fs
          .readdirSync(dir)
          // per tag AND per pass version: bumping the version must not evict the backup of the run
          // that came before it (the one that may hold the rows the newer rule no longer produces)
          .filter((f) => f.startsWith(`${base}.pre-${tag}-v`))
          .map((f) => ({ f, at: fs.statSync(path.join(dir, f)).mtimeMs }))
          .sort((a, b) => b.at - a.at);
        const keep = new Set(mine.slice(0, 3).map((x) => x.f));
        const perVersion = new Set<string>();
        for (const x of mine) {
          const m = /-v(\d+)-/.exec(x.f);
          const v = m?.[1] ?? "";
          if (!perVersion.has(v)) { perVersion.add(v); keep.add(x.f); }
        }
        for (const old of mine) if (!keep.has(old.f)) fs.unlinkSync(path.join(dir, old.f));
      } catch {
        /* pruning is a courtesy — never fail the repair over it */
      }
      return true;
    } catch (e) {
      console.log(`[store] 备份失败（${tag}），跳过这次修复以免损坏历史：${String(e)}`);
      return false;
    }
  }

  /**
   * One-time removal of the rows a HISTORY REPLAY wrote as if they were fresh output.
   *
   * Whenever a slot re-attaches, the agent re-sends the tail of the conversation it holds as ordinary
   * `session/update` notifications. The streaming kinds are folded by id/content, but a `tool_call`
   * used to be APPENDED like new output, so one call became one row per re-attach. Measured
   * 2026-10-08 in the operator's own store: 1224 calls replayed, **7507 extra rows**, the worst
   * sitting in the transcript 17 times — every copy byte-identical, at timestamps that trace each
   * restart (10-06 13:59 → 10-08 10:44). Text blocks the agent re-sent without a `messageId` did the
   * same: 6487 rows repeated an earlier block of the same kind, character for character.
   *
   * Both are provable, so both are removed — with the discipline of the legacy fold: a backup first,
   * a row only deleted when an EARLIER row of the same session holds the same bytes, and a repeat
   * that does NOT match exactly left alone and reported (it may carry an update the live row never
   * got).
   *
   * A legitimate repeat (the agent really says the same thing twice) is separated from a replay by
   * one observable fact: a replay writes its copies in a BURST — several repeats inside the same
   * second — while a live turn writes its new rows spread over the turn. So a text row is only
   * removed when its second looks like that burst.
   */
  #dedupeReplayedRows(): void {
    // v4: the live store ran v3 DURING the release restart — the migration walked the rows, set its
    // version, and only THEN did the resize/resume replays write the 1240 duplicates. A store that
    // already carries v3 therefore still holds them, so the walk is worth repeating; v4 also puts
    // back the activity clock the same replay bumped (see the tail of this method).
    const DEDUPE_VERSION = 4;
    // Legacy: this pass wrote its own number into user_version (3, then 4) before the repairs table
    // existed, so a store carrying 4 has already run it.
    if (this.#repairVersion("dedupe", 4) >= DEDUPE_VERSION) return;
    if (!this.#backup("dedupe", DEDUPE_VERSION)) return;
    // The store's own floor for "this is a block, not an utterance" (`reemissionTarget`): below it a
    // repeat is legitimately two messages ("好的" twice) and never a replay of one block.
    const MIN_DUP_CHARS = 24;
    const BURST_REPEATS_PER_SECOND = 3;
    const del = this.#db.prepare("delete from messages where session_id = ? and seq = ?");
    let before = 0;
    let after = 0;
    let toolsDropped = 0;
    let textDropped = 0;
    let kept = 0;
    const doomedSessions = new Set<string>();
    const sessions = this.#db
      .prepare("select distinct session_id as id from messages")
      .all() as unknown as { id: string }[];
    for (const { id } of sessions) {
      const rows = this.#db
        .prepare("select * from messages where session_id = ? order by seq asc")
        .all(id) as unknown as RawMessageRow[];
      before += rows.length;
      const doomed = new Set<number>();
      // 1. one tool call is ONE row: a later row with the same `tool_call_id` and the same bytes is
      //    that call replayed — never a second call.
      const byCall = new Map<string, RawMessageRow>();
      for (const r of rows) {
        if (r.kind !== "tool" || !r.tool_call_id) continue;
        const first = byCall.get(r.tool_call_id);
        if (!first) {
          byCall.set(r.tool_call_id, r);
          continue;
        }
        if (normalizeText(first.payload) === normalizeText(r.payload)) {
          doomed.add(r.seq);
          toolsDropped += 1;
        } else {
          kept += 1;
        }
      }
      // 2. an id-less text block the agent re-sent (its own recap): the copy is not a new message.
      const repeats: RawMessageRow[] = [];
      const seenText = new Set<string>();
      for (const r of rows) {
        if (r.kind !== "agent" && r.kind !== "thought") continue;
        const text = normalizeText(textOf(parseJson(r.payload)));
        if (!text) continue;
        const key = `${r.kind}\u0000${text}`;
        if (seenText.has(key)) repeats.push(r);
        else seenText.add(key);
      }
      const perSecond = new Map<number, number>();
      for (const r of repeats) {
        const second = Math.floor(r.created_at / 1000);
        perSecond.set(second, (perSecond.get(second) ?? 0) + 1);
      }
      for (const r of repeats) {
        const text = normalizeText(textOf(parseJson(r.payload)));
        if (text.length < MIN_DUP_CHARS) {
          kept += 1;
          continue;
        }
        if ((perSecond.get(Math.floor(r.created_at / 1000)) ?? 0) <= BURST_REPEATS_PER_SECOND) {
          kept += 1;
          continue;
        }
        doomed.add(r.seq);
        textDropped += 1;
      }
      for (const seq of doomed) del.run(id, seq);
      if (doomed.size > 0) doomedSessions.add(id);
      after += rows.length - doomed.size;
    }
    // The same replay also bumped the session's ACTIVITY clock — `#touch` fires on any write, so a
    // resumed slot's rail time jumped to the moment its agent was re-attached (measured on live:
    // eleven sessions at once, 10:44:52 → 10:45:20). With the copies now gone, a clock that sits
    // AHEAD of the session's newest surviving row is provably that bump and nothing else, so put it
    // back to the row that is actually there. A session with no messages left keeps what it has.
    // …and only where rows were actually removed. A session's clock legitimately sits ahead of its
    // newest row after any long turn (`#touch` at turn end), so an unscoped version of this rewrote
    // the rail order of every session in the file — 15 clocks moved on a boot that deleted from 5.
    let clock = { changes: 0 as number | bigint };
    if (doomedSessions.size > 0) {
      const ids = [...doomedSessions];
      clock = this.#db
        .prepare(
          `update sessions set last_activity_at =
             (select max(m.created_at) from messages m where m.session_id = sessions.id)
           where id in (${ids.map(() => "?").join(",")})
             and last_activity_at is not null
             and last_activity_at > (select max(m.created_at) from messages m where m.session_id = sessions.id)`,
        )
        .run(...ids);
    }
    this.#setRepairVersion("dedupe", DEDUPE_VERSION);
    if (before !== after) {
      console.log(
        `[store] 重放行清理：${before} 行 → ${after} 行（工具行 ${toolsDropped}、文本行 ${textDropped}；`
        + `另有 ${kept} 行内容并不完全相同，原样保留）`,
      );
    }
    if (clock.changes > 0) {
      console.log(`[store] 活动时钟复位：${clock.changes} 个会话的时间被重放推到了重启那一刻，已按真实最后一行改回`);
    }
    this.#repairReplayClocks();
  }

  /**
   * The residue of the same replay, for sessions the conservative dedupe had to leave alone.
   *
   * A replayed block that is not byte-identical to what the store already held is KEPT (it may carry
   * an update the stored copy never got) — and with the row kept, `#touch`'s clock stays at the
   * restart too. Measured 2026-10-08 on the live store: eight sessions' rail times all sat inside one
   * 30-second window (the moment their agents were re-attached), which is the signature this reads.
   *
   * The rule is the observable one — real conversations do not end eight at a time: a 90-second
   * window holding four or more sessions' clocks is a mass resume, and a session whose clock falls in
   * such a window goes back to its newest row written BEFORE the window opened. A session in the
   * window with no earlier row is reported, never guessed at. Running it on a store with no such
   * window is a no-op, so it is safe to leave standing.
   */
  #repairReplayClocks(): void {
    const WINDOW_MS = 90_000;
    const MIN_SESSIONS = 4;
    const rows = this.#db
      .prepare("select id, last_activity_at as clock from sessions where last_activity_at is not null order by last_activity_at asc")
      .all() as unknown as { id: string; clock: number }[];
    // The densest windows first: an anchor at each clock, merged into maximal groups.
    const groups: { lo: number; hi: number; ids: Set<string> }[] = [];
    for (const anchor of rows) {
      const inWindow = rows.filter((r) => r.clock >= anchor.clock && r.clock <= anchor.clock + WINDOW_MS);
      if (inWindow.length < MIN_SESSIONS) continue;
      const lo = anchor.clock;
      const hi = anchor.clock + WINDOW_MS;
      const hit = groups.find((g) => lo <= g.hi && hi >= g.lo);
      if (hit) {
        hit.lo = Math.min(hit.lo, lo);
        hit.hi = Math.max(hit.hi, hi);
        inWindow.forEach((r) => hit.ids.add(r.id));
      } else {
        groups.push({ lo, hi, ids: new Set(inWindow.map((r) => r.id)) });
      }
    }
    if (!groups.length) return;
    const earlier = this.#db.prepare(
      "select max(created_at) as m from messages where session_id = ? and created_at < ?",
    );
    const upd = this.#db.prepare("update sessions set last_activity_at = ? where id = ?");
    let moved = 0;
    let stuck = 0;
    for (const g of groups) {
      for (const id of g.ids) {
        const to = (earlier.get(id, g.lo) as { m: number | null }).m;
        if (to === null) {
          stuck += 1;
          continue;
        }
        upd.run(to, id);
        moved += 1;
      }
    }
    if (moved || stuck) {
      console.log(
        `[store] 重放时钟再修：${moved} 个会话的时间被按「重启前最后一行」改回（${groups.length} 段集中重连窗口）`
        + (stuck ? `；${stuck} 个会话在这之前没有行，保持原样` : ""),
      );
    }
  }

  /** Give every session that predates the activity column its real last-activity time — computed
   *  AFTER the replay cleanup, so it is when the conversation was last talked to and not when its
   *  agent was last resumed. A session with no messages keeps NULL and falls back to creation. */
  #backfillActivity(): void {
    this.#db.exec(
      `update sessions set last_activity_at =
         (select max(m.created_at) from messages m where m.session_id = sessions.id)
       where last_activity_at is null`,
    );
  }

  upsertSession(s: SessionRow): void {
    const exist = this.#db.prepare("select id from sessions where id = ?").get(s.id);
    if (exist) {
      // `home` and `role` are deliberately NOT in this SET: which data directory a session's
      // agent-side state lives in is decided once, at creation, and every later write happens while
      // the session still lives there. Letting this update rewrite it would silently "re-home" a
      // session whose agent has never seen it — the exact confusion the resume check exists to
      // catch. (Same shape as `created_at`: written on insert only.)
      // `cwd` (#98) is the same kind of fact and was the one column left in: `sessionRow(live.info)`
      // carries the cwd the agent process was SPAWNED with, so any live-status write (close, idle
      // reap, boot sync, resume, error) pushed that snapshot back over the row. An operator who
      // moved a session's directory in the DB — migration, backup restore, fixing a dirty row — had
      // it rolled back silently on the next reap, and the next resume then started the agent in the
      // old (possibly deleted) directory. Nothing legitimately rewrites cwd after creation; moving
      // a session out of its directory is `sessions.workspace` (setWorkspace) — and note the
      // precedence that comes with it: spawn and `session/new` use `row.workspace || row.cwd`
      // (session-manager.ts's resumeCwd), so while a workspace is set a cwd edit is invisible to
      // them; `session/load` goes further and passes `row.cwd` alone.
      // Two columns that LOOK like they belong here and do not: `title` has real online writers
      // (renameSession, setAutoTitle — an agent renames a session every round), and `backend` is
      // paired with `acp_session_id` and `home`, so a hand edit that moved a row to another backend
      // would leave it claiming an ACP session and a home it no longer names. Both stay in the SET
      // on purpose; the known residual for `title` is that a hand edit is written back while
      // `title_src` does not follow it.
      this.#db
        .prepare(
          `update sessions set backend=?, acp_session_id=?, title=?, status=?, pid=?, closed_at=?, modes=?, config_options=?, usage=?, commands=?, models=?, auto_title=coalesce(auto_title, ?) where id=?`,
        )
        .run(s.backend, s.acpSessionId, s.title, s.status, s.pid, s.closedAt,
          JSON.stringify(s.modes ?? null), JSON.stringify(s.configOptions ?? []),
          JSON.stringify(s.usage ?? null), JSON.stringify(s.commands ?? []),
          JSON.stringify(s.models ?? null), s.title, s.id);
    } else {
      this.#db
        .prepare(
          `insert into sessions (id, backend, acp_session_id, cwd, title, status, pid, created_at, closed_at, modes, config_options, usage, commands, models, auto_title, home, system, role, forked_from, stage, stage_source, stage_at)
           values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(s.id, s.backend, s.acpSessionId, s.cwd, s.title, s.status, s.pid, s.createdAt, s.closedAt,
          JSON.stringify(s.modes ?? null), JSON.stringify(s.configOptions ?? []),
          JSON.stringify(s.usage ?? null), JSON.stringify(s.commands ?? []),
          JSON.stringify(s.models ?? null), s.title, s.home ?? null, s.system ? 1 : 0, s.role ?? null,
          s.forkedFrom ?? null,
          // A session is BORN 未分类 unless the caller says otherwise (a fork of a session that is
          // still 进行中 is still new work — the branch does not inherit the parent's label).
          s.stage ?? "unclassified", s.stageSource ?? "server", s.stageAt ?? s.createdAt);
    }
  }

  /** Put this session away — or take it back out (已归档). Its OWN statement, like `home`: the
   *  archive flag is the one thing the operator sets directly, and a routine row upsert (a status
   *  change, a rename, an idle reap) must not be able to clear it. Returns whether a row matched. */
  setArchived(sessionId: string, at: number | null): boolean {
    const info = this.#db
      .prepare("update sessions set archived_at = ? where id = ?")
      .run(at, sessionId);
    return Number(info.changes ?? 0) > 0;
  }

  /** Set (or clear) a session's LABEL — its own statement for the same reason `setArchived` is:
   *  a routine row upsert must not be able to move it, and nothing but a hand writes it. Returns
   *  whether a row matched, so the caller can answer 404 honestly instead of reporting success. */
  setStage(sessionId: string, stage: SessionStage, source: string, at: number = Date.now()): boolean {
    const info = this.#db
      .prepare("update sessions set stage = ?, stage_source = ?, stage_at = ? where id = ?")
      .run(stage, source, at, sessionId);
    return Number(info.changes ?? 0) > 0;
  }

  /** Record (or adopt) the home a session was created under. Used when a legacy row — created
   *  before the column existed — is resumed successfully: the successful load is itself the
   *  proof of which home holds its state, so the row stops being ambiguous. */
  setSessionHome(sessionId: string, home: string | null): void {
    this.#db.prepare("update sessions set home = ? where id = ?").run(home, sessionId);
  }

  listSessions(includeClosed = true): SessionRow[] {
    const where = includeClosed ? "" : "where status != 'closed'";
    const rows = this.#db
      .prepare(`select * from sessions ${where} order by created_at desc`)
      .all() as unknown as RawSessionRow[];
    return rows.map(rowToSession);
  }

  /** Distinct working directories the operator has used, most recent first. Feeds the
   *  "recent" list in the new-slot picker — no new table: every slot row already
   *  remembers where it ran. */
  recentCwds(limit = 8): string[] {
    const rows = this.#db
      .prepare(
        `select cwd, max(coalesce(closed_at, created_at)) as at from sessions
         where cwd is not null and cwd <> '' group by cwd order by at desc limit ?`,
      )
      .all(limit) as unknown as { cwd: string }[];
    return rows.map((r) => r.cwd);
  }

  getSession(id: string): SessionRow | undefined {
    const r = this.#db.prepare("select * from sessions where id = ?").get(id) as
      | RawSessionRow
      | undefined;
    return r ? rowToSession(r) : undefined;
  }

  /** Purge a cold slot: drop the row and its transcript. Used by the rail's ✕ on
   *  cold slots — without it the "on disk · N" list only ever grows. */
  deleteSession(sessionId: string): boolean {
    const row = this.#db.prepare("select id from sessions where id = ?").get(sessionId);
    if (!row) return false;
    this.#db.prepare("delete from messages where session_id = ?").run(sessionId);
    this.#db.prepare("delete from side_messages where session_id = ?").run(sessionId);
    this.#db.prepare("delete from sessions where id = ?").run(sessionId);
    return true;
  }

  /** Read a session's /btw thread in chronological order. Kept out of `messages` on purpose:
   *  the main transcript, prompt snapshot, fork lineage and export must never see side answers. */
  listSideMessages(sessionId: string): SideMessage[] {
    const rows = this.#db
      .prepare("select id, role, text, created_at from side_messages where session_id = ? order by id asc")
      .all(sessionId) as unknown as { id: number; role: string; text: string; created_at: number }[];
    return rows.map((r) => ({
      id: r.id,
      role: r.role === "answer" ? "answer" : "question",
      text: r.text,
      createdAt: r.created_at,
    }));
  }

  appendSideMessage(sessionId: string, role: SideMessage["role"], text: string): SideMessage {
    const createdAt = Date.now();
    const info = this.#db
      .prepare("insert into side_messages (session_id, role, text, created_at) values (?, ?, ?, ?)")
      .run(sessionId, role, text, createdAt);
    return { id: Number(info.lastInsertRowid), role, text, createdAt };
  }

  clearSideMessages(sessionId: string): void {
    this.#db.prepare("delete from side_messages where session_id = ?").run(sessionId);
  }

  /** When each session last saw REAL activity, as a wall clock so sessions CAN be ordered
   *  against each other — `seq` is a per-session counter (primary key is session_id+seq), so
   *  comparing it across sessions was meaningless. The stored column wins (see the migration);
   *  the rows are only a fallback for a session whose clock was never written. */
  lastActivityAt(): Map<string, number> {
    const rows = this.#db
      .prepare(
        `select s.id as id,
                coalesce(s.last_activity_at,
                         (select max(m.created_at) from messages m where m.session_id = s.id),
                         s.created_at) as at
           from sessions s`,
      )
      .all() as unknown as { id: string; at: number }[];
    return new Map(rows.map((r) => [r.id, r.at]));
  }

  /** Advance a session's activity clock. Called for REAL activity only — a prompt the operator sent,
   *  output a running agent produced. Deliberately never for a history replay: that is the whole
   *  reason the clock lives in its own column instead of being derived from `messages`. */
  touchActivity(sessionId: string, at: number): void {
    this.#db
      .prepare(
        "update sessions set last_activity_at = ? where id = ? and (last_activity_at is null or last_activity_at < ?)",
      )
      .run(at, sessionId, at);
  }

  /** Highest persisted seq for a session (0 when empty) — the resume anchor. */
  maxSeq(sessionId: string): number {
    const row = this.#db
      .prepare("select max(seq) as m from messages where session_id = ?")
      .get(sessionId) as { m: number | null };
    return row.m ?? 0;
  }

  /** Highest persisted seq for every session, in ONE grouped query. `list()`/`cold()`/`archived()`
   *  must not call `maxSeq(id)` per row: on a rail with hundreds of sessions that is hundreds of
   *  extra message-table probes (issue #119). Sessions with no messages are absent from the map. */
  maxSeqAll(): Map<string, number> {
    const rows = this.#db
      .prepare("select session_id as id, max(seq) as m from messages group by session_id")
      .all() as unknown as { id: string; m: number | null }[];
    return new Map(rows.map((r) => [r.id, r.m ?? 0]));
  }

  /** Highest `turn_id` this session's rows carry (0 when none). A rebuilt slot restarts its turn
   *  counter from this, so turn N+1 of the transcript is never mistaken for an old turn N — the fold
   *  rules pair "same kind, same turn, newest row", and a counter that restarts at 0 makes the first
   *  answer of a resumed session fold itself into a row from hours ago. */
  maxTurnId(sessionId: string): number {
    const row = this.#db
      .prepare("select max(turn_id) as m from messages where session_id = ?")
      .get(sessionId) as { m: number | null };
    return row.m ?? 0;
  }

  nextSeq(sessionId: string): number {
    const row = this.#db
      .prepare("select max(seq) as m from messages where session_id = ?")
      .get(sessionId) as { m: number | null };
    return (row.m ?? 0) + 1;
  }

  /** The session's plan object, or null when it never made one.
   *
   *  This — not the transcript — is what the cockpit's card renders, because the two are not the
   *  same thing: a plan frame that survives in the message log is a record of what an agent once
   *  said; this row is what the session actually has. The restart case is exactly where they part
   *  (design-plan-service §1): the frames died with the agent's process, this did not. */
  getPlan(sessionId: string): PlanSnapshot | null {
    const row = this.#db
      .prepare(
        `select session_id, revision, items, title, explanation, source, terminal, updated_at
         from plans where session_id = ?`,
      )
      .get(sessionId) as RawPlanRow | undefined;
    return row ? rowToPlan(row) : null;
  }

  /** Write the plan object; returns the stored snapshot.
   *
   *  `revision` moves on EVERY write (a terminal-only stamp included) so a client can treat it as a
   *  cursor. `explanation: undefined` keeps the remark already there; `null` clears it. */
  upsertPlan(sessionId: string, patch: PlanPatch): PlanSnapshot {
    const prev = this.getPlan(sessionId);
    const explanation =
      patch.explanation === undefined ? (prev?.explanation ?? null) : patch.explanation;
    const title = patch.title === undefined ? (prev?.title ?? null) : patch.title;
    this.#db
      .prepare(
        `insert into plans (session_id, revision, items, title, explanation, source, terminal, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(session_id) do update set
           revision = excluded.revision, items = excluded.items, title = excluded.title,
           explanation = excluded.explanation,
           source = excluded.source, terminal = excluded.terminal, updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        (prev?.revision ?? 0) + 1,
        JSON.stringify(normalizeItems(patch.items)),
        title,
        explanation,
        patch.source,
        patch.terminal ?? null,
        Date.now(),
      );
    return this.getPlan(sessionId) as PlanSnapshot;
  }

  /** Retire the session's live plan card: delete the row, leaving the transcript untouched.
   *  Returns whether a row existed. Explicitly named `clearPlan` because an empty `items` list on
   *  the write paths is (and stays) a refusal, never a clear. */
  clearPlan(sessionId: string): boolean {
    const r = this.#db.prepare("delete from plans where session_id = ?").run(sessionId);
    return Number(r.changes) > 0;
  }

  /** 语音通话状态（issue #48）—— 读一行，缺省即「没在通话、没有欠着的边界」。 */
  getVoiceMode(sessionId: string): VoiceRow {
    const row = this.#db
      .prepare("select session_id, in_call, boundary, turns, thought_before, thought_touched, updated_at from voice_mode where session_id = ?")
      .get(sessionId) as RawVoiceRow | undefined;
    return row
      ? {
          sessionId: row.session_id,
          inCall: Boolean(row.in_call),
          boundary: row.boundary === "enter" || row.boundary === "exit" ? row.boundary : null,
          turns: row.turns ?? 0,
          thoughtBefore: row.thought_before ?? null,
          thoughtTouched: Boolean(row.thought_touched),
          updatedAt: row.updated_at,
        }
      : { sessionId, inCall: false, boundary: null, turns: 0, thoughtBefore: null, thoughtTouched: false, updatedAt: 0 };
  }

  /** Write the parts that changed; undefined keeps the stored value (the plan patch's rule). */
  upsertVoiceMode(sessionId: string, patch: VoiceModePatch): VoiceRow {
    const prev = this.getVoiceMode(sessionId);
    const next: VoiceRow = {
      sessionId,
      inCall: patch.inCall ?? prev.inCall,
      boundary: patch.boundary === undefined ? prev.boundary : patch.boundary,
      turns: patch.turns ?? prev.turns,
      thoughtBefore: patch.thoughtBefore === undefined ? prev.thoughtBefore : patch.thoughtBefore,
      thoughtTouched: patch.thoughtTouched ?? prev.thoughtTouched,
      updatedAt: Date.now(),
    };
    this.#db
      .prepare(
        `insert into voice_mode (session_id, in_call, boundary, turns, thought_before, thought_touched, updated_at)
         values (?, ?, ?, ?, ?, ?, ?)
         on conflict(session_id) do update set
           in_call = excluded.in_call, boundary = excluded.boundary, turns = excluded.turns,
           thought_before = excluded.thought_before, thought_touched = excluded.thought_touched,
           updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        next.inCall ? 1 : 0,
        next.boundary,
        next.turns,
        next.thoughtBefore,
        next.thoughtTouched ? 1 : 0,
        next.updatedAt,
      );
    return next;
  }

  /** Every session the store still believes is on a call — the list a hang-up has to sweep. */
  listInCall(): VoiceRow[] {
    const rows = this.#db
      .prepare("select session_id from voice_mode where in_call = 1")
      .all() as { session_id: string }[];
    return rows.map((r) => this.getVoiceMode(r.session_id));
  }

  /** Aggregate a session's tool calls for the "recently used" preview. One row per tool-name with
   *  its frequency and last-seen time. `range` is `session` (all), `day` (last 24h by created_at),
   *  or a number N = the last N turns (a turn starts at a `user` row). Explicit `skill_view`
   *  tool rows are reported as kind=skill so the preview can separate skills from tools; prompt
   *  auto-injected skills emit no tool row and are therefore not counted (the UI says so).
   */
  toolUsage(
    sessionId: string,
    range: "session" | "day" | number = "session",
  ): { name: string; kind: "skill" | "tool"; mcp: boolean; count: number; lastAt: number }[] {
    // `day` is pushed into SQL so idx_messages_created(session_id, created_at) is actually used
    // (the preview's "last 24h" promise); the other ranges filter by turn boundary in JS.
    let fromTime = 0;
    if (range === "day") fromTime = Date.now() - 24 * 60 * 60 * 1000;
    const rows = (fromTime
      ? this.#db.prepare("select seq, kind, payload, created_at from messages where session_id = ? and created_at >= ? order by seq asc").all(sessionId, fromTime)
      : this.#db.prepare("select seq, kind, payload, created_at from messages where session_id = ? order by seq asc").all(sessionId)) as { seq: number; kind: string; payload: string; created_at: number }[];
    let fromSeq = 0;
    if (typeof range === "number" && Number.isFinite(range) && range > 0) {
      const userSeqs = rows.filter((r) => r.kind === "user").map((r) => r.seq);
      if (userSeqs.length) {
        // Any tool row before the FIRST user is orphaned (not part of a turn) — never counted.
        fromSeq = userSeqs[0];
        // Last N turns = rows strictly after the (len-N)th user row. With u1,u2,u3 and N=1 that
        // is seq > u2 (turn 3 only); N=2 → seq > u1. `userSeqs[len-N]` with a floor of the first
        // user gives that; using len-1-N would start one turn too early.
        if (userSeqs.length > range) fromSeq = Math.max(fromSeq, userSeqs[userSeqs.length - range] ?? fromSeq);
      }
    }
    const counts = new Map<string, { name: string; kind: "skill" | "tool"; mcp: boolean; count: number; lastAt: number }>();
    for (const r of rows) {
      if (r.seq <= fromSeq || r.created_at < fromTime) continue;
      if (r.kind !== "tool") continue;
      let title = "";
      try {
        title = String((JSON.parse(r.payload) as { title?: unknown }).title ?? "");
      } catch {
        continue;
      }
      if (!title) continue;
      const { name, mcp } = toolNameFromTitle(title);
      // `skill_view: holdings-analysis` is a view of a SPECIFIC skill. Aggregating it under the
      // generic `skill_view` key would make the detail tap ask for a skill literally named
      // "skill_view" (catalog_failed). Use the name after the colon as the skill's identity — the
      // explicit-view-only rule still holds: only skill_view rows ever enter the skill group.
      // `skill_manage` (the skill registry tool) is a TOOL, not a viewable SKILL.md — putting it in
      // the skill group makes the detail tap ask for a non-existent skill (review m6).
      const skillMatch = /^skill_view:\s*(.+)$/.exec(title.trim());
      const skill = !!skillMatch;
      const key = skillMatch ? skillMatch[1].trim() : name;
      if (!key) continue;
      const prev = counts.get(key);
      if (prev) {
        prev.count += 1;
        prev.lastAt = Math.max(prev.lastAt, r.created_at);
      } else {
        counts.set(key, {
          name: key,
          kind: skill ? "skill" : "tool",
          mcp,
          count: 1,
          lastAt: r.created_at,
        });
      }
    }
    return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  /** Most recent tool-call row for a tool name, for the usage-preview detail view. Returns the raw
   *  payload so the client can show the real input/output of one call. `name` matches the parsed
   *  title (mcp__... whole, else the part before the colon). */
  toolSample(sessionId: string, name: string): Record<string, unknown> | null {
    const rows = this.#db
      .prepare("select payload from messages where session_id = ? and kind = 'tool' order by seq desc")
      .all(sessionId) as { payload: string }[];
    for (const r of rows) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(r.payload) as Record<string, unknown>;
      } catch {
        continue;
      }
      const title = String(payload.title ?? "");
      if (toolNameFromTitle(title).name === name) return payload;
    }
    return null;
  }

  /**
   * Copy a session's whole transcript into another session — what a FORK starts from.
   *
   * Why copy instead of letting the agent's replay rebuild it (measured on an 882-row parent,
   * 2026-11-11): a replay is the AGENT's context, not the conversation the operator read.
   *   · it carries no timestamps — 189 replayed rows all landed in one two-second burst, so the
   *     whole transcript read as if it had been said at one moment;
   *   · it carries internal context we never displayed — Hermes's context-compaction handoff came
   *     back as a 31 KB `user_message_chunk`, i.e. a giant bubble the parent never showed;
   *   · it cannot reproduce rows the agent never sent over ACP — 26 status lines, 11 per-turn token
   *     accounts and 1 approval card were simply gone (882 rows became 189).
   * A fork is a branch of the SAME conversation, so the branch starts from the same transcript:
   * `created_at` / `block_key` / `turn_id` come along, seq is renumbered after whatever the target
   * already holds. The agent's replay still arrives on the first load and is dropped by the window
   * rule (`replayHadTranscript`), exactly like a resume.
   */
  copyTranscript(fromId: string, toId: string): number {
    if (fromId === toId) return 0;
    const rows = this.#db
      .prepare(
        `select kind, payload, tool_call_id, block_key, created_at, turn_id
           from messages where session_id = ? order by seq`,
      )
      .all(fromId) as {
        kind: string;
        payload: string;
        tool_call_id: string | null;
        block_key: string | null;
        created_at: number;
        turn_id: number | null;
      }[];
    if (rows.length === 0) return 0; // nothing to branch from — the replay is all there is
    const insert = this.#db.prepare(
      `insert into messages (seq, session_id, kind, payload, tool_call_id, block_key, created_at, turn_id)
       values (?,?,?,?,?,?,?,?)`,
    );
    const base = this.nextSeq(toId) - 1;
    let tx = false;
    try {
      this.#db.exec("begin"); // a caller already inside one owns it (node:sqlite has no nesting)
      tx = true;
    } catch { /* keep going: the caller's transaction is the boundary */ }
    try {
      rows.forEach((r, i) => {
        insert.run(base + i + 1, toId, r.kind, r.payload, r.tool_call_id, r.block_key, r.created_at, r.turn_id);
      });
      if (tx) this.#db.exec("commit");
    } catch (err) {
      if (tx) this.#db.exec("rollback");
      throw err;
    }
    return rows.length;
  }

  appendMessage(m: Omit<StoredMessage, "seq">): StoredMessage {
    const seq = this.nextSeq(m.sessionId);
    this.#db
      .prepare(
        `insert into messages (seq, session_id, kind, payload, tool_call_id, block_key, created_at, turn_id)
         values (?,?,?,?,?,?,?,?)`,
      )
      .run(seq, m.sessionId, m.kind, JSON.stringify(m.payload), m.toolCallId ?? null, null, m.createdAt, m.turnId ?? null);
    return { ...m, seq };
  }

  /** 每一轮的开轮时刻（`turn_id` → 这一轮第一行的 createdAt），升序。实时通话的 `voice` 行不在任何
   *  一轮的写入路径里，落库时靠它反查归属（#148）；归属规则见 `live-echo.ts` 的 `voiceTurnId`。 */
  turnStarts(sessionId: string): { turnId: number; startedAt: number }[] {
    return this.#db
      .prepare(
        `select turn_id as turnId, min(created_at) as startedAt from messages
         where session_id = ? and turn_id is not null group by turn_id order by turn_id asc`,
      )
      .all(sessionId) as { turnId: number; startedAt: number }[];
  }

  /**
   * 记一条会话之间的关系（谁把活交给了谁），按 (origin,target,kind) 累加。
   *
   * 幂等、O(1)，可以每条消息调用一次：`n` 是「他们之间来回了多少次」，`last_at` 是最后一次。
   * `origin` 必须是真实会话 id —— `background`（后台任务回推）不是会话，调用方就不该传进来。
   */
  recordEdge(origin: string, target: string, kind: EdgeKind, at = Date.now()): void {
    if (!origin || !target || origin === target || origin === "background") return;
    this.#db
      .prepare(
        `insert into edges (origin, target, kind, n, first_at, last_at)
         values (?,?,?,1,?,?)
         on conflict (origin, target, kind)
         do update set n = n + 1, last_at = max(last_at, excluded.last_at)`,
      )
      .run(origin, target, kind, at, at);
  }

  /** 时间窗内的边（`since` 按 last_at 过滤：一条 3 天前建、今天还在用的关系仍在窗口里）。 */
  listEdges(since: number): EdgeRow[] {
    return (this.#db
      .prepare("select origin, target, kind, n, first_at, last_at from edges where last_at >= ? order by last_at desc")
      .all(since) as { origin: string; target: string; kind: string; n: number; first_at: number; last_at: number }[])
      .map((r) => ({ origin: r.origin, target: r.target, kind: r.kind as EdgeKind, n: r.n, firstAt: r.first_at, lastAt: r.last_at }));
  }


  /**
   * 换掉一行已有消息的 payload（seq 与 created_at 不动）。
   *
   * 为什么需要：审批卡、项目 skill 卡都**先生成一模一样的行、随后才由操作者做决定**。行必须在
   * 请求到达那一刻就落库（否则「弹出来过」这件事在刷新后就不存在），而决定要在几秒/几分钟后
   * 补上。改 seq 会让它在转录里换位置，改 created_at 会让「什么时候问的」变成「什么时候答的」。
   */
  updateMessagePayload(seq: number, sessionId: string, payload: unknown): StoredMessage | null {
    this.#db
      .prepare("update messages set payload = ? where session_id = ? and seq = ?")
      .run(JSON.stringify(payload), sessionId, seq);
    const row = this.#db
      .prepare("select seq, session_id, kind, payload, tool_call_id, created_at from messages where session_id = ? and seq = ?")
      .get(sessionId, seq) as
      | { seq: number; session_id: string; kind: string; payload: string; tool_call_id: string | null; created_at: number }
      | undefined;
    if (!row) return null;
    return {
      seq: row.seq,
      sessionId: row.session_id,
      kind: row.kind as StoredMessage["kind"],
      payload: JSON.parse(row.payload) as unknown,
      toolCallId: row.tool_call_id ?? undefined,
      createdAt: row.created_at,
    };
  }


  /** 一条后台任务「结束了」的记录（issue #97）。它和 appendNote 共用 `note` 行，但**不折叠**：两个
   *  不同的进程先后结束是两条事实，折成「hits 2」等于把其中一个的退出码抹掉。结构化字段（command /
   *  exitCode / 秒数 / kind）随 payload 落库，前端据此画「成功 / 失败」而不是靠文本猜。 */
  appendBackgroundDone(sessionId: string, task: Record<string, unknown>, text: string): StoredMessage {
    return this.appendMessage({
      sessionId,
      kind: "note",
      payload: { category: "bg-done", text, task },
      createdAt: Date.now(),
    });
  }

  /** 这个会话里已经记过的后台任务 id —— 让「同一个进程结束一次」只落一行，重启后也不重复。 */
  backgroundDoneIds(sessionId: string): Set<string> {
    const rows = this.#db
      .prepare(
        "select json_extract(payload, '$.task.id') as id from messages where session_id = ? and kind = 'note' and json_extract(payload, '$.category') = 'bg-done'",
      )
      .all(sessionId) as { id: string | null }[];
    const ids = new Set<string>();
    for (const r of rows) if (r.id) ids.add(r.id);
    return ids;
  }

  /**
   * 一条「状态行」落库（操作者 2026-10-18）：回忆了几条记忆、上下文压缩了、有警告。
   *
   * 为什么它不是 `notes` 表而是一行 `messages`（kind `note`）：状态行的位置信息就是 seq ——
   * 「在用户那句话之后、在回复之前」。单独一张表要么丢掉这个位置，要么在客户端重建锚点，
   * 而消息流本来就已经按 seq 排队、分页、回放，复用它是这里最省也最不容易错的做法。
   *
   * 为什么必须在这里折叠，而不是留给前端（前端 state.ts 原来是自己折的）：压缩是「开始 → 每几秒
   * 一个心跳 → 完成」，provider 等待也是十来秒一条。客户端折只解决"屏幕上的噪音"，库里照样会
   * 长出一串心跳。规则只有一条 —— **位置没变就折**：本会话最后一条消息如果是同类的状态行
   * （说明这中间没有别的消息落下），就更新它，而不是再加一行；位置变了（新消息进来了）就另起一行。
   * 于是「压缩中 → 完成」收敛成一行（保留开始时间），一个回合一次回忆也只留一行。
   */
  appendNote(sessionId: string, note: {
    category: string; text: string; createdAt?: number;
    /** memory 行的条目（issue #37）—— 只在 category==="memory" 时有意义。 */
    items?: StatusNoteItem[]; truncated?: boolean;
    /** False disables consecutive same-category folding (watch digests must stay one row per window). */
    fold?: boolean;
  }): StoredMessage {
    const createdAt = note.createdAt ?? Date.now();
    const edge = this.#db
      .prepare("select coalesce(max(seq),0) as seq from messages where session_id = ?")
      .get(sessionId) as { seq: number };
    const last = this.#db
      .prepare("select seq, payload, created_at from messages where session_id = ? and kind = 'note' order by seq desc limit 1")
      .get(sessionId) as { seq: number; payload: string; created_at: number } | undefined;
    if (note.fold !== false && last && last.seq === edge.seq) {
      const prev = JSON.parse(last.payload) as {
        category?: string; text?: string; hits?: number; items?: StatusNoteItem[]; truncated?: boolean;
      };
      if (prev.category === note.category) {
        // 折叠只发生在「位置上没有别的消息插进来」时（压缩的开始/心跳/完成）。条目取**最新一次**：
        // 折叠出来的是同一行，这行的内容是最后一次召回，而不是第一次的残留。
        const payload: Record<string, unknown> = {
          category: note.category, text: note.text, hits: (prev.hits ?? 1) + 1,
        };
        const items = note.items ?? prev.items;
        if (items?.length) payload.items = items;
        if (note.truncated ?? prev.truncated) payload.truncated = true;
        // `created_at` stays: it answers "这一轮什么时候开始回忆/压缩的", and the heartbeat is not news.
        this.#db
          .prepare("update messages set payload = ? where session_id = ? and seq = ?")
          .run(JSON.stringify(payload), sessionId, last.seq);
        return {
          seq: last.seq, sessionId, kind: "note", payload, createdAt: last.created_at,
        };
      }
    }
    const payload: Record<string, unknown> = { category: note.category, text: note.text, hits: 1 };
    if (note.items?.length) payload.items = note.items;
    if (note.truncated) payload.truncated = true;
    const row = this.appendMessage({ sessionId, kind: "note", payload, createdAt });
    // Bounded: a session left open for weeks must not keep every recall it ever did. 80 is well past
    // what any transcript page shows, and a note is ~120 bytes.
    const over = this.#db
      .prepare("select seq from messages where session_id = ? and kind = 'note' order by seq desc limit -1 offset 80")
      .all(sessionId) as { seq: number }[];
    if (over.length) {
      const del = this.#db.prepare("delete from messages where session_id = ? and seq = ?");
      for (const r of over) del.run(sessionId, r.seq);
    }
    return row;
  }


  /**
   * The streaming half of the transcript: one logical message, one row.
   *
   * The agent emits `agent_message_chunk` / `agent_thought_chunk` per token, so appending a row per
   * frame is what made a single reply 1259 rows and made "show earlier messages" cut a markdown table
   * in half (the page boundary was a byte offset inside a 3.8-character row). Chunks of the SAME
   * `messageId` therefore accumulate into the row that already holds that message, and a frame that
   * re-sends text we already have adds nothing.
   *
   * Returns the row to hand to the client plus the text that is genuinely new. `delta === ""` means
   * the frame was a pure re-emission (nothing to emit); an existing row with a non-empty delta means
   * "this row grew" — the client appends instead of inserting a second bubble.
   */
  appendTextChunk(m: Omit<StoredMessage, "seq"> & { kind: "agent" | "thought" | "user" }, turnId?: number): {
    message: StoredMessage;
    delta: string;
    isNew: boolean;
  } {
    const text = textOf(m.payload);
    const key = blockKeyOf(m.kind, m.payload);
    if (!text) {
      const stored = this.appendMessage(m);
      return { message: stored, delta: "", isNew: true };
    }
    // 1. the same logical message: fold into its row, wherever that row is
    if (key) {
      const row = this.#rowByKey(m.sessionId, key);
      if (row) return this.#foldInto(row, text);
    }
    // 2. an anonymous block that re-sends something we already hold. Hermes replays its own text as
    //    complete blocks with no messageId (a recap on every re-attach); persisted naively that is
    //    the same answer stored — and rendered — six times.
    if (!key) {
      const row = this.#rowContaining(m.sessionId, m.kind, text);
      if (row) return this.#foldInto(row, text);   // "grew" appends the tail, "same" is a no-op
      // 3. an id-less DELTA of a message this same turn is still building (issue #56, qoder). Its
      //    frames carry no messageId at all, so "same kind, same turn, still the newest row" is the
      //    only identity available — and the turn id is what keeps two separate replies apart
      //    (a new turn starts a new row, and a tool/plan/user row in between does too).
      if (turnId !== undefined) {
        const open = this.#openTurnRow(m.sessionId, m.kind, turnId);
        if (open) return this.#foldInto(open, text);
      }
    }
    const stored = this.appendMessage(m);
    if (key) this.#db.prepare("update messages set block_key = ? where session_id = ? and seq = ?")
      .run(key, m.sessionId, stored.seq);
    if (turnId !== undefined || key) {
      this.#db.prepare("update messages set turn_id = ? where session_id = ? and seq = ?")
        .run(turnId ?? null, m.sessionId, stored.seq);
    }
    return { message: stored, delta: text, isNew: true };
  }

  /** The row an id-less delta continues: same kind, same turn, still the newest row of the session. */
  #openTurnRow(sessionId: string, kind: string, turnId: number): StoredMessage | undefined {
    const r = this.#db
      .prepare("select * from messages where session_id = ? and kind = ? order by seq desc limit 1")
      .get(sessionId, kind) as unknown as RawMessageRow | undefined;
    if (!r) return undefined;
    if ((r as unknown as { turn_id?: number | null }).turn_id !== turnId) return undefined;
    if ((r as unknown as { block_key?: string | null }).block_key) return undefined;
    // …and nothing was appended after it (a tool call, a plan, the operator) — that ends the message.
    const newest = this.#db
      .prepare("select seq from messages where session_id = ? order by seq desc limit 1")
      .get(sessionId) as { seq: number } | undefined;
    if (!newest || newest.seq !== r.seq) return undefined;
    return rowToMessage(r);
  }

  /** Append to the row that already accumulates this message (or report it as a re-emission). */
  #foldInto(row: StoredMessage, incoming: string): { message: StoredMessage; delta: string; isNew: boolean } {
    const existing = textOf(row.payload);
    // the same block with different whitespace (a re-send with an extra blank line) is NOT growth:
    // appendedTextDelta is whitespace-sensitive and would otherwise re-append the whole text
    if (normalizeText(existing) === normalizeText(incoming)) return { message: row, delta: "", isNew: false };
    const delta = appendedTextDelta(existing, incoming);
    if (!delta) return { message: row, delta: "", isNew: false };
    const payload = withText(row.payload, existing + delta);
    this.#db
      .prepare("update messages set payload = ? where session_id = ? and seq = ?")
      .run(JSON.stringify(payload), row.sessionId, row.seq);
    return { message: { ...row, payload }, delta, isNew: false };
  }

  #rowByKey(sessionId: string, key: string): StoredMessage | undefined {
    const r = this.#db
      .prepare("select * from messages where session_id = ? and block_key = ? order by seq desc limit 1")
      .get(sessionId, key) as unknown as RawMessageRow | undefined;
    return r ? rowToMessage(r) : undefined;
  }

  /** A recent row of the same kind that this id-less block re-sends. */
  #rowContaining(sessionId: string, kind: string, text: string): StoredMessage | undefined {
    // A new turn (a newer user row) starts a new message: an agent legitimately answering with
    // the exact same words twice in a row (warm observers returning the same JSON verdict are
    // the everyday case) must get its own row, not be treated as a re-emission of the previous
    // answer. Re-emissions within the same turn still fold.
    const lastUser = this.#db
      .prepare("select seq from messages where session_id = ? and kind = 'user' order by seq desc limit 1")
      .get(sessionId) as { seq: number } | undefined;
    const rows = this.#db
      .prepare("select * from messages where session_id = ? and kind = ? order by seq desc limit ?")
      .all(sessionId, kind, ANON_SCAN_ROWS) as unknown as RawMessageRow[];
    for (const r of rows) {
      if (lastUser && r.seq < lastUser.seq) break;
      if (reemissionTarget(textOf(parseJson(r.payload)), text)) return rowToMessage(r);
    }
    return undefined;
  }

  /**
   * A tool call is ONE row, wherever the frame came from.
   *
   * The agent re-sends every call it still holds whenever it re-attaches (`session/load` on a
   * resume), and those frames used to be appended like fresh output: measured 2026-10-08 in the
   * operator's own store, 1224 calls had 7507 extra rows — the worst sitting in the transcript 17
   * times, once per restart, each copy byte-identical. A call is identified by `toolCallId`, so a
   * call we already hold is not a new call: the later frame is DROPPED (`isNew: false`).
   *
   * Deliberately NOT merged into the existing row, even though `tool_call_update` does exactly
   * that: a replay carries the call as the agent remembers it, and letting an `in_progress`
   * snapshot overwrite a live `completed` would walk the card backwards. Real updates arrive as
   * `tool_call_update` (see upsertToolMessage); a replay that differs is reported by the one-time
   * cleanup (#dedupeReplayedRows) rather than silently folded in here.
   */
  appendToolCall(m: Omit<StoredMessage, "seq"> & { kind: "tool"; toolCallId: string }): {
    message: StoredMessage;
    isNew: boolean;
  } {
    if (m.toolCallId) {
      const exist = this.#db
        .prepare(
          `select * from messages where session_id = ? and tool_call_id = ? and kind = 'tool'
            order by seq asc limit 1`,
        )
        .get(m.sessionId, m.toolCallId) as unknown as RawMessageRow | undefined;
      if (exist) return { message: rowToMessage(exist), isNew: false };
    }
    return { message: this.appendMessage(m), isNew: true };
  }

  upsertToolMessage(sessionId: string, toolCallId: string, payload: unknown): StoredMessage | null {
    // tool_call_update must merge into the original tool row (ACP semantics),
    // never append a duplicate bubble.
    const exist = this.#db
      .prepare(
        `select seq, session_id, kind, payload, tool_call_id, created_at from messages
         where session_id = ? and tool_call_id = ? and kind = 'tool' order by seq desc limit 1`,
      )
      .get(sessionId, toolCallId) as
      | { seq: number; session_id: string; kind: string; payload: string; tool_call_id: string; created_at: number }
      | undefined;
    if (!exist) return null;
    let merged: Record<string, unknown> = {};
    try {
      merged = mergeToolPayload(JSON.parse(exist.payload) as Record<string, unknown>, payload as Record<string, unknown>);
    } catch {
      merged = payload as Record<string, unknown>;
    }
    this.#db
      .prepare("update messages set payload = ? where session_id = ? and seq = ?")
      .run(JSON.stringify(merged), sessionId, exist.seq);
    return {
      seq: exist.seq,
      sessionId: exist.session_id,
      kind: "tool" as StoredMessage["kind"],
      payload: merged,
      toolCallId: exist.tool_call_id,
      createdAt: exist.created_at,
    };
  }

  /** The NEWEST page, oldest-first: what a fresh view of a long slot should open on.
   *  `hasOlder` says whether the transcript continues above it (the "load earlier"
   *  affordance). Distinct from messagesAfter, which walks FORWARD from a replay anchor. */
  /** One stored row by its block key. 语音总结 reads the text from HERE rather than from the
   *  request body: a browser must not get to decide what reaches the model, and the store's copy is
   *  the one the operator actually saw. */
  messageByKey(sessionId: string, key: string): StoredMessage | undefined {
    return this.#rowByKey(sessionId, key);
  }

  messagesTail(sessionId: string, limit = 500): { messages: StoredMessage[]; hasOlder: boolean } {
    const page = this.messagesBefore(sessionId, Number.MAX_SAFE_INTEGER, limit);
    return { messages: page.messages, hasOlder: page.hasMore };
  }

  /** True total row count, for cockpit readers that must not confuse "rows we read" with "rows the
   *  session has". The message window is capped; this count is not. */
  messageCount(sessionId: string): number {
    const row = this.#db.prepare("select count(*) as n from messages where session_id = ?").get(sessionId) as { n?: number } | undefined;
    return row?.n ?? 0;
  }

  /** Page BACKWARDS: the newest rows strictly before `beforeSeq`, returned oldest-first so the
   *  client can prepend without re-sorting, capped by BOTH a row count and a byte budget (one
   *  accumulated message can be tens of KB, so "500 rows" means nothing on its own).
   *  `hasMore` tells the UI whether an older page still exists. */
  messagesBefore(sessionId: string, beforeSeq: number, limit = 200): { messages: StoredMessage[]; hasMore: boolean } {
    const rows = this.#db
      .prepare(
        `select * from messages where session_id = ? and seq < ? order by seq desc limit ?`,
      )
      .all(sessionId, beforeSeq, limit + 1) as unknown as RawMessageRow[];
    const hasMore = rows.length > limit;
    const capped = hasMore ? rows.slice(0, limit) : rows;
    // then the byte budget: always keep at least one row, so a single huge message is still readable
    const page: RawMessageRow[] = [];
    let bytes = 0;
    for (const r of capped) {
      bytes += r.payload.length;
      page.push(r);
      if (bytes > PAGE_BYTES) break;
    }
    return { hasMore: hasMore || page.length < capped.length, messages: page.reverse().map(rowToMessage) };
  }

  /** The newest rows of the given KINDS, ignoring whatever sits in between.
   *
   *  A row window is the wrong unit when the question is "what did the humans say": one agentic
   *  turn emits hundreds of `tool`/`thought` rows between two sentences, so `messagesTail(200)`
   *  legitimately contains zero natural-language rows (measured on a live session: 275 rows, 153
   *  tool + 106 thought, and every user/agent row older than the window). Filtering by kind in
   *  SQL is the only way to ask for "the last 5 sentences" and actually get them.
   */
  messagesLastKinds(sessionId: string, kinds: string[], limit = 5): StoredMessage[] {
    if (!kinds.length || limit <= 0) return [];
    const marks = kinds.map(() => "?").join(",");
    const rows = this.#db
      .prepare(`select * from messages where session_id = ? and kind in (${marks}) order by seq desc limit ?`)
      .all(sessionId, ...kinds, limit) as unknown as RawMessageRow[];
    return rows.reverse().map(rowToMessage);
  }

  messagesAfter(sessionId: string, afterSeq: number, limit = 500): StoredMessage[] {
    const rows = this.#db
      .prepare(
        `select * from messages where session_id = ? and seq > ? order by seq asc limit ?`,
      )
      .all(sessionId, afterSeq, limit) as unknown as RawMessageRow[];
    return rows.map(rowToMessage);
  }

  /** 最近一段时间的「记忆召回」状态行（`kind=note`, payload.category=memory）。
   *
   *  记忆页（0.44.0）只拿它做**可能匹配**：Hindsight 没有 per-memory 的召回计数（access_count
   *  从未写入、已删除），Studio 这边的召回行是唯一的旁证。只读；category 下推到 SQL
   *  （json_extract），否则 LIMIT 会先被 bg-done/压缩行占满，memory 行被挤出窗口。
   */
  recentRecallNotes(since: number, limit = 800): Array<{ at: number; items: Array<{ text?: unknown }> }> {
    const rows = this.#db
      .prepare(
        `select payload, created_at from messages
          where kind = 'note' and json_extract(payload, '$.category') = 'memory' and created_at >= ?
          order by created_at desc limit ?`,
      )
      .all(since, limit) as unknown as Array<{ payload: string; created_at: number }>;
    const out: Array<{ at: number; items: Array<{ text?: unknown }> }> = [];
    for (const r of rows) {
      const p = parseJson(r.payload) as { items?: unknown } | null;
      if (!p || !Array.isArray(p.items)) continue;
      out.push({ at: r.created_at, items: p.items as Array<{ text?: unknown }> });
    }
    return out;
  }

  close(): void {
    this.#db.close();
  }

  // ---- turn_replies (0.39.0): the durable truth for outstanding --reply-on-done receipts ----
  // 内存里的 #turnReplies 是运行期索引（还持有 timer），DB 是真相源：重启后靠它恢复挂起登记，
  // 否则一次重启就让所有在等回执的调用方静默落空。所有写都走这几个方法，避免两处状态漂移。

  /** Insert or replace a registration row in one statement (id is the primary key). */
  saveTurnReply(r: TurnReplyRow): void {
    this.#db.prepare(`insert into turn_replies
      (id, target, origin, origin_title, brief, at, turn_seq, phase, arm_at,
       duration_ms, stop_reason, last_activity_at, neutral_at, delivered_at, cancelled_at,
       body, body_truncated, done_when)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        phase=excluded.phase, arm_at=excluded.arm_at, duration_ms=excluded.duration_ms,
        stop_reason=excluded.stop_reason, last_activity_at=excluded.last_activity_at,
        neutral_at=excluded.neutral_at, delivered_at=excluded.delivered_at,
        cancelled_at=excluded.cancelled_at, body=coalesce(excluded.body, turn_replies.body),
        body_truncated=coalesce(excluded.body_truncated, turn_replies.body_truncated),
        done_when=coalesce(excluded.done_when, turn_replies.done_when)`).run(
      r.id, r.target, r.origin, r.origin_title, r.brief, r.at, r.turn_seq, r.phase,
      r.arm_at, r.duration_ms, r.stop_reason, r.last_activity_at, r.neutral_at,
      r.delivered_at, r.cancelled_at,
      r.body ?? null, r.body_truncated ?? null, r.done_when ?? null,
    );
  }

  /** Patch just the mutable state of one row. No-op when the id is already gone. */
  patchTurnReply(id: string, fields: Partial<Pick<TurnReplyRow,
    "brief" | "origin_title" | "phase" | "arm_at" | "duration_ms" | "stop_reason" | "last_activity_at" |
    "neutral_at" | "delivered_at" | "cancelled_at" | "body" | "body_truncated" | "done_when">>): void {
    const allowed = ["brief", "origin_title", "phase", "arm_at", "duration_ms", "stop_reason", "last_activity_at",
      "neutral_at", "delivered_at", "cancelled_at", "body", "body_truncated", "done_when"] as const;
    const keys = allowed.filter((k) => k in fields);
    if (!keys.length) return;
    const set = keys.map((k) => `${k} = ?`).join(", ");
    this.#db.prepare(`update turn_replies set ${set} where id = ?`).run(
      ...keys.map((k) => (fields[k] ?? null)), id,
    );
  }

  /** #133: the words a session last said to its caller — the body of a 完成回推.
   *
   *  Scoped to the TURN when we know it (`turn_id` is the turn number, see #56): a receipt that
   *  describes turn 7 must not quote what the target said during turn 6, which is what a plain
   *  "latest agent row" read does whenever the target said nothing at all in the reporting turn.
   *  Chunks of one turn are folded by `appendTextChunk`, so the newest `agent` row of that turn
   *  already holds the whole paragraph. Returns the RAW payload (caller extracts text). */
  lastAgentPayload(sessionId: string, turnId: number | null): Record<string, unknown> | null {
    const row = turnId == null
      ? this.#db.prepare(
        "select payload from messages where session_id = ? and kind = 'agent' order by seq desc limit 1",
      ).get(sessionId) as { payload?: string } | undefined
      : this.#db.prepare(
        "select payload from messages where session_id = ? and kind = 'agent' and turn_id = ? order by seq desc limit 1",
      ).get(sessionId, turnId) as { payload?: string } | undefined;
    if (!row?.payload) return null;
    try {
      return JSON.parse(row.payload) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  /** #164 R1: latest time `originId` received a real message from `fromSessionId` at/after `since`.
   *  Platform completion notices also carry `origin.sessionId === fromSessionId`, but they are not
   *  the target "self-pushing" — exclude rows with `payload.completion` so a prior fallback receipt
   *  cannot masquerade as a self-delivery. Returns the message's created_at (ms) or null. */
  latestSelfDelivery(originId: string, fromSessionId: string, since: number): number | null {
    const row = this.#db.prepare(
      `select created_at from messages
        where session_id = ? and kind = 'user' and created_at >= ?
          and json_extract(payload, '$.origin.sessionId') = ?
          and json_extract(payload, '$.completion') is null
        order by created_at desc, seq desc limit 1`,
    ).get(originId, since, fromSessionId) as { created_at?: number } | undefined;
    return typeof row?.created_at === "number" ? row.created_at : null;
  }

  getTurnReply(id: string): TurnReplyRow | null {
    return (this.#db.prepare("select * from turn_replies where id = ?").get(id) as
      | TurnReplyRow | undefined) ?? null;
  }

  listTurnReplies(): TurnReplyRow[] {
    return this.#db.prepare("select * from turn_replies order by at asc").all() as unknown as TurnReplyRow[];
  }

  deleteTurnReply(id: string): void {
    this.#db.prepare("delete from turn_replies where id = ?").run(id);
  }

  /** 只清理终态行：挂起行（waiting-turn/waiting-idle/neutral-sent）哪怕很旧也不能删——它可能
   *  是一条长审批/长链，删了调用方永远收不到回执（PERSIST-2）。终态保留 24h 供 list，然后 purge。 */
  purgeTurnRepliesBefore(cutoff: number): number {
    return Number(this.#db.prepare(
      "delete from turn_replies where at <= ? and phase in ('delivered','cancelled','settled','timed-out')",
    ).run(cutoff).changes ?? 0);
  }

  /** Highest numeric suffix of the `reply-N` ids, so restored registrations resume numbering
   *  instead of colliding with a row that survived the restart. */
  maxTurnReplySeq(): number {
    const rows = this.#db.prepare("select id from turn_replies").all() as { id: string }[];
    let max = 0;
    for (const { id } of rows) {
      const n = /^reply-(\d+)$/.exec(id);
      if (n) max = Math.max(max, Number(n[1]));
    }
    return max;
  }
  /** The permission mode this slot was put in, or null when nobody ever chose one for it.
   *  Read by `resume()` to decide whether the conversation has an answer of its own. */
  getModePick(id: string): string | null {
    const row = this.#db.prepare("select mode_id from sessions where id = ?").get(id) as
      | { mode_id?: string | null }
      | undefined;
    const value = row?.mode_id;
    return typeof value === "string" && value.length ? value : null;
  }

  /** Remember the mode a slot is in: an operator pick, or the row default applied on creation.
   *  `null` forgets it (used when a session is re-created in place with no pick). */
  setModePick(id: string, modeId: string | null): boolean {
    const info = this.#db
      .prepare("update sessions set mode_id = ? where id = ?")
      .run(modeId && modeId.length ? modeId : null, id);
    return Number(info.changes ?? 0) > 0;
  }

  /** Re-point a slot's workspace. Not part of upsertSession: a live-status write
   *  must never clobber a choice the operator made in the panel. */
  setWorkspace(id: string, workspace: string | null): boolean {
    const info = this.#db
      .prepare("update sessions set workspace = ? where id = ?")
      .run(workspace && workspace.length ? workspace : null, id);
    return Number(info.changes ?? 0) > 0;
  }

  /** Rename a slot: `title` = the operator's name, `null` = back to the generated one.
   *  Only `title` changes — `auto_title` is what the generated name survives in, so a
   *  rename is always reversible (studio keeps the two apart the same way: a null title
   *  falls back to the first-message preview). Returns false when the id is unknown. */
  renameSession(id: string, title: string | null, by: string | null = null): boolean {
    const row = this.#db.prepare("select title, auto_title from sessions where id = ?").get(id) as
      | { title: string; auto_title: string | null }
      | undefined;
    if (!row) return false;
    const named = title != null && title.length > 0;
    const next = named ? title : (row.auto_title ?? row.title);
    // `by` rides along on every write, including a reset: after `--auto` the name is generated again,
    // and the note that an agent once renamed it would be a lie about the CURRENT name.
    // `title_src` is what PINS the row: a hand-written name must survive every later generated one,
    // while a reset hands the name back to whichever generator wrote `auto_title`.
    const src = named ? "operator" : (row.auto_title ? "agent" : null);
    const info = this.#db.prepare("update sessions set title = ?, title_by = ?, title_src = ? where id = ?")
      .run(next, by, src, id);
    return Number(info.changes ?? 0) > 0;
  }

  /** Record a GENERATED name.
   *
   *  Two writes, one rule: `auto_title` always takes it (so the generated name is the one a
   *  cleared rename falls back to), while the DISPLAY title only moves when the operator has
   *  not named this session themselves — i.e. while `title` still equals `auto_title`. That
   *  is what makes an automatic title safe to fire at any time: after a rename it updates
   *  the fallback and leaves the visible row alone. `force` is for the operator asking for a
   *  new name on purpose (the rail's 重新生成), where the new title is the point.
   *  Returns the row it ended up with, so callers can broadcast exactly what changed. */
  setAutoTitle(
    id: string, title: string, { force = false, src = "agent" }: { force?: boolean; src?: TitleSrc } = {},
  ): SessionRow | null {
    const row = this.#db.prepare("select title, auto_title, title_src from sessions where id = ?").get(id) as
      | { title: string; auto_title: string | null; title_src: string | null }
      | undefined;
    if (!row) return null;
    const clean = title.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trim();
    if (!clean) return null;
    // WHO WINS, by rank — derived < agent < operator. A name only moves the row when it comes from a
    // BETTER source than the one already on it (or when there is nothing yet, or the operator asked
    // for a new one). This is what stops 「跑着跑着标题就变了」: Hermes regenerates a title every turn,
    // and every one of those is an `agent` name arriving over an `agent` name — the same generator
    // saying the same thing again, not news. A `derived` guess still yields to the first real one.
    // `null` = nothing has NAMED this row yet. That is not the same as "the operator named it": every
    // row is INSERTED with `auto_title = title` (the placeholder "Hermes @ tmp"), so the column alone
    // cannot say whether a name was ever generated — only `title_src` can.
    const current = row.title_src as TitleSrc | null;
    const named = current != null && row.auto_title != null && row.auto_title !== "";
    const wins = force || !named || TITLE_RANK[src] > TITLE_RANK[current];
    if (!wins) {
      // #149: when the OPERATOR pinned the row (a rename, or `create --title`), the generated name
      // still loses the visible title — but it is the best FALLBACK this session ever got. Keep
      // `auto_title` current so clearing the rename (or `--auto`) lands on the model's name instead
      // of the placeholder the row was born with. Among generated sources the churn rule stands: a
      // second `agent` name is not news and must not rewrite auto_title either.
      if (current === "operator" && TITLE_RANK[src] > TITLE_RANK.derived) {
        this.#db.prepare("update sessions set auto_title = ? where id = ?").run(clean, id);
      }
      return this.getSession(id) ?? null;
    }
    this.#db
      .prepare("update sessions set auto_title = ?, title = ?, title_src = ? where id = ?")
      .run(clean, clean, src, id);
    return this.getSession(id) ?? null;
  }

  /** Every row the MODEL is credited with naming — the candidate list for the #105 repair.
   *
   *  Deliberately not filtered on a truncation marker: the mis-tiered slices the repair hunts look
   *  like 「首行前 49 字…」, but a producer that cuts without marking (or a future agent that stops
   *  adding `…`) produces the same defect, and proving each row with `isPromptSliceTitle` is two
   *  indexed reads. Manual renames (`operator`) are never candidates. */
  modelTitledRows(): { id: string; title: string; acpSessionId: string | null; home: string | null }[] {
    // The 主 agent (role='main') and cockpit-owned rows (system=1) wear PRODUCT names: their name
    // is written back at operator rank by every title door, and a repair that bypasses that door
    // would rename the main bot to a summary. Excluded here, not just guarded at the call site.
    const rows = this.#db
      .prepare(
        `select id, title, acp_session_id, home from sessions
          where title_src = 'llm' and coalesce(role,'') <> 'main' and ifnull(system, 0) = 0`,
      )
      .all() as unknown as { id: string; title: string; acp_session_id: string | null; home: string | null }[];
    return rows.map((r) => ({ id: r.id, title: r.title, acpSessionId: r.acp_session_id, home: r.home }));
  }

  /** A few user prompt texts to compare a name against: the FIRST, the LATEST, and up to
   *  `limit - 2` more recent ones. Both ends alone are not enough — a name can be locked in the
   *  4th turn, where it is neither. Targeted reads only, never a transcript walk: this is called on
   *  every title frame and by the repair pass, over rows that may hold thousands of tool rows. */
  userPromptSamples(id: string, limit = 8): string[] {
    const decode = (payload?: string): string | null => {
      if (!payload) return null;
      try {
        const t = textOf(JSON.parse(payload));
        return t.trim() ? t : null;
      } catch {
        return null;
      }
    };
    const first = this.#db
      .prepare("select payload from messages where session_id = ? and kind = 'user' order by seq asc limit 1")
      .get(id) as { payload?: string } | undefined;
    const recent = this.#db
      .prepare("select payload from messages where session_id = ? and kind = 'user' order by seq desc limit ?")
      .all(id, Math.max(2, limit)) as unknown as { payload?: string }[];
    const out: string[] = [];
    for (const t of [decode(first?.payload), ...recent.map((r) => decode(r.payload))]) {
      if (t && !out.includes(t)) out.push(t);   // the same prompt twice must not double the work
    }
    return out;
  }

  /** Re-file a row's provenance WITHOUT touching the name — used when a name turned out to be a
   *  slice of the operator's message rather than a model title, so a later model title may still
   *  win it. Returns false when there is nothing to change. */
  setTitleSrc(id: string, src: TitleSrc): boolean {
    const info = this.#db
      .prepare("update sessions set title_src = ? where id = ? and coalesce(title_src,'') <> ?")
      .run(src, id, src);
    return Number(info.changes ?? 0) > 0;
  }

  /** Has this one-time repair already run at (at least) `version`? */
  repairRan(name: string, version: number): boolean {
    return this.#repairVersion(name, 0) >= version;
  }

  /** Record a one-time repair as done (per-pass row, not the shared `user_version`). */
  markRepair(name: string, version: number): void {
    this.#setRepairVersion(name, version);
  }

  /** Window declared for a model (null = nothing remembered). */
  getModelLimit(modelId: string | null | undefined): number | null {
    if (!modelId) return null;
    const row = this.#db
      .prepare("select context_limit from model_context where model_id = ?")
      .get(modelId) as { context_limit?: number } | undefined;
    return row?.context_limit ?? null;
  }

  setModelLimit(modelId: string, limit: number | null): void {
    if (!modelId) return;
    if (limit && limit > 0) {
      this.#db
        .prepare(
          `insert into model_context (model_id, context_limit, updated_at) values (?, ?, ?)
           on conflict(model_id) do update set context_limit = excluded.context_limit, updated_at = excluded.updated_at`,
        )
        .run(modelId, Math.floor(limit), Date.now());
    } else {
      this.#db.prepare("delete from model_context where model_id = ?").run(modelId);
    }
  }

  /** One settings section (voice / theme / call / prefs). A missing key means "nothing
   *  stored yet", which settings.ts turns into the defaults. */
  getSetting(key: string): unknown {
    const row = this.#db.prepare("select value from settings where key = ?").get(key) as { value?: string } | undefined;
    if (!row?.value) return null;
    try {
      return JSON.parse(row.value) as unknown;
    } catch {
      return null;
    }
  }

  setSetting(key: string, value: unknown): void {
    this.#db
      .prepare(
        `insert into settings (key, value, updated_at) values (?, ?, ?)
         on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value ?? null), Date.now());
  }

  /** Every stored section at once (the settings payload is read as one object). */
  listSettings(): Record<string, unknown> {
    const rows = this.#db.prepare("select key, value from settings").all() as { key: string; value: string }[];
    const out: Record<string, unknown> = {};
    for (const r of rows) {
      try {
        out[r.key] = JSON.parse(r.value) as unknown;
      } catch { /* unreadable row: treated as absent */ }
    }
    return out;
  }

  listModelLimits(): { modelId: string; limit: number }[] {
    return this.#db
      .prepare("select model_id as modelId, context_limit as \"limit\" from model_context order by updated_at desc")
      .all() as { modelId: string; limit: number }[];
  }

  /** The operator's declared context window for a slot (null clears it). */
  /** #62-2: the model a cold slot should adopt when it next wakes. */
  setPendingModel(id: string, modelId: string | null): boolean {
    const info = this.#db
      .prepare("update sessions set pending_model_id = ? where id = ?")
      .run(modelId || null, id);
    return Number(info.changes ?? 0) > 0;
  }

  setContextLimit(id: string, limit: number | null): boolean {
    const info = this.#db
      .prepare("update sessions set context_limit = ? where id = ?")
      .run(limit && limit > 0 ? Math.floor(limit) : null, id);
    return Number(info.changes ?? 0) > 0;
  }

  // ---- backends (M6): the operator-managed "which command / which home / which profile" -----

  listBackends(): BackendRow[] {
    const rows = this.#db
      .prepare("select * from backends order by builtin desc, id")
      .all() as unknown as RawBackendRow[];
    return rows.map(rowToBackend);
  }

  getBackend(id: string): BackendRow | null {
    const row = this.#db.prepare("select * from backends where id = ?").get(id) as unknown as
      | RawBackendRow
      | undefined;
    return row ? rowToBackend(row) : null;
  }

  upsertBackend(row: BackendRow): void {
    this.#db
      .prepare(
        `insert into backends (id, label, kind, cmd, args, env, home, profile, cwd, notes,
                               default_mode,
                               native_plan_source,
                               builtin, created_at, updated_at,
                               last_check_status, last_check_kind, last_check_error_code,
                               last_check_error_message, last_check_guidance, last_check_latency_ms,
                               last_check_at, last_success_at, last_failure_at, handshake, handshake_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(id) do update set
           label = excluded.label, kind = excluded.kind, cmd = excluded.cmd, args = excluded.args,
           env = excluded.env, home = excluded.home, profile = excluded.profile, cwd = excluded.cwd,
           notes = excluded.notes,
           default_mode = excluded.default_mode,
           native_plan_source = excluded.native_plan_source,
           updated_at = excluded.updated_at,
           -- the evidence travels with the row: a spawn-relevant edit replaces it with a cleared
           -- snapshot (coerceRow decides that), and a row that was never checked writes nulls.
           last_check_status = excluded.last_check_status, last_check_kind = excluded.last_check_kind,
           last_check_error_code = excluded.last_check_error_code,
           last_check_error_message = excluded.last_check_error_message,
           last_check_guidance = excluded.last_check_guidance,
           last_check_latency_ms = excluded.last_check_latency_ms,
           last_check_at = excluded.last_check_at, last_success_at = excluded.last_success_at,
           last_failure_at = excluded.last_failure_at,
           handshake = excluded.handshake, handshake_at = excluded.handshake_at`,
      )
      .run(
        row.id, row.label, row.kind, row.cmd, JSON.stringify(row.args), JSON.stringify(row.env ?? {}),
        row.home, row.profile, row.cwd, row.notes ?? "",
        row.defaultMode ?? null,
        row.nativePlanSource ?? null,
        row.builtin ? 1 : 0, row.createdAt, row.updatedAt,
        row.health?.status ?? null, row.health?.kind ?? null, row.health?.errorCode ?? null,
        row.health?.message ?? null, row.health?.guidance ?? null, row.health?.latencyMs ?? null,
        row.health?.at ?? null, row.health?.lastSuccessAt ?? null, row.health?.lastFailureAt ?? null,
        row.handshake ? JSON.stringify(row.handshake) : null, row.handshake?.at ?? null,
      );
  }

  deleteBackend(id: string): boolean {
    const info = this.#db.prepare("delete from backends where id = ?").run(id);
    return Number(info.changes ?? 0) > 0;
  }

  /**
   * Refresh the MODEL half of a row's cached handshake.
   *
   * The handshake is a snapshot of the last real start, and it is the only thing a start dialog can
   * read for a backend that is not running: a `currentModelId` captured before the operator switched
   * models is stale forever (nothing else rewrites it), and the dialog would present — and replay —
   * the model the agent no longer uses (#72). ``available`` is optional: only the live session knows
   * the full list, so pass it when the caller has one.
   */
  recordHandshakeModels(
    id: string,
    models: {
      currentModelId?: string | null;
      available?: string[];
      /** Display names/descriptions, keyed by id. Optional: a caller that only knows the ids
       *  (the cold path) must not wipe what a live session taught the cache (issue #75). */
      names?: Record<string, string>;
      descriptions?: Record<string, string>;
    },
  ): void {
    const row = this.#db.prepare("select handshake from backends where id = ?").get(id) as
      | { handshake?: string | null }
      | undefined;
    if (!row?.handshake) return; // a row that never ran has no snapshot to correct
    let hs: BackendHandshake;
    try {
      hs = JSON.parse(row.handshake) as BackendHandshake;
    } catch {
      return;
    }
    if (!hs?.models) return;
    const current = models.currentModelId ?? null;
    const supplied = models.available?.length ? models.available : hs.models.available;
    // `current` must stay inside `available`: the dialog only shows an id that is in the list
    // (`startModelValue`), so caching a current the list cannot contain would silently downgrade the
    // next new-session default to "agent default" right after the operator switched (#72 review).
    // …but it must not GROW the cache either: `available` is the new-session dialog's model list, so a
    // prepend per switch would accrete ids of endpoints/models that no longer exist, each one a
    // selectable row that answers "unknown model". Keep the list's length and let the oldest entry
    // fall off — the next real agent start refreshes the whole snapshot anyway (#72 review).
    const available = current && !supplied.includes(current)
      ? [current, ...supplied.filter((m) => m !== current)].slice(0, Math.max(supplied.length, 1))
      : supplied;
    // Names/descriptions merge instead of replacing the map: `available` may be the richer live
    // list while the map still holds names an earlier real start taught us.
    hs.models = {
      ...hs.models,
      currentModelId: current,
      available,
      ...(models.names ? { names: { ...(hs.models.names ?? {}), ...models.names } } : {}),
      ...(models.descriptions
        ? { descriptions: { ...(hs.models.descriptions ?? {}), ...models.descriptions } }
        : {}),
    };
    this.#db.prepare("update backends set handshake = ? where id = ?").run(JSON.stringify(hs), id);
  }

  /**
   * Write back a health snapshot (and optionally a handshake) for one row. Deliberately a
   * column-scoped UPDATE rather than upsertBackend: a check must never resurrect a stale copy of
   * the row (the operator may be editing cmd/home in the UI while the probe runs), and it must
   * not touch updated_at — "the row changed" and "the row was measured" are different facts.
   */
  recordBackendCheck(id: string, health: BackendHealth, handshake?: BackendHandshake | null): void {
    this.#db
      .prepare(
        `update backends set
           last_check_status = ?, last_check_kind = ?, last_check_error_code = ?,
           last_check_error_message = ?, last_check_guidance = ?, last_check_latency_ms = ?,
           last_check_at = ?, last_success_at = ?, last_failure_at = ?,
           handshake = coalesce(?, handshake), handshake_at = coalesce(?, handshake_at)
         where id = ?`,
      )
      .run(
        health.status, health.kind, health.errorCode, health.message, health.guidance,
        health.latencyMs, health.at, health.lastSuccessAt, health.lastFailureAt,
        handshake ? JSON.stringify(handshake) : null,
        handshake ? handshake.at : null,
        id,
      );
  }

  /** Sessions still OPEN on this backend — a closed (archived) session keeps its backend id
   *  for display, so only open ones make a row undeletable. */
  countOpenSessionsForBackend(id: string): number {
    const row = this.#db
      .prepare("select count(*) as n from sessions where backend = ? and status != 'closed'")
      .get(id) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** First boot on an empty registry: copy the builtin rows in (0 rows = already seeded). */
  seedBackendsIfEmpty(rows: BackendRow[]): number {
    const row = this.#db.prepare("select count(*) as n from backends").get() as { n: number } | undefined;
    if (Number(row?.n ?? 0) > 0) return 0;
    for (const r of rows) this.upsertBackend(r);
    return rows.length;
  }

  // ---- Activity / watches (issue #157) -------------------------------------------------------
  appendNoteOnce(sessionId: string, note: {
    category: string; text: string; createdAt?: number; items?: StatusNoteItem[]; truncated?: boolean; fold?: boolean;
  }, key: string): { row: StoredMessage; created: boolean } {
    const hit = this.#db.prepare("select session_id, seq, created_at from note_keys where key = ?").get(key) as
      { session_id: string; seq: number; created_at: number } | undefined;
    if (hit) {
      const existing = this.getMessage(hit.session_id, hit.seq);
      if (existing) return { row: existing, created: false };
    }
    const row = this.appendNote(sessionId, note);
    this.#db.prepare("insert or ignore into note_keys (key, session_id, seq, created_at) values (?, ?, ?, ?)")
      .run(key, sessionId, row.seq, note.createdAt ?? Date.now());
    return { row, created: true };
  }

  getMessage(sessionId: string, seq: number): StoredMessage | null {
    const r = this.#db.prepare("select seq, session_id, kind, payload, created_at from messages where session_id = ? and seq = ?")
      .get(sessionId, seq) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      seq: Number(r.seq), sessionId: String(r.session_id), kind: String(r.kind) as StoredMessage["kind"],
      payload: JSON.parse(String(r.payload)) as Record<string, unknown>, createdAt: Number(r.created_at),
    };
  }

  createWatch(w: {
    id: string; key?: string | null; title: string; ownerSessionId?: string | null;
    chatDigest?: boolean; level?: string | null; escalateAfterMs?: number | null; staleAfterMs?: number | null;
    targets?: WatchTargetView[]; createdAt: number; updatedAt: number;
    mode?: WatchMode; goal?: string | null; instruction?: string | null;
    schedule?: WatchSchedule | null; patrol?: WatchPatrol | null;
    wakePolicy?: WatchWakePolicy | null; sensor?: WatchSensorPolicy | null;
    nextRunAt?: number | null; lastLookAt?: number | null;
    dependsOn?: string[]; continueOnFailure?: boolean; groupId?: string | null; deadline?: number | null; until?: string | null;
  }): WatchView {
    this.#db.prepare(
      `insert into watches (id, key, title, owner_session_id, state, revision, chat_digest, level,
         escalate_after, stale_after, targets, created_at, updated_at, mode, goal, instruction,
         schedule, patrol, wake_policy, sensor, next_run_at, last_look_at, depends_on, continue_on_failure, group_id, deadline, until)
       values (?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      w.id, w.key ?? null, w.title, w.ownerSessionId ?? null, w.chatDigest ? 1 : 0,
      w.level ?? null, w.escalateAfterMs ?? null, w.staleAfterMs ?? null,
      JSON.stringify(w.targets ?? []), w.createdAt, w.updatedAt,
      w.mode ?? "external", w.goal ?? null, w.instruction ?? null,
      w.schedule ? JSON.stringify(w.schedule) : null,
      w.patrol ? JSON.stringify(w.patrol) : null,
      w.wakePolicy ? JSON.stringify(w.wakePolicy) : null,
      w.sensor ? JSON.stringify(w.sensor) : null,
      w.nextRunAt ?? null, w.lastLookAt ?? null,
      JSON.stringify(w.dependsOn ?? []), w.continueOnFailure ? 1 : 0, w.groupId ?? null, w.deadline ?? null, w.until ?? null,
    );
    return this.getWatch(w.id)!;
  }

  #watchRow(r: Record<string, unknown>): WatchView {
    let targets: WatchTargetView[] = [];
    try {
      const parsed = JSON.parse(String(r.targets ?? "[]"));
      if (Array.isArray(parsed)) targets = parsed as WatchTargetView[];
    } catch { /* corrupt targets -> empty, never throw the panel */ }
    const json = <T>(raw: unknown, fallback: T): T => {
      if (raw == null || raw === "") return fallback;
      try { return JSON.parse(String(raw)) as T; } catch { return fallback; }
    };
    let dependsOn: string[] = [];
    try {
      const parsed = JSON.parse(String(r.depends_on ?? "[]"));
      if (Array.isArray(parsed)) dependsOn = parsed.filter((x): x is string => typeof x === "string");
    } catch { /* ignore */ }
    const hasResult = r.result_body != null;
    const id = String(r.id);
    let sensorBound = false;
    try {
      sensorBound = Boolean(this.#db.prepare("select 1 as x from watch_sensors where watch_id = ? limit 1").get(id));
    } catch { /* table not present during very old migration path */ }
    return {
      id,
      key: (r.key as string | null) ?? null,
      title: String(r.title ?? ""),
      mode: (["external", "supervise", "scheduled", "patrol"].includes(String(r.mode ?? "")) ? String(r.mode) : "external") as WatchMode,
      goal: (r.goal as string | null) ?? null,
      instruction: (r.instruction as string | null) ?? null,
      schedule: json<WatchSchedule | null>(r.schedule, null),
      patrol: json<WatchPatrol | null>(r.patrol, null),
      wakePolicy: json<WatchWakePolicy | null>(r.wake_policy, null),
      sensor: json<WatchSensorPolicy | null>(r.sensor, null),
      nextRunAt: r.next_run_at == null ? null : Number(r.next_run_at),
      lastLookAt: r.last_look_at == null ? null : Number(r.last_look_at),
      dependsOn, continueOnFailure: Number(r.continue_on_failure ?? 0) === 1,
      groupId: (r.group_id as string | null) ?? null,
      deadline: r.deadline == null ? null : Number(r.deadline),
      until: (r.until as string | null) ?? null,
      patrolChecks: Number(r.patrol_checks ?? 0),
      noChangeChecks: Number(r.no_change_checks ?? 0),
      wakeNoInteraction: Number(r.wake_no_interaction ?? 0),
      wakePaused: Number(r.wake_paused ?? 0) === 1,
      runtimeNote: (r.sensor_live as string | null) ?? null,
      sensorBound,
      ownerSessionId: (r.owner_session_id as string | null) ?? null,
      state: (String(r.state ?? "active") as WatchState),
      revision: Number(r.revision ?? 1),
      chatDigest: Number(r.chat_digest ?? 0) === 1,
      level: (r.level as WatchView["level"]) ?? null,
      escalateAfterMs: r.escalate_after == null ? null : Number(r.escalate_after),
      staleAfterMs: r.stale_after == null ? null : Number(r.stale_after),
      lastTickAt: r.last_tick_at == null ? null : Number(r.last_tick_at),
      staleAt: r.stale_at == null ? null : Number(r.stale_at),
      targets,
      progress: (r.progress as string | null) ?? null,
      summary: (r.summary as string | null) ?? null,
      result: hasResult ? {
        body: String(r.result_body ?? ""),
        final: Number(r.result_final ?? 0) === 1,
        quiet: Number(r.result_quiet ?? 0) === 1,
      } : null,
      attentions: this.listWatchAttentions(id),
      createdAt: Number(r.created_at ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
      lastEventAt: r.last_event_at == null ? null : Number(r.last_event_at),
      stoppedAt: r.stopped_at == null ? null : Number(r.stopped_at),
      snoozeUntil: r.snooze_until == null ? null : Number(r.snooze_until),
    };
  }

  getWatch(id: string): WatchView | null {
    const row = this.#db.prepare("select * from watches where id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.#watchRow(row) : null;
  }

  getWatchByKey(key: string): WatchView | null {
    const row = this.#db.prepare("select * from watches where key = ?").get(key) as Record<string, unknown> | undefined;
    return row ? this.#watchRow(row) : null;
  }

  listWatches(): WatchView[] {
    const rows = this.#db.prepare("select * from watches order by updated_at desc, id asc").all() as Record<string, unknown>[];
    return rows.map((r) => this.#watchRow(r));
  }

  deleteWatch(id: string): void {
    this.#db.prepare("delete from watch_sensors where watch_id = ?").run(id);
    this.#db.prepare("delete from watch_attentions where watch_id = ?").run(id);
    this.#db.prepare("delete from watch_events where watch_id = ?").run(id);
    this.#db.prepare("delete from watch_runs where watch_id = ?").run(id);
    this.#db.prepare("delete from watch_observers where watch_id = ?").run(id);
    this.#db.prepare("delete from watch_patrol_cursors where watch_id = ?").run(id);
    this.#db.prepare("delete from watch_observer_notes where watch_id = ?").run(id);
    this.#db.prepare("delete from watches where id = ?").run(id);
  }

  updateWatch(id: string, patch: {
    title?: string; ownerSessionId?: string | null; chatDigest?: boolean; state?: WatchState;
    level?: string | null; escalateAfterMs?: number | null; staleAfterMs?: number | null;
    lastTickAt?: number | null; staleAt?: number | null;
    resultBody?: string | null; resultFinal?: boolean; resultQuiet?: boolean;
    targets?: WatchTargetView[]; progress?: string | null; summary?: string | null;
    snoozeUntil?: number | null; lastEventAt?: number | null; stoppedAt?: number | null; updatedAt: number;
    mode?: WatchMode; goal?: string | null; instruction?: string | null;
    schedule?: WatchSchedule | null; patrol?: WatchPatrol | null;
    wakePolicy?: WatchWakePolicy | null; sensor?: WatchSensorPolicy | null;
    nextRunAt?: number | null; lastLookAt?: number | null;
    dependsOn?: string[]; continueOnFailure?: boolean; groupId?: string | null; deadline?: number | null; until?: string | null;
    patrolChecks?: number; noChangeChecks?: number;
    wakeNoInteraction?: number; wakePaused?: boolean; sensorLive?: string | null; lastWakeAt?: number | null;
  }): void {
    const cur = this.#db.prepare("select * from watches where id = ?").get(id) as Record<string, unknown> | undefined;
    if (!cur) return;
    const pick = <T>(v: T | undefined, old: unknown): unknown => (v !== undefined ? v : old);
    const j = (v: unknown): string | null => {
      if (v == null) return null;
      return typeof v === "string" ? v : JSON.stringify(v);
    };
    const next = {
      title: patch.title ?? String(cur.title ?? ""),
      owner: patch.ownerSessionId !== undefined ? patch.ownerSessionId : (cur.owner_session_id as string | null),
      chatDigest: patch.chatDigest !== undefined ? patch.chatDigest : Number(cur.chat_digest ?? 0) === 1,
      state: patch.state ?? String(cur.state ?? "active"),
      level: pick(patch.level, cur.level),
      escalateAfter: pick(patch.escalateAfterMs, cur.escalate_after),
      staleAfter: pick(patch.staleAfterMs, cur.stale_after),
      lastTick: pick(patch.lastTickAt, cur.last_tick_at),
      staleAt: pick(patch.staleAt, cur.stale_at),
      resultBody: pick(patch.resultBody, cur.result_body),
      resultFinal: patch.resultFinal !== undefined ? patch.resultFinal : Number(cur.result_final ?? 0) === 1,
      resultQuiet: patch.resultQuiet !== undefined ? patch.resultQuiet : Number(cur.result_quiet ?? 0) === 1,
      targets: patch.targets !== undefined ? patch.targets : cur.targets,
      progress: patch.progress !== undefined ? patch.progress : cur.progress,
      summary: patch.summary !== undefined ? patch.summary : cur.summary,
      snoozeUntil: patch.snoozeUntil !== undefined ? patch.snoozeUntil : cur.snooze_until,
      lastEventAt: patch.lastEventAt !== undefined ? patch.lastEventAt : cur.last_event_at,
      stoppedAt: patch.stoppedAt !== undefined ? patch.stoppedAt : cur.stopped_at,
      mode: pick(patch.mode, cur.mode) ?? "external",
      goal: pick(patch.goal, cur.goal),
      instruction: pick(patch.instruction, cur.instruction),
      schedule: patch.schedule !== undefined ? j(patch.schedule) : cur.schedule,
      patrol: patch.patrol !== undefined ? j(patch.patrol) : cur.patrol,
      wakePolicy: patch.wakePolicy !== undefined ? j(patch.wakePolicy) : cur.wake_policy,
      sensor: patch.sensor !== undefined ? j(patch.sensor) : cur.sensor,
      nextRunAt: pick(patch.nextRunAt, cur.next_run_at),
      lastLookAt: pick(patch.lastLookAt, cur.last_look_at),
      dependsOn: patch.dependsOn !== undefined ? JSON.stringify(patch.dependsOn) : cur.depends_on,
      continueOnFailure: patch.continueOnFailure !== undefined ? patch.continueOnFailure : Number(cur.continue_on_failure ?? 0) === 1,
      groupId: pick(patch.groupId, cur.group_id),
      deadline: pick(patch.deadline, cur.deadline),
      until: pick(patch.until, cur.until),
      patrolChecks: pick(patch.patrolChecks, cur.patrol_checks),
      noChangeChecks: pick(patch.noChangeChecks, cur.no_change_checks),
      wakeNoInteraction: pick(patch.wakeNoInteraction, cur.wake_no_interaction),
      wakePaused: patch.wakePaused !== undefined ? patch.wakePaused : Number(cur.wake_paused ?? 0) === 1,
      sensorLive: pick(patch.sensorLive, cur.sensor_live),
      lastWakeAt: pick(patch.lastWakeAt, cur.last_wake_at),
    };
    this.#db.prepare(
      `update watches set title = ?, owner_session_id = ?, chat_digest = ?, state = ?, level = ?,
         escalate_after = ?, stale_after = ?, last_tick_at = ?, stale_at = ?,
         result_body = ?, result_final = ?, result_quiet = ?,
         targets = ?, progress = ?, summary = ?, snooze_until = ?, last_event_at = ?, stopped_at = ?,
         mode = ?, goal = ?, instruction = ?, schedule = ?, patrol = ?, wake_policy = ?, sensor = ?,
         next_run_at = ?, last_look_at = ?, depends_on = ?, continue_on_failure = ?, group_id = ?, deadline = ?, until = ?,
         patrol_checks = ?, no_change_checks = ?, wake_no_interaction = ?, wake_paused = ?,
         sensor_live = ?, last_wake_at = ?,
         revision = revision + 1, updated_at = ?
       where id = ?`,
    ).run(
      next.title, next.owner ?? null, next.chatDigest ? 1 : 0, String(next.state),
      (next.level as string | null) ?? null,
      next.escalateAfter == null ? null : Number(next.escalateAfter),
      next.staleAfter == null ? null : Number(next.staleAfter),
      next.lastTick == null ? null : Number(next.lastTick),
      next.staleAt == null ? null : Number(next.staleAt),
      (next.resultBody as string | null) ?? null, next.resultFinal ? 1 : 0, next.resultQuiet ? 1 : 0,
      typeof next.targets === "string" ? next.targets : JSON.stringify(next.targets ?? []),
      (next.progress as string | null) ?? null, (next.summary as string | null) ?? null,
      next.snoozeUntil == null ? null : Number(next.snoozeUntil),
      next.lastEventAt == null ? null : Number(next.lastEventAt),
      next.stoppedAt == null ? null : Number(next.stoppedAt),
      String(next.mode ?? "external"), (next.goal as string | null) ?? null, (next.instruction as string | null) ?? null,
      (next.schedule as string | null) ?? null, (next.patrol as string | null) ?? null,
      (next.wakePolicy as string | null) ?? null, (next.sensor as string | null) ?? null,
      next.nextRunAt == null ? null : Number(next.nextRunAt),
      next.lastLookAt == null ? null : Number(next.lastLookAt),
      typeof next.dependsOn === "string" ? next.dependsOn : JSON.stringify(next.dependsOn ?? []),
      next.continueOnFailure ? 1 : 0,
      (next.groupId as string | null) ?? null,
      next.deadline == null ? null : Number(next.deadline),
      (next.until as string | null) ?? null,
      Number(next.patrolChecks ?? 0), Number(next.noChangeChecks ?? 0),
      Number(next.wakeNoInteraction ?? 0), next.wakePaused ? 1 : 0,
      (next.sensorLive as string | null) ?? null,
      next.lastWakeAt == null ? null : Number(next.lastWakeAt),
      patch.updatedAt, id,
    );
  }

  // ---- v0.61.0 Watch Runtime: sensors / runs / wake queue ----
  bindWatchSensor(watchId: string, sessionId: string, now: number): void {
    this.#db.prepare(
      `insert into watch_sensors (watch_id, session_id, status, last_seen_at, created_at)
       values (?, ?, 'active', ?, ?)
       on conflict(watch_id, session_id) do update set status = 'active', last_seen_at = excluded.last_seen_at`,
    ).run(watchId, sessionId, now, now);
  }

  setWatchSensorStatus(watchId: string, status: string, now: number): void {
    this.#db.prepare("update watch_sensors set status = ?, last_seen_at = ? where watch_id = ?").run(status, now, watchId);
  }

  deleteWatchSensors(watchId: string): void {
    this.#db.prepare("delete from watch_sensors where watch_id = ?").run(watchId);
  }

  listWatchSensors(watchId: string): Array<{ watchId: string; sessionId: string; status: string; lastSeenAt: number | null; createdAt: number }> {
    const rows = this.#db.prepare("select * from watch_sensors where watch_id = ?").all(watchId) as Record<string, unknown>[];
    return rows.map((r) => ({
      watchId: String(r.watch_id), sessionId: String(r.session_id), status: String(r.status),
      lastSeenAt: r.last_seen_at == null ? null : Number(r.last_seen_at), createdAt: Number(r.created_at),
    }));
  }

  // ---- v0.62.0 Fork Patrol: observer mappings, evidence cursors, observer notes ----
  #observerRow(r: Record<string, unknown>): WatchObserverView {
    return {
      watchId: String(r.watch_id),
      observerSessionId: String(r.observer_session_id),
      forkedFrom: String(r.forked_from),
      sourceSeq: Number(r.source_seq ?? 0),
      sourceAt: r.source_at == null ? null : Number(r.source_at),
      createdAt: Number(r.created_at ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
      lastUsedAt: r.last_used_at == null ? null : Number(r.last_used_at),
      mode: (r.mode as string | null) ?? null,
      backend: (r.backend as string | null) ?? null,
      lastError: (r.last_error as string | null) ?? null,
    };
  }

  getWatchObserver(watchId: string): WatchObserverView | null {
    const r = this.#db.prepare("select * from watch_observers where watch_id = ?").get(watchId) as Record<string, unknown> | undefined;
    return r ? this.#observerRow(r) : null;
  }

  getWatchObserverBySession(sessionId: string): WatchObserverView | null {
    const r = this.#db.prepare("select * from watch_observers where observer_session_id = ?").get(sessionId) as Record<string, unknown> | undefined;
    return r ? this.#observerRow(r) : null;
  }

  listWatchObservers(): WatchObserverView[] {
    const rows = this.#db.prepare("select * from watch_observers order by updated_at desc").all() as Record<string, unknown>[];
    return rows.map((r) => this.#observerRow(r));
  }

  upsertWatchObserver(o: WatchObserverView): void {
    this.#db.prepare(
      `insert into watch_observers (watch_id, observer_session_id, forked_from, source_seq, source_at,
         created_at, updated_at, last_used_at, mode, backend, last_error)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(watch_id) do update set
         observer_session_id = excluded.observer_session_id,
         forked_from = excluded.forked_from,
         source_seq = excluded.source_seq,
         source_at = excluded.source_at,
         updated_at = excluded.updated_at,
         last_used_at = excluded.last_used_at,
         mode = excluded.mode,
         backend = excluded.backend,
         last_error = excluded.last_error`,
    ).run(
      o.watchId, o.observerSessionId, o.forkedFrom, o.sourceSeq, o.sourceAt ?? null,
      o.createdAt, o.updatedAt, o.lastUsedAt ?? null, o.mode ?? null, o.backend ?? null, o.lastError ?? null,
    );
  }

  updateWatchObserver(watchId: string, patch: Partial<Pick<WatchObserverView,
    "observerSessionId" | "forkedFrom" | "sourceSeq" | "sourceAt" | "updatedAt" | "lastUsedAt" | "mode" | "backend" | "lastError">>): void {
    const cur = this.getWatchObserver(watchId);
    if (!cur) return;
    const next = { ...cur, ...patch, updatedAt: patch.updatedAt ?? cur.updatedAt };
    this.upsertWatchObserver(next);
  }

  deleteWatchObserver(watchId: string): void {
    this.#db.prepare("delete from watch_observers where watch_id = ?").run(watchId);
  }

  getPatrolCursor(watchId: string, targetId: string): number | null {
    const r = this.#db.prepare("select last_seq from watch_patrol_cursors where watch_id = ? and target_id = ?")
      .get(watchId, targetId) as { last_seq?: number } | undefined;
    return r == null ? null : Number(r.last_seq ?? 0);
  }

  setPatrolCursor(watchId: string, targetId: string, lastSeq: number, now: number): void {
    this.#db.prepare(
      `insert into watch_patrol_cursors (watch_id, target_id, last_seq, updated_at) values (?, ?, ?, ?)
       on conflict(watch_id, target_id) do update set last_seq = excluded.last_seq, updated_at = excluded.updated_at`,
    ).run(watchId, targetId, Math.max(0, Math.floor(lastSeq)), now);
  }

  deletePatrolCursors(watchId: string): void {
    this.#db.prepare("delete from watch_patrol_cursors where watch_id = ?").run(watchId);
  }

  getObserverNotes(watchId: string): string | null {
    const r = this.#db.prepare("select notes from watch_observer_notes where watch_id = ?").get(watchId) as { notes?: string } | undefined;
    return r ? String(r.notes ?? "") : null;
  }

  setObserverNotes(watchId: string, notes: string, now: number): void {
    this.#db.prepare(
      `insert into watch_observer_notes (watch_id, notes, updated_at) values (?, ?, ?)
       on conflict(watch_id) do update set notes = excluded.notes, updated_at = excluded.updated_at`,
    ).run(watchId, notes, now);
  }

  deleteObserverNotes(watchId: string): void {
    this.#db.prepare("delete from watch_observer_notes where watch_id = ?").run(watchId);
  }

  addWatchRun(r: {
    watchId: string; kind: WatchRunView["kind"]; at: number; verdict?: string | null;
    decision?: string | null; summary?: string | null; error?: string | null;
    durationMs?: number | null; runKey?: string | null; evidence?: string | null;
  }): number {
    try {
      const info = this.#db.prepare(
        `insert into watch_runs (watch_id, kind, at, verdict, decision, summary, error, duration_ms, run_key, evidence)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(r.watchId, r.kind, r.at, r.verdict ?? null, r.decision ?? null, r.summary ?? null,
        r.error ?? null, r.durationMs ?? null, r.runKey ?? null, r.evidence ?? null);
      this.#db.prepare(
        `delete from watch_runs where watch_id = ? and id not in
           (select id from watch_runs where watch_id = ? order by id desc limit 500)`,
      ).run(r.watchId, r.watchId);
      return Number(info.lastInsertRowid);
    } catch {
      return 0; // unique run_key: exactly-once schedule/patrol key
    }
  }

  listWatchRuns(watchId: string, limit = 100): WatchRunView[] {
    const rows = this.#db.prepare("select * from watch_runs where watch_id = ? order by id desc limit ?")
      .all(watchId, Math.max(1, Math.min(500, Math.floor(limit)))) as Record<string, unknown>[];
    return rows.reverse().map((r) => ({
      id: Number(r.id), watchId: String(r.watch_id), kind: String(r.kind) as WatchRunView["kind"],
      at: Number(r.at), verdict: (r.verdict as string | null) ?? null,
      decision: (r.decision as string | null) ?? null, summary: (r.summary as string | null) ?? null,
      error: (r.error as string | null) ?? null, durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
      runKey: (r.run_key as string | null) ?? null, evidence: (r.evidence as string | null) ?? null,
    }));
  }

  #wakeJobRow(r: Record<string, unknown>): WatchWakeJobView {
    return {
      id: String(r.id), watchId: (r.watch_id as string | null) ?? null,
      ownerSessionId: (r.owner_session_id as string | null) ?? null,
      reason: String(r.reason ?? ""), summary: (r.summary as string | null) ?? null,
      prompt: (r.prompt as string | null) ?? null,
      status: String(r.status ?? "pending") as WatchWakeJobView["status"],
      attempts: Number(r.attempts ?? 0), availableAt: Number(r.available_at ?? 0),
      deliveredAt: r.delivered_at == null ? null : Number(r.delivered_at),
      lastError: (r.last_error as string | null) ?? null,
      createdAt: Number(r.created_at ?? 0), updatedAt: Number(r.updated_at ?? 0),
    };
  }

  createWakeJob(job: {
    id: string; watchId?: string | null; ownerSessionId?: string | null; reason: string;
    summary?: string | null; prompt?: string | null; sourceKey?: string | null;
    availableAt: number; createdAt: number;
  }): WatchWakeJobView {
    this.#db.prepare(
      `insert or ignore into watch_wake_jobs
       (id, watch_id, owner_session_id, reason, summary, prompt, source_key, status, attempts, available_at, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    ).run(job.id, job.watchId ?? null, job.ownerSessionId ?? null, job.reason,
      job.summary ?? null, job.prompt ?? null, job.sourceKey ?? null,
      job.availableAt, job.createdAt, job.createdAt);
    return this.#wakeJobRow(this.#db.prepare("select * from watch_wake_jobs where id = ? or (source_key = ? and source_key is not null) limit 1")
      .get(job.id, job.sourceKey ?? "__none__") as Record<string, unknown>)!;
  }

  findMergeableWakeJob(ownerSessionId: string, since: number): WatchWakeJobView | null {
    const r = this.#db.prepare(
      `select * from watch_wake_jobs where owner_session_id = ? and status = 'pending' and created_at >= ?
       order by created_at desc limit 1`,
    ).get(ownerSessionId, since) as Record<string, unknown> | undefined;
    return r ? this.#wakeJobRow(r) : null;
  }

  addWakeItem(item: {
    itemKey: string; jobId: string; watchId?: string | null; title?: string | null;
    reason: string; summary?: string | null; at: number;
  }): boolean {
    const info = this.#db.prepare(
      `insert or ignore into watch_wake_items (item_key, job_id, watch_id, title, reason, summary, at)
       values (?, ?, ?, ?, ?, ?, ?)`,
    ).run(item.itemKey, item.jobId, item.watchId ?? null, item.title ?? null, item.reason, item.summary ?? null, item.at);
    return Number(info.changes ?? 0) > 0;
  }

  listWakeItems(jobId: string): Array<{ itemKey: string; watchId: string | null; title: string | null; reason: string; summary: string | null; at: number }> {
    const rows = this.#db.prepare("select * from watch_wake_items where job_id = ? order by at asc").all(jobId) as Record<string, unknown>[];
    return rows.map((r) => ({
      itemKey: String(r.item_key), watchId: (r.watch_id as string | null) ?? null,
      title: (r.title as string | null) ?? null, reason: String(r.reason ?? ""),
      summary: (r.summary as string | null) ?? null, at: Number(r.at),
    }));
  }

  updateWakeJob(id: string, patch: { prompt?: string | null; summary?: string | null; reason?: string; availableAt?: number; updatedAt: number }): void {
    const cur = this.#db.prepare("select * from watch_wake_jobs where id = ?").get(id) as Record<string, unknown> | undefined;
    if (!cur) return;
    const curPrompt = (cur.prompt as string | null) ?? null;
    const curSummary = (cur.summary as string | null) ?? null;
    const curReason = String(cur.reason ?? "");
    const curAvailable = Number(cur.available_at ?? 0);
    this.#db.prepare(
      `update watch_wake_jobs set prompt = ?, summary = ?, reason = ?, available_at = ?, updated_at = ? where id = ?`,
    ).run(
      patch.prompt !== undefined ? patch.prompt : curPrompt,
      patch.summary !== undefined ? patch.summary : curSummary,
      patch.reason !== undefined ? patch.reason : curReason,
      patch.availableAt !== undefined ? patch.availableAt : curAvailable,
      patch.updatedAt, id,
    );
  }

  listWakeJobs(opts: { status?: string; limit?: number } = {}): WatchWakeJobView[] {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
    const rows = opts.status
      ? this.#db.prepare("select * from watch_wake_jobs where status = ? order by created_at asc limit ?").all(opts.status, limit)
      : this.#db.prepare("select * from watch_wake_jobs order by created_at desc limit ?").all(limit);
    return (rows as Record<string, unknown>[]).map((r) => this.#wakeJobRow(r));
  }

  claimWakeJob(id: string, now: number): WatchWakeJobView | null {
    const cur = this.#db.prepare("select * from watch_wake_jobs where id = ? and status = 'pending'").get(id) as Record<string, unknown> | undefined;
    if (!cur) return null;
    this.#db.prepare("update watch_wake_jobs set status = 'claimed', claimed_at = ?, attempts = attempts + 1, updated_at = ? where id = ? and status = 'pending'")
      .run(now, now, id);
    return this.#wakeJobRow(this.#db.prepare("select * from watch_wake_jobs where id = ?").get(id) as Record<string, unknown>);
  }

  requeueWakeJob(id: string, now: number, err: string | null, availableAt: number): void {
    this.#db.prepare(
      "update watch_wake_jobs set status = 'pending', claimed_at = null, last_error = ?, available_at = ?, updated_at = ? where id = ?",
    ).run(err, availableAt, now, id);
  }

  finishWakeJob(id: string, status: "done" | "failed" | "cancelled", now: number, error?: string | null): void {
    this.#db.prepare(
      "update watch_wake_jobs set status = ?, delivered_at = case when ? = 'done' then ? else delivered_at end, last_error = ?, updated_at = ? where id = ?",
    ).run(status, status, now, error ?? null, now, id);
  }

  cancelWakeJobsForWatch(watchId: string, now: number): number {
    const info = this.#db.prepare(
      "update watch_wake_jobs set status = 'cancelled', updated_at = ? where watch_id = ? and status in ('pending','claimed')",
    ).run(now, watchId);
    return Number(info.changes ?? 0);
  }

  addWakeAttempt(a: {
    jobId: string; watchId?: string | null; ownerSessionId?: string | null;
    at: number; channel: string; woken: boolean; delivered: boolean;
    error?: string | null; reason?: string | null;
  }): void {
    this.#db.prepare(
      `insert into watch_wake_attempts (job_id, watch_id, owner_session_id, at, channel, woken, delivered, error, reason)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(a.jobId, a.watchId ?? null, a.ownerSessionId ?? null, a.at, a.channel,
      a.woken ? 1 : 0, a.delivered ? 1 : 0, a.error ?? null, a.reason ?? null);
  }

  listWakeAttempts(watchId: string, limit = 50): WatchWakeAttemptView[] {
    const rows = this.#db.prepare("select * from watch_wake_attempts where watch_id = ? order by id desc limit ?")
      .all(watchId, Math.max(1, Math.min(200, Math.floor(limit)))) as Record<string, unknown>[];
    return rows.reverse().map((r) => ({
      id: Number(r.id), jobId: String(r.job_id),
      watchId: (r.watch_id as string | null) ?? null,
      ownerSessionId: (r.owner_session_id as string | null) ?? null,
      at: Number(r.at), channel: String(r.channel ?? ""),
      woken: Number(r.woken ?? 0) === 1, delivered: Number(r.delivered ?? 0) === 1,
      error: (r.error as string | null) ?? null, reason: (r.reason as string | null) ?? null,
    }));
  }

  countWakeAttempts(filter: { watchId?: string | null; ownerSessionId?: string | null; since: number; deliveredOnly?: boolean }): number {
    const where: string[] = ["at >= ?"];
    const args: Array<string | number> = [filter.since];
    if (filter.watchId) { where.push("watch_id = ?"); args.push(filter.watchId); }
    if (filter.ownerSessionId) { where.push("owner_session_id = ?"); args.push(filter.ownerSessionId); }
    if (filter.deliveredOnly) where.push("delivered = 1");
    const r = this.#db.prepare(`select count(*) as n from watch_wake_attempts where ${where.join(" and ")}`).get(...args) as { n: number };
    return Number(r?.n ?? 0);
  }

  listWakeJobsForWatch(watchId: string, limit = 20): WatchWakeJobView[] {
    const rows = this.#db.prepare("select * from watch_wake_jobs where watch_id = ? order by created_at desc limit ?")
      .all(watchId, Math.max(1, Math.min(200, Math.floor(limit)))) as Record<string, unknown>[];
    return rows.map((r) => this.#wakeJobRow(r));
  }

  hasWatchEventSource(watchId: string, sourceKey: string): boolean {
    return Boolean(this.#db.prepare("select 1 as x from watch_events where watch_id = ? and source_key = ? limit 1").get(watchId, sourceKey));
  }

  addWatchEvent(watchId: string, kind: WatchEventKind, fingerprint: string | null, summary: string | null, at: number, extra?: {
    sourceKey?: string | null; quiet?: boolean; result?: { body: string; final: boolean; quiet: boolean } | null;
  }): number {
    let info;
    try {
      info = this.#db.prepare(
        `insert into watch_events (watch_id, kind, fingerprint, summary, at, source_key, quiet, result)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(watchId, kind, fingerprint, summary, at, extra?.sourceKey ?? null, extra?.quiet ? 1 : 0,
        extra?.result ? JSON.stringify(extra.result) : null);
    } catch {
      return 0; // UNIQUE(watch_id, source_key): duplicate delivery is a no-op
    }
    this.#db.prepare(
      `delete from watch_events where watch_id = ? and id not in
         (select id from watch_events where watch_id = ? order by id desc limit 200)`,
    ).run(watchId, watchId);
    return Number(info.lastInsertRowid);
  }

  listWatchEvents(watchId: string, limit = 50): WatchEventView[] {
    const n = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.#db.prepare(
      `select id, watch_id, kind, fingerprint, summary, at, source_key, quiet, result from watch_events
       where watch_id = ? order by id desc limit ?`,
    ).all(watchId, n) as Record<string, unknown>[];
    return rows.reverse().map((r) => {
      let result: WatchEventView["result"] = null;
      if (r.result) { try { result = JSON.parse(String(r.result)); } catch { /* ignore */ } }
      return {
        id: Number(r.id), watchId: String(r.watch_id), kind: String(r.kind) as WatchEventKind,
        fingerprint: (r.fingerprint as string | null) ?? null,
        summary: (r.summary as string | null) ?? null, at: Number(r.at),
        sourceKey: (r.source_key as string | null) ?? null,
        quiet: Number(r.quiet ?? 0) === 1 ? true : undefined,
        result,
      };
    });
  }

  listWatchAttentions(watchId: string): WatchAttentionView[] {
    const rows = this.#db.prepare(
      `select fingerprint, summary, since, resolved_at, notified_at, urgency, acked_at, escalated_at
       from watch_attentions where watch_id = ? and resolved_at is null order by since asc`,
    ).all(watchId) as Record<string, unknown>[];
    return rows.map((r) => ({
      fingerprint: String(r.fingerprint), summary: String(r.summary ?? ""), since: Number(r.since),
      resolvedAt: r.resolved_at == null ? null : Number(r.resolved_at),
      notifiedAt: r.notified_at == null ? null : Number(r.notified_at),
      urgency: (String(r.urgency ?? "now") === "later" ? "later" : "now"),
      ackedAt: r.acked_at == null ? null : Number(r.acked_at),
      escalatedAt: r.escalated_at == null ? null : Number(r.escalated_at),
    }));
  }

  addWatchAttention(watchId: string, fingerprint: string, summary: string, since: number, urgency: "now" | "later" = "now"): void {
    this.#db.prepare(
      `insert into watch_attentions (watch_id, fingerprint, summary, since, urgency)
       values (?, ?, ?, ?, ?) on conflict(watch_id, fingerprint) do nothing`,
    ).run(watchId, fingerprint, summary, since, urgency);
  }

  resolveWatchAttentions(watchId: string, fingerprint: string | null, at: number): string[] {
    const open = this.#db.prepare(
      "select fingerprint from watch_attentions where watch_id = ? and resolved_at is null" +
      (fingerprint === null ? "" : " and fingerprint = ?"),
    ).all(...(fingerprint === null ? [watchId] : [watchId, fingerprint])) as { fingerprint: string }[];
    const stmt = this.#db.prepare(
      "update watch_attentions set resolved_at = ? where watch_id = ? and fingerprint = ? and resolved_at is null",
    );
    for (const r of open) stmt.run(at, watchId, r.fingerprint);
    return open.map((r) => r.fingerprint);
  }

  markWatchAttentionNotified(watchId: string, fingerprint: string, at: number): void {
    this.#db.prepare(
      "update watch_attentions set notified_at = ? where watch_id = ? and fingerprint = ?",
    ).run(at, watchId, fingerprint);
  }

  markWatchAttentionAcked(watchId: string, fingerprint: string | null, at: number): string[] {
    const open = this.#db.prepare(
      "select fingerprint from watch_attentions where watch_id = ? and resolved_at is null and acked_at is null" +
      (fingerprint === null ? "" : " and fingerprint = ?"),
    ).all(...(fingerprint === null ? [watchId] : [watchId, fingerprint])) as { fingerprint: string }[];
    const stmt = this.#db.prepare("update watch_attentions set acked_at = ? where watch_id = ? and fingerprint = ?");
    for (const r of open) stmt.run(at, watchId, r.fingerprint);
    return open.map((r) => r.fingerprint);
  }

  markWatchAttentionEscalated(watchId: string, fingerprint: string, at: number): void {
    this.#db.prepare("update watch_attentions set escalated_at = ? where watch_id = ? and fingerprint = ?")
      .run(at, watchId, fingerprint);
  }

  // ---- durable outbox (#10/#12/#13) ----
  enqueueOutbox(o: {
    sourceKey: string; sessionId?: string | null; watchId?: string | null; kind: string;
    payload?: Record<string, unknown>; deliverAt: number; createdAt: number;
  }): { inserted: boolean; id: number; status: string } {
    const info = this.#db.prepare(
      `insert or ignore into watch_outbox (source_key, session_id, watch_id, kind, payload, deliver_at, created_at)
       values (?, ?, ?, ?, ?, ?, ?)`,
    ).run(o.sourceKey, o.sessionId ?? null, o.watchId ?? null, o.kind, JSON.stringify(o.payload ?? {}), o.deliverAt, o.createdAt);
    const row = this.#db.prepare("select id, status from watch_outbox where source_key = ?").get(o.sourceKey) as { id: number; status: string };
    return { inserted: Number(info.changes) > 0, id: Number(row.id), status: row.status };
  }

  getOutboxBySource(sourceKey: string): (OutboxRow & { payload: Record<string, unknown> }) | null {
    const r = this.#db.prepare("select * from watch_outbox where source_key = ?").get(sourceKey) as Record<string, unknown> | undefined;
    return r ? this.#outboxRow(r) : null;
  }

  #outboxRow(r: Record<string, unknown>): OutboxRow & { payload: Record<string, unknown> } {
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(String(r.payload ?? "{}")); } catch { /* ignore */ }
    return {
      id: Number(r.id), sourceKey: String(r.source_key), sessionId: (r.session_id as string | null) ?? null,
      watchId: (r.watch_id as string | null) ?? null, kind: String(r.kind), payload,
      deliverAt: Number(r.deliver_at), status: String(r.status), attempts: Number(r.attempts ?? 0),
      claimedAt: r.claimed_at == null ? null : Number(r.claimed_at),
      deliveredAt: r.delivered_at == null ? null : Number(r.delivered_at),
      finalizedAt: r.finalized_at == null ? null : Number(r.finalized_at),
      createdAt: Number(r.created_at),
    };
  }

  listOutbox(status?: string): Array<OutboxRow & { payload: Record<string, unknown> }> {
    const rows = (status
      ? this.#db.prepare("select * from watch_outbox where status = ? order by id asc").all(status)
      : this.#db.prepare("select * from watch_outbox order by id asc").all()) as Record<string, unknown>[];
    return rows.map((r) => this.#outboxRow(r));
  }

  claimOutbox(now: number, limit = 10): Array<OutboxRow & { payload: Record<string, unknown> }> {
    const rows = this.#db.prepare(
      "select * from watch_outbox where status = 'pending' and deliver_at <= ? order by deliver_at asc, id asc limit ?",
    ).all(now, limit) as Record<string, unknown>[];
    const claimed: Array<OutboxRow & { payload: Record<string, unknown> }> = [];
    const upd = this.#db.prepare(
      "update watch_outbox set status = 'claimed', claimed_at = ?, attempts = attempts + 1 where id = ? and status = 'pending'",
    );
    for (const r of rows) {
      const info = upd.run(now, Number(r.id));
      if (Number(info.changes) === 1) {
        const fresh = this.#db.prepare("select * from watch_outbox where id = ?").get(Number(r.id)) as Record<string, unknown>;
        claimed.push(this.#outboxRow(fresh));
      }
    }
    return claimed;
  }

  markOutboxDelivered(id: number, at: number): void {
    this.#db.prepare("update watch_outbox set status = 'done', delivered_at = ? where id = ? and status = 'claimed'").run(at, id);
  }

  finalizeOutbox(id: number, at: number): void {
    this.#db.prepare("update watch_outbox set status = 'finalized', finalized_at = ? where id = ? and status = 'done'").run(at, id);
  }

  requeueOutbox(id: number, deliverAt: number): void {
    this.#db.prepare("update watch_outbox set status = 'pending', deliver_at = ?, claimed_at = null where id = ? and status in ('pending','claimed')").run(deliverAt, id);
  }

  recoverOutbox(now: number): { finalized: number; requeued: number } {
    const fin = this.#db.prepare("update watch_outbox set status = 'finalized', finalized_at = ? where status = 'done'").run(now);
    const req = this.#db.prepare("update watch_outbox set status = 'pending', claimed_at = null where status = 'claimed'").run();
    return { finalized: Number(fin.changes), requeued: Number(req.changes) };
  }

  // ---- digest accumulation ----
  setDigestPending(watchId: string, targetId: string, line: string, at: number): void {
    this.#db.prepare(
      `insert into watch_digest_pending (watch_id, target_id, line, at) values (?, ?, ?, ?)
       on conflict(watch_id, target_id) do update set line = excluded.line, at = excluded.at`,
    ).run(watchId, targetId, line, at);
  }

  listDigestPending(watchId: string): Array<{ targetId: string; line: string; at: number }> {
    const rows = this.#db.prepare("select target_id, line, at from watch_digest_pending where watch_id = ? order by at asc, target_id asc limit 8")
      .all(watchId) as Record<string, unknown>[];
    return rows.map((r) => ({ targetId: String(r.target_id), line: String(r.line), at: Number(r.at) }));
  }

  clearDigestPending(watchId: string): void {
    this.#db.prepare("delete from watch_digest_pending where watch_id = ?").run(watchId);
  }

  hasDigestPending(watchId: string): boolean {
    return Boolean(this.#db.prepare("select 1 as x from watch_digest_pending where watch_id = ? limit 1").get(watchId));
  }

  // ---- global watch change cursor ----
  appendWatchChange(watchId: string, kind: string, watch: WatchView | null, at: number): number {
    const info = this.#db.prepare("insert into watch_changes (watch_id, kind, payload, at) values (?, ?, ?, ?)")
      .run(watchId, kind, JSON.stringify(watch ?? null), at);
    this.#db.prepare("delete from watch_changes where seq not in (select seq from watch_changes order by seq desc limit 1000)").run();
    return Number(info.lastInsertRowid);
  }

  watchCursor(): number {
    const r = this.#db.prepare("select coalesce(max(seq), 0) as seq from watch_changes").get() as { seq: number };
    return Number(r?.seq ?? 0);
  }

  watchChangesSince(seq: number, limit = 500): Array<{ seq: number; watchId: string; kind: string; watch: WatchView | null; at: number }> {
    const rows = this.#db.prepare("select seq, watch_id, kind, payload, at from watch_changes where seq > ? order by seq asc limit ?")
      .all(seq, limit) as Record<string, unknown>[];
    return rows.map((r) => {
      let w: WatchView | null = null;
      try { w = JSON.parse(String(r.payload)) as WatchView | null; } catch { /* ignore */ }
      return { seq: Number(r.seq), watchId: String(r.watch_id), kind: String(r.kind), watch: w, at: Number(r.at) };
    });
  }

  // ---- reminders ----
  createReminder(r: { id: string; text: string; deliverAt: number; ownerSessionId?: string | null; createdAt: number; sourceKey?: string | null }): WatchReminderView {
    this.#db.prepare(
      "insert or ignore into watch_reminders (id, text, deliver_at, owner_session_id, created_at, source_key) values (?, ?, ?, ?, ?, ?)",
    ).run(r.id, r.text, r.deliverAt, r.ownerSessionId ?? null, r.createdAt, r.sourceKey ?? null);
    return {
      id: r.id, text: r.text, deliverAt: r.deliverAt, deliveredAt: null,
      ownerSessionId: r.ownerSessionId ?? null, createdAt: r.createdAt,
    };
  }

  listReminders(limit = 30): WatchReminderView[] {
    const n = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.#db.prepare(
      `select id, text, deliver_at, delivered_at, owner_session_id, created_at from watch_reminders
       order by deliver_at desc, created_at desc limit ?`,
    ).all(n) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id), text: String(r.text ?? ""), deliverAt: Number(r.deliver_at),
      deliveredAt: r.delivered_at == null ? null : Number(r.delivered_at),
      ownerSessionId: (r.owner_session_id as string | null) ?? null, createdAt: Number(r.created_at),
    }));
  }

  dueReminders(now: number, limit = 50): WatchReminderView[] {
    const rows = this.#db.prepare(
      `select id, text, deliver_at, delivered_at, owner_session_id, created_at from watch_reminders
       where delivered_at is null and deliver_at <= ? order by deliver_at asc limit ?`,
    ).all(now, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id), text: String(r.text ?? ""), deliverAt: Number(r.deliver_at),
      deliveredAt: null, ownerSessionId: (r.owner_session_id as string | null) ?? null,
      createdAt: Number(r.created_at),
    }));
  }

  markReminderDelivered(id: string, at: number): void {
    this.#db.prepare("update watch_reminders set delivered_at = ? where id = ? and delivered_at is null").run(at, id);
  }

  // ---- intent / evaluation ledger ----
  createGoal(g: { id: string; title: string; steps?: Array<{ id: string; title: string; state?: string }>; createdAt: number }): GoalView {
    this.#db.prepare("insert into goals (id, title, state, created_at, updated_at) values (?, ?, 'active', ?, ?)")
      .run(g.id, g.title, g.createdAt, g.createdAt);
    for (const s of g.steps ?? []) {
      this.#db.prepare("insert into goal_steps (goal_id, id, title, state, updated_at) values (?, ?, ?, ?, ?)")
        .run(g.id, s.id, s.title, s.state ?? "pending", g.createdAt);
    }
    return this.getGoal(g.id)!;
  }

  getGoal(id: string): GoalView | null {
    const g = this.#db.prepare("select * from goals where id = ?").get(id) as Record<string, unknown> | undefined;
    if (!g) return null;
    const steps = (this.#db.prepare("select id, title, state, updated_at from goal_steps where goal_id = ? order by rowid asc").all(id) as Record<string, unknown>[])
      .map((r) => ({ id: String(r.id), title: String(r.title), state: String(r.state) as GoalStepView["state"], updatedAt: Number(r.updated_at) }));
    const proposals = (this.#db.prepare("select * from plan_proposals where goal_id = ? order by created_at asc, rowid asc").all(id) as Record<string, unknown>[])
      .map((r) => ({
        id: String(r.id), goalId: String(r.goal_id), title: String(r.title), reason: String(r.reason ?? ""),
        steps: JSON.parse(String(r.steps ?? "[]")) as PlanProposalView["steps"],
        status: String(r.status) as PlanProposalView["status"],
        createdAt: Number(r.created_at), decidedAt: r.decided_at == null ? null : Number(r.decided_at),
      }));
    const evaluations = (this.#db.prepare("select * from evaluations where goal_id = ? order by created_at asc, rowid asc").all(id) as Record<string, unknown>[])
      .map((r) => this.#evalRow(r));
    return {
      id: String(g.id), title: String(g.title), state: String(g.state) as GoalView["state"],
      steps, proposals, evaluations, createdAt: Number(g.created_at), updatedAt: Number(g.updated_at),
    };
  }

  listGoals(): GoalView[] {
    const rows = this.#db.prepare("select id from goals order by updated_at desc").all() as { id: string }[];
    return rows.map((r) => this.getGoal(r.id)!).filter(Boolean);
  }

  updateGoal(id: string, patch: { title?: string; state?: string; updatedAt: number }): void {
    const cur = this.#db.prepare("select * from goals where id = ?").get(id) as Record<string, unknown> | undefined;
    if (!cur) return;
    this.#db.prepare("update goals set title = ?, state = ?, updated_at = ? where id = ?")
      .run(patch.title ?? String(cur.title ?? ""), patch.state ?? String(cur.state ?? ""), patch.updatedAt, id);
  }

  setGoalStep(goalId: string, stepId: string, patch: { title?: string; state?: string; updatedAt: number }): void {
    const cur = this.#db.prepare("select * from goal_steps where goal_id = ? and id = ?").get(goalId, stepId) as Record<string, unknown> | undefined;
    if (!cur) {
      if (!patch.title) return;
      this.#db.prepare("insert into goal_steps (goal_id, id, title, state, updated_at) values (?, ?, ?, ?, ?)")
        .run(goalId, stepId, patch.title, patch.state ?? "pending", patch.updatedAt);
      return;
    }
    this.#db.prepare("update goal_steps set title = ?, state = ?, updated_at = ? where goal_id = ? and id = ?")
      .run(patch.title ?? String(cur.title ?? ""), patch.state ?? String(cur.state ?? ""), patch.updatedAt, goalId, stepId);
  }

  replaceGoalSteps(goalId: string, steps: Array<{ id?: string; title: string; state?: string }>, at: number): void {
    this.#db.prepare("delete from goal_steps where goal_id = ?").run(goalId);
    steps.forEach((s, i) => {
      this.#db.prepare("insert into goal_steps (goal_id, id, title, state, updated_at) values (?, ?, ?, ?, ?)")
        .run(goalId, s.id ?? `s${i + 1}`, s.title, s.state ?? "pending", at);
    });
  }

  createProposal(p: { id: string; goalId: string; title: string; reason?: string; steps: PlanProposalView["steps"]; createdAt: number }): PlanProposalView {
    this.#db.prepare("insert into plan_proposals (id, goal_id, title, reason, steps, status, created_at) values (?, ?, ?, ?, ?, 'pending', ?)")
      .run(p.id, p.goalId, p.title, p.reason ?? "", JSON.stringify(p.steps), p.createdAt);
    return this.getGoal(p.goalId)!.proposals.find((x) => x.id === p.id)!;
  }

  decideProposal(id: string, status: "accepted" | "dismissed", at: number): PlanProposalView | null {
    this.#db.prepare("update plan_proposals set status = ?, decided_at = ? where id = ? and status = 'pending'").run(status, at, id);
    const r = this.#db.prepare("select * from plan_proposals where id = ?").get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id), goalId: String(r.goal_id), title: String(r.title), reason: String(r.reason ?? ""),
      steps: JSON.parse(String(r.steps ?? "[]")), status: String(r.status) as PlanProposalView["status"],
      createdAt: Number(r.created_at), decidedAt: r.decided_at == null ? null : Number(r.decided_at),
    };
  }

  #evalRow(r: Record<string, unknown>): EvaluationView {
    return {
      id: String(r.id), goalId: (r.goal_id as string | null) ?? null,
      contractHash: String(r.contract_hash), runId: String(r.run_id), attempt: Number(r.attempt),
      verdict: String(r.verdict) as EvaluationView["verdict"], decision: String(r.decision) as EvaluationView["decision"],
      evidenceDigest: String(r.evidence_digest), summary: String(r.summary ?? ""), createdAt: Number(r.created_at),
    };
  }

  getEvaluation(contractHash: string, runId: string, attempt: number): EvaluationView | null {
    const r = this.#db.prepare("select * from evaluations where contract_hash = ? and run_id = ? and attempt = ?")
      .get(contractHash, runId, attempt) as Record<string, unknown> | undefined;
    return r ? this.#evalRow(r) : null;
  }

  addEvaluation(e: Omit<EvaluationView, "id"> & { id?: string }): EvaluationView {
    const id = e.id ?? `e_${e.contractHash.slice(0, 8)}_${e.runId}_${e.attempt}`;
    this.#db.prepare(
      `insert or ignore into evaluations (id, goal_id, contract_hash, run_id, attempt, verdict, decision, evidence_digest, summary, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, e.goalId ?? null, e.contractHash, e.runId, e.attempt, e.verdict, e.decision, e.evidenceDigest, e.summary, e.createdAt);
    return this.getEvaluation(e.contractHash, e.runId, e.attempt)!;
  }

  // ---- feedback / rules / observer ----
  addFeedback(f: WatchFeedbackView): void {
    this.#db.prepare("insert or replace into watch_feedback (id, watch_id, fingerprint, value, at) values (?, ?, ?, ?, ?)")
      .run(f.id, f.watchId, f.fingerprint ?? null, f.value, f.at);
  }

  listFeedback(limit = 200): WatchFeedbackView[] {
    const rows = this.#db.prepare("select * from watch_feedback order by at desc limit ?").all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id), watchId: String(r.watch_id), fingerprint: (r.fingerprint as string | null) ?? null,
      value: String(r.value) as WatchFeedbackView["value"], at: Number(r.at),
    }));
  }

  listRules(): LearnedRuleView[] {
    const rows = this.#db.prepare("select * from learned_rules order by created_at asc").all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id), text: String(r.text), enabled: Number(r.enabled ?? 1) === 1,
      source: (r.source as string | null) ?? null, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    }));
  }

  addRule(r: LearnedRuleView): void {
    this.#db.prepare(
      `insert into learned_rules (id, text, enabled, source, created_at, updated_at) values (?, ?, ?, ?, ?, ?)
       on conflict(id) do update set text = excluded.text, enabled = excluded.enabled, updated_at = excluded.updated_at`,
    ).run(r.id, r.text, r.enabled ? 1 : 0, r.source ?? null, r.createdAt, r.updatedAt);
  }

  updateRule(id: string, patch: { text?: string; enabled?: boolean; updatedAt: number }): LearnedRuleView | null {
    const cur = this.#db.prepare("select * from learned_rules where id = ?").get(id) as Record<string, unknown> | undefined;
    if (!cur) return null;
    this.#db.prepare("update learned_rules set text = ?, enabled = ?, updated_at = ? where id = ?")
      .run(patch.text ?? String(cur.text ?? ""), (patch.enabled !== undefined ? patch.enabled : Number(cur.enabled) === 1) ? 1 : 0, patch.updatedAt, id);
    return this.listRules().find((r) => r.id === id) ?? null;
  }

  addObserverLook(l: ObserverLookView): void {
    this.#db.prepare(
      `insert into observer_looks (id, watch_id, at, verdict, decision, summary, reason, held_back, error, duration_ms, budget_used)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(l.id, l.watchId ?? null, l.at, l.verdict, l.decision, l.summary, l.reason ?? null, l.heldBack ?? null,
      l.error ?? null, l.durationMs ?? null, l.budgetUsed ?? null);
  }

  listObserverLooks(limit = 50): ObserverLookView[] {
    const rows = this.#db.prepare("select * from observer_looks order by at desc limit ?").all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id), watchId: (r.watch_id as string | null) ?? null, at: Number(r.at),
      verdict: String(r.verdict), decision: String(r.decision), summary: String(r.summary ?? ""),
      reason: (r.reason as string | null) ?? null, heldBack: (r.held_back as string | null) ?? null,
      error: (r.error as string | null) ?? null,
      durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
      budgetUsed: r.budget_used == null ? null : Number(r.budget_used),
    }));
  }

  getObserverState(): { paused: boolean; pausedReason: string | null; pausedAt: number | null; raisedWithoutInteraction: number; budget: Record<string, number> } {
    const r = this.#db.prepare("select * from observer_state where id = 1").get() as Record<string, unknown> | undefined;
    if (!r) return { paused: false, pausedReason: null, pausedAt: null, raisedWithoutInteraction: 0, budget: {} };
    let budget: Record<string, number> = {};
    try { budget = JSON.parse(String(r.budget ?? "{}")) as Record<string, number>; } catch { /* ignore */ }
    return {
      paused: Number(r.paused ?? 0) === 1, pausedReason: (r.paused_reason as string | null) ?? null,
      pausedAt: r.paused_at == null ? null : Number(r.paused_at),
      raisedWithoutInteraction: Number(r.raised_without_interaction ?? 0), budget,
    };
  }

  saveObserverState(patch: { paused?: boolean; pausedReason?: string | null; pausedAt?: number | null; raisedWithoutInteraction?: number; budget?: Record<string, number> }): void {
    const cur = this.getObserverState();
    this.#db.prepare(
      `insert into observer_state (id, paused, paused_reason, paused_at, raised_without_interaction, budget)
       values (1, ?, ?, ?, ?, ?)
       on conflict(id) do update set paused = excluded.paused, paused_reason = excluded.paused_reason,
         paused_at = excluded.paused_at, raised_without_interaction = excluded.raised_without_interaction,
         budget = excluded.budget`,
    ).run(
      (patch.paused ?? cur.paused) ? 1 : 0,
      patch.pausedReason !== undefined ? patch.pausedReason : cur.pausedReason,
      patch.pausedAt !== undefined ? patch.pausedAt : cur.pausedAt,
      patch.raisedWithoutInteraction ?? cur.raisedWithoutInteraction,
      JSON.stringify(patch.budget ?? cur.budget),
    );
  }

  addMorningBrief(item: MorningBriefItem): void {
    this.#db.prepare("insert or replace into morning_brief (id, watch_id, title, body, at, kind) values (?, ?, ?, ?, ?, ?)")
      .run(item.id, item.watchId ?? null, item.title, item.body, item.at, item.kind);
    this.#db.prepare("delete from morning_brief where id not in (select id from morning_brief order by at desc limit 100)").run();
  }

  listMorningBrief(limit = 20): MorningBriefItem[] {
    const rows = this.#db.prepare("select * from morning_brief order by at desc limit ?").all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id), watchId: (r.watch_id as string | null) ?? null, title: String(r.title),
      body: String(r.body), at: Number(r.at), kind: String(r.kind) as MorningBriefItem["kind"],
    }));
  }
}

export interface OutboxRow {
  id: number;
  sourceKey: string;
  sessionId: string | null;
  watchId: string | null;
  kind: string;
  payload: Record<string, unknown>;
  deliverAt: number;
  status: string;
  attempts: number;
  claimedAt: number | null;
  deliveredAt: number | null;
  finalizedAt: number | null;
  createdAt: number;
}

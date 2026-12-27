/**
 * The cockpit CLI's data plane, as pure functions.
 *
 * WHAT THIS IS FOR
 * An agent inside the cockpit is blind: the whole instrument panel (what the other sessions are
 * doing, what they were told, which one is waiting for an approval) lives in this server's store and
 * is visible only to the operator. This module is the READ side of the one channel that lets an agent
 * see it — plus the shape of the controlled `send` — kept as pure functions so the CLI contract can
 * be unit-tested without a server or a socket.
 *
 * WHAT IT DELIBERATELY IS NOT
 * Intelligence. It selects, truncates and labels; it never summarises, never decides what an agent
 * "should" know, and never rewrites a message. The server's red line (the UI holds no intelligence)
 * applies to the agent-facing data plane for the same reason: a machine that paraphrases the cockpit
 * is a machine that can be wrong about the cockpit.
 *
 * The CLI is `bin/hermes-studio-cockpit.mjs`; the routes are in `index.ts` (`/api/cockpit/*`). Both are
 * thin: every decision about WHAT may be seen lives here, so there is one answer, not three.
 */
import type { PlanSnapshot, SessionInfo, StoredMessage } from "../../../shared/src/index.js";
import {
  NODE_STATUS_LABEL, INSTANCE_STATUS_LABEL, JUDGE_VERDICT_LABEL,
} from "../../../shared/src/index.js";

/** Version of the shapes this file produces. Bumped when a field changes MEANING; additive fields
 *  do not bump it (a reader that does not know a field must not break — same rule the ACP plan v2
 *  adoption used). v3 (#128): `meta.available` changed from "rows this call read" to the WHOLE
 *  session row count; `meta.window` is the additive field that carries the old meaning. */
export const COCKPIT_SCHEMA_VERSION = 3;

/** How many messages `messages --tail` may return at most, and the default when --tail is absent.
 *  v0.34.1: the operator set the default to 40 (it used to be 10). The tail is for "what is it doing
 *  NOW", not for mirroring a transcript into another agent's context — an agent that pastes 400
 *  messages into its own prompt has spent the operator's tokens on history nobody asked for. */
export const MESSAGES_TAIL_MAX = 40;
export const MESSAGES_TAIL_DEFAULT = 40;

/** `messages --role` / `--user` (issue #76).
 *
 *  Why this exists at all: `--tail` used to be "the last N rows, whatever kind they are", and on a
 *  real transcript that is almost never what a reader wants. Measured on one machine: 27,008 tool
 *  rows and 22,286 thought rows against 1,974 user rows — 3% of the table. A `--tail 10` therefore
 *  returns ten tool/thought rows and ZERO of the thing that says what the operator actually asked
 *  for, so an observer ends up pulling `--tail 40` and sifting.
 *
 *  The filter is applied BEFORE the tail slice (see `tailMessages`): filtering after the slice would
 *  make `--user --tail 3` answer "0 rows" on any session whose last ten rows are tool output, which
 *  reads to a model as "the user never said anything". */
export const MESSAGE_ROLES = ["user", "agent", "tool", "thought", "plan"] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];
export function isMessageRole(v: string): v is MessageRole {
  return (MESSAGE_ROLES as readonly string[]).includes(v);
}

/** #127 → v0.34.1: the ROW cap is kept because `session messages` is an agent-facing read: an
 *  unbounded tail is the easiest way to blow a prompt budget. Per-message character cut is GONE —
 *  the operator asked for complete single messages by default, so no second budget is exposed.
 *  Read on every call so a running server can be tuned without a restart; anything that is not a
 *  positive integer falls back to the shipped default (never NaN / 0 / Infinity into `slice`). */
const ENV_MESSAGES_TAIL_MAX = "HERMES_STUDIO_MESSAGES_TAIL_MAX";
function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) return fallback;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}
export function messagesTailMax(): number {
  return positiveIntEnv(ENV_MESSAGES_TAIL_MAX, MESSAGES_TAIL_MAX);
}

/** Room name of the send gate in the operator's settings (`agent.cockpitSend`). Named in one place
 *  because the CLI text, the settings page and the server gate all have to agree. */
export const SEND_SETTING = "agent.cockpitSend";

export type CockpitSessionRow = {
  id: string;
  name: string;
  backend: string;
  status: string;
  /** the directory the agent process was spawned in */
  cwd: string;
  /** the WORKSPACE the rail groups by (`workspace || cwd` on the session) — what an operator means
   *  when they say 「这个项目里的会话」. Equal to `cwd` unless the operator re-pointed the panels. */
  workspace: string;
  /** when the session was created — the other end of the clock from `lastAt` */
  createdAt: number;
  /** who named it: absent/null = the operator, a session id = that session's agent renamed it */
  titleBy?: string | null;
  /** this row is the CALLER — reported in the list, but never a send target */
  self?: boolean;
  /** no agent process: the message would have to wake it first */
  cold: boolean;
  /** you MAY wake this row (issue #41): it is cold, not archived, so `session wake` / `send --wake`
   *  can start it. Capability, not permission — whether waking is allowed at all is the operator's
   *  驾驶舱互发消息 switch, reported once in `capabilities.scope.wake`. */
  wakeable: boolean;
  /** on the operator's 已归档 shelf — OUT of scope for the cockpit channel */
  archived: boolean;
  /** last talked to (wall clock) */
  lastAt: number;
  /** the operator's LABEL for this session (待做/进行中/已完成) — a hand-set field, never inferred
   *  from a run. `source` says who set it (manual/cli/migration/server) so an agent reading the list
   *  can tell 「the operator moved it」 from 「it was born that way」. */
  stage: string;
  stageSource?: string | null;
  /** when the label was last set */
  stageAt?: number | null;
  /** plan progress as the card shows it (0/0 = no plan) */
  plan: { done: number; total: number; title: string | null };
  /** approvals this session is WAITING on right now — the one thing worth waking someone for */
  permissions: number;
  /** the operator is looking at this session (it is the active tab) */
  focused?: boolean;
};

export type CockpitMessageRow = {
  seq: number;
  kind: string;
  at: number;
  /** COMPLETE text of one stored message; no per-message character cut in v0.34.1. */
  text: string;
  /** Kept for schema compatibility only — always false now that single messages are never cut. */
  truncated: boolean;
};

/** What `cockpit capabilities` prints. Self-description is the reason the CLI can stay thin: an
 *  agent that reads this once knows every command, every field and every truncation rule without a
 *  doc that drifts. */
export function capabilities(sendEnabled: boolean): Record<string, unknown> {
  return {
    schema_version: COCKPIT_SCHEMA_VERSION,
    bin: "hermes-studio <noun> <verb> — sessions are the noun; capabilities/skill sit at the top level",
    commands: [
      { name: "capabilities", args: [], returns: "this object — the contract, without needing a doc" },
      { name: "skill", args: ["--path"], returns: "the CLI's own skill document (skills/hermes-studio-cockpit/SKILL.md), served from the package with no auth" },
      { name: "main-bot preset", args: ["--diff"], returns: "READ-ONLY. With no flag: the shipped Main Bot AGENTS.md in full, with a # 版本 / # 日期 header. --diff: standard unified diff against <data>/main-bot/AGENTS.md (empty when identical; a human hint on stderr when the file does not exist). No --write/--reset: merging is the Main Bot's job, not this CLI's." },
      {
        name: "session list",
        args: ["--here", "--workspace <path>", "--status <s>", "--waiting", "--since <when>", "--created-since <when>", "--grep <text>", "--sort last|created|name", "--limit N", "--offset N", "--all", "--archived", "--include-self", "--by workspace", "--table"],
        returns: "who you are + the sessions in scope that match (id/name/workspace/status/cold/archived/createdAt/lastAt/plan/permissions/self/titleBy); --by workspace adds `groups` to data, --table prints a human table INSTEAD of JSON. Archived sessions are hidden by default: `--all` includes them, `--archived` shows ONLY them (the two are exclusive — both at once is bad_request; archiving is not a delete and `session unarchive <id>` brings a row back). Filters are applied to the WHOLE scope BEFORE paging; meta.next is the --offset of the next page (null at the end), meta.cold_omitted counts cold rows AFTER this page (0 at the end), meta.capped mirrors next, and meta.scope names which pool was read (live+cold / live+cold+archived / archived only). schema_version 2 redefined capped/cold_omitted: non-zero no longer means 'hidden forever', it means 'more rows are reachable'",
      },
      { name: "session rename", args: ["<id>", "<title…>", "--auto"], returns: "name a session (--auto clears back to the generated name)" },
      { name: "session show", args: ["<id>"], returns: "one session in detail, including any approval it is waiting on" },
      { name: "session messages", args: ["<id>", "--tail N", "--role <k>", "--user"], returns: `schema_version 3: the last N messages (default ${MESSAGES_TAIL_DEFAULT}, max ${messagesTailMax()} — operator override: HERMES_STUDIO_MESSAGES_TAIL_MAX), each returned COMPLETE (no per-message cut). --role keeps one kind (${MESSAGE_ROLES.join("|")}) and filters BEFORE the tail, so --user --tail 3 answers three user messages even after forty tool rows; --user is --role user. meta reports asked/returned/available/window/filtered/role/capped/chars: capped means a bigger --tail would return more rows, available is the WHOLE session row count, window is how many rows this call read, filtered is the pool the tail came from, and chars is the exact sum of returned text lengths so you can price the prompt BEFORE pasting it` },
      { name: "session plan", args: ["<id>", "[--clear]"], returns: "`session plan <id>` READS the plan object the operator's card renders (title/items/explanation/terminal). `session plan <id> --clear` retires the live plan card explicitly (operator credential only; transcript history stays; a native ACP-frame backend keeps its card and answers 409 code:plan_frames_owned). The agent-side verb is the studio_plan MCP tool `clear_plan`; an empty `items` list on update_plan is still refused, never treated as clear" },
      {
        name: "session model",
        args: ["<id>", "[<provider/model|choiceId>]", "[--remember]"],
        returns: "one command, two modes. `session model <id>` READS the session's model; `session model <id> <provider/model|choiceId> [--remember]` SWITCHES it through mgr.setModel (the very method the web picker uses). A pick is SESSION-ONLY by default: no config write, and the handshake/recent-selection caches are not touched, so new sessions and other sessions keep their model. --remember also writes the pick to the profile's model default (scope:\"global\") — the web picker's plain-click semantics. The answer always carries model, pending_model, context_budget (plus available_models) so a script can read back what it just set, and model_switch {scope, modelId, applied, pending, globalSaved, globalError} when this call made a switch. A BUSY session is NOT refused: the pick is queued (model_switch.pending:true, pending_model set, model unchanged) and takes effect at the next turn; an unknown model answers unknown_model; a missing id/modelId answers bad_request",
      },
      {
        name: "model default",
        args: ["[<provider/model|choiceId>]", "[--backend <id>]", "[--profile <name>]"],
        returns: "#176: read or set the PROFILE's persisted default model with NO session. `model default` answers {backend, profile, model, provider, base_url, api_mode, file, availableModels} — read straight from the agent's config.yaml (hermes by default, or the backend row named with --backend / the profile with --profile). `model default <pick>` writes model.default (+ provider/endpoint keys) through the same atomic write the picker's global action uses; a refusal answers code:model_default_refused with the previous valid default kept (message names it) — never a half-written pair. Requires the cockpit credential (operator or agent), loopback only",
      },
      {
        name: "session context-window",
        args: ["<id>", "[--256k|--512k|--1m|--auto]"],
        returns: "one command, two modes. `session context-window <id>` READS the effective context window; `session context-window <id> --256k|--512k|--1m|--auto` WRITES it through mgr.setContextLimit (the same method the web gauge uses). The three fixed tiers are 262144 / 524288 / 1048576 tokens; --auto clears the session AND the model's remembered window (the web's forgetModel). Any other value is REFUSED with code:bad_budget (no silent clamp). The answer always carries model and context_budget (plus context_limit / model_context_limit / reported_window / budget_source). A BUSY session answers code:target_busy and nothing is queued",
      },
      { name: "session send", args: ["<id>", "<text…>", "--wake", "--steer", "--reply-on-done", "--done-when \"<判据≤200字>\""], returns: "deliver a message into another session (text after the id, or on stdin). A COLD target answers cold_target unless you pass --wake. A BUSY target answers target_busy unless you pass --steer: your message is then inserted INTO the turn it is already running (Hermes steer — nothing is cancelled and no new turn is started), and the answer carries steered:true; only when the running turn cannot be steered (attachments, a turn we did not submit, a non-Hermes agent) does the server fall back to cancel → wait → new turn. Steering is never implicit: it changes the work someone else's turn is doing. Older name --interrupt is accepted and means the same. --reply-on-done answers AT ONCE (reply_on_done:true) instead of waiting for the target's turn to finish. Since 0.39.0 the 【完成回推】 is posted when the WHOLE dispatch chain goes idle — not merely when one ACP turn ends: a delegation that spawns subagents is reported when they finish, not at the 29-second 'i dispatched them' turn. If the target never goes fully idle, a neutral notice arrives at 30 min (still working — not a failure) and a stop-waiting notice at 2 h; close/failure/steer still report at once. The notice now CARRIES the answer: the target's last agent text of that turn (default 5000 chars, HERMES_STUDIO_REPLY_BODY_MAX), marked when truncated — read it from the notice instead of re-reading the target. --done-when 「…」 states what you will judge the job by; it is injected into the prompt as 完成判据 and echoed back on the receipt. Track it with session replies list, abandon it with session replies cancel <id>. `delivered:true` means the target agent started a turn — it does not mean the words were read or agreed. If the target's previous turn was lost in a restart, the cockpit discards it automatically: with --reply-on-done you get an explicit not-delivered receipt for this dispatch, so you can retry knowingly; without it this is fire-and-forget and the receipt lives in the target's stream" },
      { name: "session replies list", args: ["[--all]", "[--table]"], returns: "0.39.0: list your outstanding --reply-on-done registrations — id, target, state (waiting-turn / waiting-idle / neutral-sent / timed-out / cancelled / settled / delivered), brief, registeredAt, armAt, deadline, elapsedMs. A non-operator agent sees registrations it created (role:origin) AND registrations hung on its own turns (role:target, so the target can settle them). State means where the WAIT is, not whether the work succeeded; read the target's messages for that. OPERATOR-only --all shows everyone's. --table prints a human table instead of JSON. Survives a server restart (registrations are persisted)." },
      { name: "session replies cancel", args: ["<replyId>"], returns: "0.39.0: abandon an outstanding --reply-on-done wait. An agent may cancel only its OWN registrations (someone else's answers 403 out_of_scope); the operator may cancel any. Idempotent: an unknown/settled id answers {already:true} and posts no duplicate notice. A real cancel posts a 【完成回推】(已取消) to the dispatching session and removes the pending receipt. Run `session replies list` first to get the id." },
      { name: "session replies settle", args: ["<replyId>"], returns: "#164 R5: silently settle a registration hung on YOUR OWN turn (caller === target; operator allowed). Ends the registration and posts NOTHING to the origin — no 「已取消」 receipt, no fallback wake. Use when the target already delivered the result itself. Origin/other sessions answer 403 out_of_scope; idempotent {already:true}. `session replies list` shows those rows with role:target." },
      { name: "session wake", args: ["<id>"], returns: "start a cold session's agent process — the same thing the operator's rail does when they open it; the session then accepts send. Gated by the same 驾驶舱互发消息 switch as send" },
      { name: "session discard-lost-turn", args: ["<id>"], returns: "OPERATOR form of the editor's Discard: acknowledge a turn the last restart lost (destructive, never replayed) through the agent's own non-interactive discard. A lost turn is normally settled automatically; this is the explicit/scriptable form for troubleshooting. Answers {discarded, detail}" },
      { name: "session create", args: ["<cwd>", "--backend <id>", "--title <text>"], returns: "create a session in <cwd> and answer with its row (id included), so the caller can send into it at once. --backend defaults to the first registered backend; ~ is expanded and a path that is not a directory answers bad_cwd. Gated by the same 驾驶舱互发消息 switch as send — a create costs one agent process, so do it for work you actually need" },
      { name: "session stop", args: ["<id>", "--close"], returns: "interrupt the turn the target is running (default: the session stays alive and keeps its transcript) — answers stopped:true, or stopped:false when nothing was running. --close stops the agent PROCESS instead (the slot becomes cold, the transcript stays); a cold target answers closed:false. Gated by the same 驾驶舱互发消息 switch as send" },
      { name: "session delete", args: ["<id>"], returns: "OPERATOR ONLY (reads <data>/auth.token; an agent identity is refused with agents_may_not_delete). Same call as DELETE /api/sessions/:id: a LIVE session answers {closed:true} — process stopped, transcript KEPT; a COLD one answers {purged:true} — the transcript is really gone. The asymmetry is deliberate: deleting history is not something an agent may do, and 'executed' is not the same as 'purged'" },
      { name: "session archive", args: ["<id>"], returns: "OPERATOR ONLY. Hides the session from the rail; archiving a LIVE session also stops its process" },
      { name: "session unarchive", args: ["<id>"], returns: "OPERATOR ONLY. Puts an archived session back in the rail" },

      // ---- backend 默认权限模式（0.36.0）—— operator-only；agent 一律拒 ----
      {
        name: "backend list",
        args: [],
        returns: "OPERATOR ONLY — an in-session agent is refused with code:agents_may_not_configure_backend before auth is even considered. GET /api/backends answers one row per backend with id / label / kind / defaultMode (null = the agent's own default) and availableModes [{id,name}]. The tiers come ONLY from that row's handshake cache: `row.handshake.modes.available` for the ids and `row.handshake.modes.names` for the human names — nothing is hard-coded by the CLI (no default/accept_edits/dont_ask). An empty availableModes means that backend has not handshaken yet.",
      },
      {
        name: "backend mode",
        args: ["<id>", "<档位|--clear>"],
        returns: "OPERATOR ONLY (agent refused with code:agents_may_not_configure_backend). Set ONE backend row's `defaultMode` — the permission mode a NEW session from that row starts in. `<档位>` MUST be in that row's handshake cache (`handshake.modes.available`), otherwise code:invalid_mode with the available tiers listed in the message; `--clear` writes null. SEMANTICS: this ONLY changes the default for FUTURE sessions — it does NOT override a mode a session has already chosen. The CLI GETs /api/backends/:id for before + tier validation, then writes via PATCH /api/backends/:id with a body of `{ defaultMode }` ONLY (POST /api/backends is create-only and answers 409 on an existing id), then GETs again for the after receipt. The server merges with coerceRow({...body,id}, existing), so cmd/args/env/home/profile/cwd/notes/builtin/health/handshake all survive; GET projects `home` to plan.home and that projection is never written back. A failed write is non-zero, never reported as success.",
      },

      // ---- Agent工作流（0.31.0）----
      { name: "workflow template list", args: ["--table"], returns: "list workflow templates (id/name/nodes count/human gates count/builtin). --table prints a human table INSTEAD of JSON" },
      { name: "workflow template show", args: ["<defId>"], returns: "one template's full definition: name/description/backend/nodes(id,kind,title,prompt,output,verify,maxTurns,backend,model)/edges/builtin" },
      { name: "workflow template params", args: ["<defId>"], returns: "everything needed to START this template: the eight launch fields (defId/input/cwd/backend/model/mode/config/attachment) with required/default, setup_kinds, attachment_kinds, available backends, node list, edges, gate_decision command shapes, and the status labels. Call this before `instance start` instead of reading source" },
      { name: "workflow template create", args: ["<name>", "--nodes <json|@file>", "--edges <json|@file>", "[--description <text>]", "[--backend <id>]", "[--id <id>]"], returns: "create a template with its nodes/edges JSON. A builtin id is auto-copied to a new custom_<uuid> def — builtins cannot be overwritten; the response echoes the id that was REALLY saved (use that one)" },
      { name: "workflow template delete", args: ["<defId>"], returns: "delete a NON-builtin template; builtin answers builtin_def" },
      { name: "workflow instance list", args: ["--status <s>", "--limit N", "--table"], returns: "list instances newest-first (id/title/defName/status/initialInput/cwd/backend/order/cursor/nodes[]/createdAt/updatedAt). --status filters by one status; status labels are in data.labels" },
      { name: "workflow instance start", args: ["<defId>", "--input <text|@file|stdin>", "[--cwd <path>]", "[--backend <id>]", "[--model <id>]", "[--mode <id>]", "[--config id=value]…", "[--attachment <json|@file>]…"], returns: "start a NEW instance and answer IMMEDIATELY with its row (id included) — the engine drives it asynchronously. All launch options are applied to the ONE shared agent session. Run `template params <defId>` first to see what this template accepts. --backend defaults to hermes only when it is registered (same guard as the web panel), otherwise the template backend; --backend overrides. --input with no value reads stdin; @file reads a file, an @ that is not a file is literal text" },
      { name: "workflow instance show", args: ["<instanceId>", "[--node <nodeId>]"], returns: "one instance: status/cursor/order + per-node status/output/input/gate/judge/sessionId/timestamps. With --node, prints just that node's full detail" },
      { name: "workflow instance watch", args: ["<instanceId>", "[--interval <ms>]", "[--timeout <ms>]"], returns: "poll `show` every 900ms (default) until the instance reaches a terminal status (completed/rejected/failed/cancelled) or awaiting_gate; prints each status transition and says which node needs a decision. On timeout: non-zero exit + the last snapshot" },
      { name: "workflow instance continue", args: ["<instanceId>"], returns: "manually resume a stopped/failed instance from the first not-done node — does NOT create a new instance. Refused with gate_bypass when an approval is outstanding, already_running while running, already_completed when done" },
      { name: "workflow instance cancel", args: ["<instanceId>"], returns: "stop an instance: pending/running/awaiting-gate nodes become skipped, status becomes cancelled, shared session closed. Idempotent on terminal instances" },
      { name: "workflow node show", args: ["<instanceId>", "<nodeId>"], returns: "one node: status/kind/title/input/output/sessionId/gate(outcome,mode,comment,decisionId)/judge(verdict,reason,evidence,attempt)/error/startedAt/finishedAt/chat[]" },
      { name: "workflow node chat", args: ["<instanceId>", "<nodeId>", "<text|stdin>"], returns: "continue the shared agent session at this node. Only appends to the node's chat[] — it never changes output (which stays the last agent text)" },
      { name: "workflow node transcript", args: ["<instanceId>", "[--tail N]"], returns: "raw StoredMessage[] replay of the instance's shared session (default 2000 tail, max 5000), with sessionId and hasOlder. For an existing instance whose session is not created yet, answers 200 with no_session:true and an empty replay — NOT instance_not_found" },
      { name: "workflow node approve", args: ["<instanceId>", "<nodeId>", "[--comment <text>]", "[--decision-id <id>]"], returns: "pass an awaiting_gate node: node becomes done, instance goes back to running and advances. decisionId is echoed in the response; pass it back via --decision-id on a retry to get an idempotent answer (a fresh id on an already-decided node answers not_awaiting_gate)" },
      { name: "workflow node reject", args: ["<instanceId>", "<nodeId>", "[--reason <text>]", "[--mode rerun|terminate]", "[--decision-id <id>]"], returns: "reject an awaiting_gate node. --mode rerun (default) feeds the reason back into this node and re-runs it; --mode terminate skips all pending nodes and rejects the whole instance (reason optional). decisionId is echoed in the response; pass it back via --decision-id on a retry to get an idempotent answer" },

      // ---- 语音识别热词（ASR hotwords，纠正识别错的词）（0.35.0）—— agent 可读写 ----
      { name: "voice-hotwords list", args: ["[--session <id>]", "[--effective]"], returns: "manage speech recognition (ASR) voice hotwords — correct words the recogniser gets wrong. Lists the FIXED ASR hotwords: `fixed` is the stored string array and is ALWAYS returned; it is the CAS token for add/remove/set. --effective adds the exact `words[]` [{word,weight,origin}] the next ASR request would carry, plus `dynamic[]`, `corrected[]`, `contextTurns` and `context` mined from the session transcript. `origin` is fixed / dynamic / corrected (corrected = a word the operator edited after dictation; weight 4, undoable in Settings). Read this before a write" },
      { name: "voice-hotwords add", args: ["<词|词=权重>…", "[--file <path>]", "[--dry-run]", "[--replace]"], returns: "manage speech recognition (ASR) voice hotwords — correct words the recogniser gets wrong by adding fixed words to the ASR vocabulary. Words come from positional args, --file (one per line), or stdin (when neither args nor --file are given); an `@path` is read as a file ONLY if that file really exists, otherwise it is a literal word. Weight 1..5 (6-49 collapse to 5) or 50 (super-hotword), default 4; at most 60 chars; deduped case-insensitively. Idempotent by default (a word already present → added:0); --replace allows changing an existing word's weight. Prints before -> after plus added/removed/duplicates. --dry-run prints the change WITHOUT writing. CAS: GET first then PUT with `expected`; a concurrent settings-page write answers code:conflict (no silent retry). OPEN TO AGENTS — no operator-only gate" },
      { name: "voice-hotwords remove", args: ["<词>…", "[--file <path>]", "[--dry-run]"], returns: "manage speech recognition (ASR) voice hotwords — correct words the recogniser gets wrong by removing fixed words BY NAME (weight ignored) and reporting `removed`. Same word sources, dedupe, CAS/conflict, --dry-run and before -> after contract as `voice-hotwords add`. OPEN TO AGENTS" },
      { name: "voice-hotwords set", args: ["<词|词=权重>…", "[--file <path>]", "[--dry-run]"], returns: "manage speech recognition (ASR) voice hotwords — correct words the recogniser gets wrong by REPLACING the whole fixed list with the given words. Same word sources, validation, CAS/conflict, --dry-run and before -> after contract as `voice-hotwords add`. OPEN TO AGENTS" },
    ],
    truncation: {
      messages: `complete text for every returned message — no per-message character cut; truncated:false is kept only for schema compatibility. meta.chars prices what you are about to paste`,
      tail: `at most ${messagesTailMax()} messages per call (operator override: HERMES_STUDIO_MESSAGES_TAIL_MAX); meta.capped says when a bigger --tail would return more`,
      plan_items: "not truncated — a plan is short by construction (it is a step list)",
    },
    auth: {
      how: "environment only: STUDIO_COCKPIT_ENDPOINT / STUDIO_COCKPIT_TOKEN / STUDIO_COCKPIT_SESSION are set by the cockpit for THIS session — the in-process backend puts them in your environment directly, a gateway-owned session gets them from the Studio plugin into its own tool children (#139); the legacy HERMES_STUDIO_COCKPIT_* names are still read. STUDIO_COCKPIT_BIN is the hermes-studio launcher itself, and when it is unset fall back to ~/.hermes-studio/bin/hermes-studio, so every call is \"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}\" session <verb>",
      operator: "outside a session the CLI also works for the operator: it reads <DATA_DIR>/auth.token (the machine token scripts already use) and talks to HERMES_STUDIO_ENDPOINT or 127.0.0.1:HERMES_STUDIO_PORT. In that mode there is no `self`, and a rename records no author (NULL title_by = the operator).",
      voice_hotwords: "OPEN TO AGENTS: `voice-hotwords list|add|remove|set` (speech-recognition hotwords that correct words the recogniser gets wrong) is writable with the agent cockpit token — it is not gated by the operator-only delete/archive door and there is no operator-only write gate for it.",
      backend: "OPERATOR ONLY: `backend list` / `backend mode` configure backend rows and are refused for any in-session agent with code:agents_may_not_configure_backend (raised before needAuth, so a model can branch on the same code with or without a token). Backend config is an operator action: run it from a terminal with HERMES_STUDIO_DATA pointing at the cockpit, so the CLI reads <DATA_DIR>/auth.token. These use the machine token against /api/backends — NOT the /api/cockpit/* whitelist, so a cockpit session token cannot authenticate them.",
      rule: "never print, echo, export or pass those variables anywhere — they identify your session",
    },
    session_list: {
      default: `live first, then most recently active, ${LIST_LIMIT_DEFAULT} rows (max ${LIST_LIMIT_MAX} — a bigger --limit is REFUSED with bad_request, not clamped); use --offset with meta.next to walk a larger scope. 已归档 excluded; your OWN row excluded unless you pass --include-self (it then appears marked self:true, and is never a send target)`,
      clocks: "lastAt = when someone last SAID something; createdAt = when the slot was made. --since filters ACTIVITY, --created-since filters CREATION, --sort only orders. Both stamps are on every row.",
      here: "--here is usually what you want: it narrows to YOUR workspace (the project you are working in), which is the same grouping the operator's rail uses",
      waiting: "--waiting is the operator's queue: sessions with an approval outstanding. Do NOT use --since 5m for this — a session waiting on a human has no new messages, so its lastAt goes stale.",
      filter_refusals: "an unparsable --since is an error (bad_request), never a silent 'everything'",
      paging: "pages are snapshots of a live cockpit: a session waking, being reaped, deleted or talking between calls can move rows and make an offset page repeat or skip one. Take `meta.next` promptly; re-run with --grep/--workspace to re-check a set you depend on.",
    },
    model_context: {
      bin: "hermes-studio session model|context-window <id> — read/write the model and context window of ONE session",
      why_cockpit_routes: "/api/cockpit/session-model and /api/cockpit/session-context wrap the SAME SessionManager methods the browser uses (setModel / setContextLimit). The web keeps its WS + browser REST paths; the CLI uses these cockpit REST routes. No second state machine.",
      fields: {
        model: "the effective current model id — the live session's models.currentModelId, or a cold slot's pendingModelId",
        context_budget: "the effective window in tokens: this session's declaration (context_limit) → the model's remembered window (model_context_limit) → the agent's usage_update.size (reported_window). null when none is known",
        budget_source: "which of those three won: session | model | agent | none",
      },
      budget_tiers: { "--256k": 262144, "--512k": 524288, "--1m": 1048576, "--auto": null },
      error_codes: {
        malformed: ["bad_request", "bad_budget"],
        conflict: ["target_busy (context-window only; a busy session's MODEL switch is queued, not refused)"],
        not_found: ["not_found", "out_of_scope"],
        other: "unknown_model — the agent does not offer that id; model_default_refused — the profile default write would be inconsistent (old value kept)",
      },
      discipline: [
        "read before you assert: `session model <id>` / `session context-window <id>` answer what the server holds NOW, not a cached guess",
        "an invalid budget is REFUSED with bad_budget listing the three tiers — never clamped to the nearest one",
        "a busy session still accepts a model switch: read model_switch.pending / pending_model and tell the operator it takes effect NEXT TURN — never report it as already switched",
        "--remember on `session model` is the web picker's plain-click write-back (scope global): it also persists the pick as the profile default. Without it only this session changes",
        "`model default` reads/sets the profile default with no session involved (same atomic write; a refusal keeps the old default)",
        "--auto on `session context-window` is the web's forgetModel: it clears BOTH the session override and that model's remembered window",
      ],
    },
    scope: {
      read: "every session the operator can see: live and cold, never 已归档",
      send: sendEnabled
        ? "ENABLED: you may deliver a message into another session in scope"
        : "DISABLED: the operator has not turned 驾驶舱互发消息 on; send answers code:sends_disabled",
      send_semantics: "delivered means the target agent RECEIVED the message and started a turn — never that it read it or agreed. Nothing is claimed about a reply.",
      // #41: waking is a step with a COST (a process, its memory, a spot in the warm set), so it is
      // never implicit. `send` to a cold target answers target_cold and names both ways forward; the
      // caller decides whether the conversation is worth a process.
      wake: sendEnabled
        ? "ENABLED (same switch as send): `session wake <id>` starts a cold row, or `session send <id> --wake` wakes then delivers (answer carries delivered_after_wake). Rows carry `wakeable` — a cold, non-archived session. Wake sparingly: each one costs a process."
        : "DISABLED: 驾驶舱互发消息 is off; wake answers code:sends_disabled (wake+send are one intent).",
      cold_targets: "`session send` to a cold session answers code:target_cold — that is NOT a refusal of the conversation, only of the implicit process. Check `wakeable` on the row.",
      voice_hotwords: "OPEN TO AGENTS — unlike delete/archive, all four `voice-hotwords` verbs (list/add/remove/set) are writable with the agent cockpit token. They only change speech-recognition hotwords (words the recogniser gets wrong); they never touch history or processes. Writes are CAS-checked against the settings page and answer code:conflict on a concurrent edit.",
    },
    workflow: {
      bin: "hermes-studio workflow <template|instance|node> <verb> — Agent工作流, one noun deeper than session",
      why_cockpit_routes: "/api/cockpit/workflow/* wraps the SAME WorkflowEngine the browser's WS commands use — the web panel keeps its WS path, the CLI uses REST, and both read the same shared view types. No second state machine.",
      auth: "same as other cockpit verbs: agent cockpit token or operator machine token, loopback-only",
      labels: {
        instance: INSTANCE_STATUS_LABEL,
        node: NODE_STATUS_LABEL,
        judge: JUDGE_VERDICT_LABEL,
      },
      lifecycle: {
        terminal: ["completed", "rejected", "failed", "cancelled"],
        awaiting_gate: "a human decision is outstanding — `node approve` / `node reject` resolve it; `instance continue` is REFUSED with gate_bypass so an approval can never be skipped",
        failed: "a stopped/interrupted instance (including one recovered after a server restart) — `instance continue` resumes from the first not-done node WITHOUT creating a new instance",
        cancel: "terminal; idempotent. reject+terminate also ends in a terminal state (rejected) and closes the shared session",
        start_returns_early: "`instance start` answers as soon as the row is created; the engine drives nodes asynchronously. Poll with `instance show` / `instance watch`",
      },
      error_codes: {
        not_found: ["instance_not_found", "node_not_found", "def_not_found"],
        conflict: ["not_awaiting_gate", "gate_bypass", "already_running", "already_completed", "builtin_def", "def_no_nodes"],
        malformed: ["bad_request", "bad_def"],
        chat_conflict: ["instance_ended", "instance_busy", "node_running", "no_session"],
        other: "workflow_error — the raw engine message is in `message`",
      },
      discipline: [
        "call `template params <defId>` before `instance start` — it is the machine-readable contract for that template",
        "a running instance is a SNAPSHOT: `show` is point-in-time, `watch` follows to a terminal state or an approval gate",
        "decisionId replay is idempotent ONLY when you pass the same --decision-id (echoed in the response); a CLI call without it generates a fresh id and a retry after a timeout will answer not_awaiting_gate",
        "node chat appends to chat[] only; output is the last agent text and is never overwritten by chat",
      ],
    },
    voice_hotwords: {
      bin: "hermes-studio voice-hotwords list|add|remove|set — manage speech recognition (ASR) voice hotwords: fixed words that correct words the recogniser gets wrong (`词` or `词=权重`, weight 1..5 (6-49 collapse to 5) or 50, default 4, <=60 chars, case-insensitive dedupe). --effective also shows dynamic and corrected origins",
      why_cockpit_routes: "/api/cockpit/voice-hotwords wraps the SAME settings.voice.hotwords the web settings page writes, so the ASR engine and both UIs read one list. Explicit learning writes a separate settings.voice.correctedHotwords pool (weight 4, undoable) and never touches the fixed list. The route sits behind the same loopback + token gate as the other cockpit data commands.",
      auth: "OPEN TO AGENTS: these only bias ASR recognition — they are not history or process control, so the operator-only delete/archive gate does NOT apply. An agent cockpit token and the operator machine token both work.",
      write_shape: {
        route: "PUT /api/cockpit/voice-hotwords",
        body: "{ words: string[], expected: string[], dry_run?: boolean }",
        expected: "the `fixed` array from GET — REQUIRED; the server answers code:conflict (409) if it no longer matches (no silent retry)",
        normalization: "server-side normalizeFixedHotwords is the single source: trim, weight 1..5 (6-49 collapse to 5) or >=50 -> 50, default 4, <=60 chars, lowercase dedupe; ANY invalid entry rejects the WHOLE batch with code:invalid_hotword + field",
        receipt: "before -> after plus added / removed / duplicates; --dry-run prints the change without writing",
      },
      error_codes: {
        malformed: ["bad_request", "invalid_hotword"],
        conflict: ["conflict"],
      },
    },
    backend: {
      bin: "hermes-studio backend list | backend mode <id> <档位|--clear> — OPERATOR ONLY: configure a backend row's NEW-session default permission mode",
      auth: "Operator-only. Any in-session agent (AGENT or inAgentTurn) is refused before auth with code:agents_may_not_configure_backend — 后端配置是操作员的动作，不开放给会话内 agent；请用 operator 模式在终端执行. An operator at a shell authenticates with <DATA_DIR>/auth.token (Authorization: Bearer …). /api/backends is NOT in the /api/cockpit/* whitelist — a cockpit session token cannot be used here.",
      tiers: "The ONLY valid mode ids are the ones in each row's own handshake cache: `handshake.modes.available` for ids and `handshake.modes.names` for human names. Nothing is hard-coded (no default/accept_edits/dont_ask). A row with no handshake has no tiers, so any explicit 档位 answers code:invalid_mode — use --clear to write null.",
      write_shape: {
        read: "GET /api/backends (list) and GET /api/backends/:id (one row: before + tier validation). NOTE: these routes project `home` to plan.home — never write that projection back.",
        route: "PATCH /api/backends/:id",
        body: "{ defaultMode: <modeId | null> } — ONLY this field. The server merges with coerceRow({...body,id}, existing), so cmd/args/env/home/profile/cwd/notes/builtin/health/handshake all survive.",
        why_not_post: "POST /api/backends is create-only and returns 409 for an existing id — it cannot edit a row; GET + whole-row POST would also write plan.home as `home`.",
        receipt: "before -> after, read back from a second GET /api/backends/:id; a mismatch or failed write is non-zero (code:verify_failed) and never claimed as success. --clear writes null; invalid tier is code:invalid_mode.",
      },
      semantics: "defaultMode only seeds NEW sessions from this row. It never overrides a session that already chose its mode — the row doc and rowWarnings both say so.",
    },
    discipline: [
      "read before you assert: call `context` instead of trusting your memory of another session",
      "queued/busy is not read: a target that is mid-turn answers code:target_busy and saw nothing",
      "rate_limited means STOP and tell the operator — two agents can otherwise spin forever",
      "a rename is a claim about what a session IS, and it is attributed: the row records titleBy, so the operator can see an agent named their conversation",
    ],
  };
}

/** `session model` / `session context-window` (issue #125) — one pure projection of the two numbers an
 *  operator reads off the web panel. Exactly the precedence the UsageRow renders: session
 *  declaration → the window remembered for this model → the agent's own usage_update.size. Kept here
 *  so the REST route, the CLI and capabilities all read ONE answer instead of three drifting copies. */
export function modelContextOf(info: SessionInfo): {
  model: string | null;
  pending_model: string | null;
  context_budget: number | null;
  budget_source: "session" | "model" | "agent" | "none";
  context_limit: number | null;
  model_context_limit: number | null;
  reported_window: number | null;
  available_models: string[];
} {
  const declared = info.contextLimit && info.contextLimit > 0 ? info.contextLimit : null;
  const remembered = info.modelContextLimit && info.modelContextLimit > 0 ? info.modelContextLimit : null;
  const reported = info.usage?.size && info.usage.size > 0 ? info.usage.size : null;
  const pending = info.pendingModelId ?? null;
  return {
    // A cold slot has no agent to ask. Its handshake snapshot (`models.currentModelId`) is a fact
    // about the LAST run, not about the model an operator just picked: setModel on a cold row only
    // writes `pendingModelId`, so prefer that pending pick here (same source the resume replay uses).
    // Live slots keep the snapshot-first order — a pending pick there is still in flight.
    model: info.cold ? (pending ?? info.models?.currentModelId ?? null) : (info.models?.currentModelId ?? pending ?? null),
    pending_model: pending,
    context_budget: declared ?? remembered ?? reported,
    budget_source: declared ? "session" : remembered ? "model" : reported ? "agent" : "none",
    context_limit: declared,
    model_context_limit: remembered,
    reported_window: reported,
    available_models: (info.models?.availableModels ?? []).map((m) => m.modelId).filter(Boolean),
  };
}

/** One row of the scope list. `self` is reported separately so a caller cannot mistake its own row
 *  for one it may talk to. */
export function sessionRow(
  info: SessionInfo,
  opts: { plan?: PlanSnapshot | null; permissions?: number; focused?: boolean; self?: boolean } = {},
): CockpitSessionRow {
  const items = opts.plan?.items ?? [];
  return {
    id: info.id,
    name: info.title,
    backend: info.backend,
    status: info.status,
    cwd: info.cwd,
    workspace: info.workspace || info.cwd,
    createdAt: info.createdAt,...(info.titleBy ? { titleBy: info.titleBy } : {}),
    cold: Boolean(info.cold),
    wakeable: Boolean(info.cold) && !info.archivedAt,
    archived: Boolean(info.archivedAt),
    lastAt: info.lastAt ?? info.createdAt,
    stage: info.stage ?? "unclassified",
    stageSource: info.stageSource ?? null,
    stageAt: info.stageAt ?? null,
    plan: {
      done: items.filter((i) => i.status === "completed").length,
      total: items.length,
      title: opts.plan?.title?.trim() || null,
    },
    permissions: opts.permissions ?? 0,
    ...(opts.focused ? { focused: true } : {}),
    ...(opts.self ? { self: true } : {}),
  };
}

/** How many rows `session list` returns unless told otherwise, and the hard ceiling. The point of a
 *  DEFAULT here is the same as the tail's: an agent that lists the whole cockpit burns the operator's
 *  context on a workplace it is not working in. */
export const LIST_LIMIT_DEFAULT = 20;
/** #121: a caller may ask for a deeper page; asking for MORE than this is refused by the route
 *  instead of being silently clamped. Beyond this, `--offset` is the documented way through. */
export const LIST_LIMIT_MAX = 1000;

/** What `session list` may be asked to do. Every field is optional; the empty query is the default
 *  view (live first, then most recently active, 20 rows, archived excluded, self included but marked).
 *
 *  ORDER OF THE THREE CLOCKS, because they are easy to confuse and this is the only place that
 *  decides: `lastAt` = when someone last SAID something (activity), `createdAt` = when the slot was
 *  made. `--since` filters on activity, `--created-since` on creation; `--sort` only orders. */
export interface ListQuery {
  /** exact workspace path (already resolved by the caller — see `here` in the route) */
  workspace?: string;
  /** a status word, or the pseudo-status `cold` */
  status?: string;
  /** only sessions with an approval waiting — the operator's real to-do queue */
  waiting?: boolean;
  /** `30m` / `2h` / `1d` / `2w` / `2026-10-17` / `2026-10-17T14:30` — measured against ACTIVITY */
  since?: string;
  /** same grammar, measured against CREATION */
  createdSince?: string;
  /** case-insensitive substring of the TITLE (never the transcript — see the skill) */
  grep?: string;
  sort?: "last" | "created" | "name";
  limit?: number;
  /** #121: rows to SKIP after filtering and sorting. The way to walk a scope larger than one
   *  page — `meta.next` is this value plus the rows actually returned. */
  offset?: number;
  /** include 已归档 rows. They are out of scope by default, and that is a product rule, not a default */
  all?: boolean;
  /** include the caller's own row (marked `self`) — off shows only sessions it could talk to */
  includeSelf?: boolean;
  /** bucket the page instead of returning it flat. `workspace` is the only dimension today because it
   *  is the one the operator's rail groups by — anything else would be an invented taxonomy. */
  by?: "workspace";
  /** How many cold rows the caller's own page left out (issue #34). Kept as an INPUT so the pure
   *  contract stays testable; the #121 route does NOT set it — `listSessions` now computes the real
   *  number from the filtered pool (see `cold_omitted` below). */
  coldOmitted?: number;
  /** fixed clock for tests; never set by a caller over the wire */
  now?: number;
}

export interface ListResult {
  rows: CockpitSessionRow[];
  /** present only when `by` was asked for: the SAME rows, bucketed, in the same order. A caller that
   *  does not want buckets keeps reading `rows`; nothing is duplicated in the JSON. */
  groups?: { key: string; label: string; sessions: CockpitSessionRow[] }[];
  meta: {
    total: number;
    returned: number;
    /** TRUE means THERE ARE MORE ROWS, reachable by passing `meta.next` as --offset. Since #121
     *  every omitted row is reachable, so "capped" no longer means "hidden forever" (v2). */
    capped: boolean;
    /** Cold rows AFTER this page — i.e. reachable via `next`, 0 on the last page (v2). A reader
     *  on v1 interpreted a non-zero value as "permanently hidden"; schema_version now tells it
     *  which contract it is reading. */
    cold_omitted: number;
    /** #121: pass this back as `--offset` to walk the rest of the scope; null = last page. */
    next: number | null;
    /** the filters that were actually applied, echoed back so a caller cannot misread an empty list
     *  as "there is nothing" when what happened is "your filter matched nothing" */
    applied: Record<string, string | number | boolean>;
  };
}

const SINCE_UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** Parse a `--since` value.
 *
 *  Relative windows out of `s/m/h/d/w`, or an ISO date (`2026-10-17` = local midnight that day) or an
 *  ISO date-time without a zone (`2026-10-17T14:30`, LOCAL — the operator's clock is the one they
 *  mean; a Z or offset, if sent, is honoured by `Date.parse`).
 *
 *  Deliberately NOT accepted: `yesterday`, `last week`, `1M` (month vs minute is a trap), and empty
 *  strings. A wrong window silently returning everything would be worse than a refusal. */
export function parseSince(raw: string, now = Date.now()): { ok: true; at: number } | { ok: false; why: string } {
  const v = raw.trim();
  const rel = /^(\d+)([smhdw])$/.exec(v);
  if (rel) {
    const at = now - Number(rel[1]) * SINCE_UNITS[rel[2]];
    return { ok: true, at };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const at = new Date(`${v}T00:00:00`).getTime();
    return Number.isFinite(at) ? { ok: true, at } : { ok: false, why: `not a date: ${raw}` };
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?/.test(v)) {
    const at = new Date(v.replace(" ", "T")).getTime();
    return Number.isFinite(at) ? { ok: true, at } : { ok: false, why: `not a date-time: ${raw}` };
  }
  return { ok: false, why: `--since wants 30m/2h/1d/2w or 2026-10-17[T14:30], got "${raw}"` };
}

/** Filter + order + cap the scope list. Pure, so the CLI contract can be tested without a server.
 *
 *  Reads nothing it was not given: the caller decides WHICH rows exist (the cockpit's own scope rule
 *  lives in `cockpitRows`), this decides which of those answer the question that was asked. */
export function listSessions(rows: CockpitSessionRow[], q: ListQuery = {}): ListResult {
  const now = q.now ?? Date.now();
  const applied: Record<string, string | number | boolean> = {};
  let out = rows;

  if (q.since) {
    const p = parseSince(q.since, now);
    if (p.ok) {
      applied.since = new Date(p.at).toISOString();
      out = out.filter((r) => r.lastAt >= p.at);
    }
    // a bad value is reported by the ROUTE as bad_request; the pure function must not pretend it filtered
  }
  if (q.createdSince) {
    const p = parseSince(q.createdSince, now);
    if (p.ok) {
      applied.created_since = new Date(p.at).toISOString();
      out = out.filter((r) => r.createdAt >= p.at);
    }
  }
  if (q.workspace) {
    const want = normPath(q.workspace);
    applied.workspace = q.workspace;
    out = out.filter((r) => normPath(r.workspace) === want);
  }
  if (q.status) {
    applied.status = q.status;
    out = q.status === "cold" ? out.filter((r) => r.cold) : out.filter((r) => r.status === q.status);
  }
  if (q.waiting) {
    applied.waiting = true;
    out = out.filter((r) => r.permissions > 0);
  }
  if (q.grep) {
    const needle = q.grep.toLowerCase();
    applied.grep = q.grep;
    out = out.filter((r) => r.name.toLowerCase().includes(needle));
  }
  if (!q.all) {
    applied.archived = false;
    out = out.filter((r) => !r.archived);
  }
  if (!q.includeSelf) {
    applied.self = false;
    out = out.filter((r) => !r.self);
  }

  const sort = q.sort ?? "last";
  applied.sort = sort;
  const byName = new Intl.Collator("zh").compare;
  out = [...out].sort((a, b) => {
    // live before cold, always: a session with no process cannot be talked to, and burying it is how
    // an agent ends up "sending" to something the cockpit would only answer target_cold about
    if (a.cold !== b.cold) return a.cold ? 1 : -1;
    if (sort === "name") return byName(a.name, b.name);
    if (sort === "created") return b.createdAt - a.createdAt;
    return b.lastAt - a.lastAt || b.createdAt - a.createdAt;
  });

  // #121: the limit is no longer silently clamped. The ROUTE refuses anything above the max;
  // this pure function still clamps defensively so a direct caller cannot make a giant slice.
  const limit = Math.max(1, Math.min(LIST_LIMIT_MAX, Math.round(q.limit ?? LIST_LIMIT_DEFAULT)));
  applied.limit = limit;
  const offset = Number.isFinite(q.offset) ? Math.max(0, Math.floor(q.offset!)) : 0;
  applied.offset = offset;
  const total = out.length;
  const page = out.slice(offset, offset + limit);
  const next = offset + page.length < total ? offset + page.length : null;
  // v2 (#121): count ONLY the cold rows AFTER this page, so a reader can say "N more cold rows are
  // waiting behind `next`" and the last page reports 0. Counting the whole pool minus this page
  // made the LAST page look like the biggest omission (review F1) — the exact opposite of useful.
  const coldRemaining = out.slice(offset + limit).filter((r) => r.cold).length;
  // Legacy QA-only injection: an override, never added to the live count, so reintroducing the old
  // `cockpitCold().omitted` path can no longer double-count. The route never sets this.
  const injected = q.coldOmitted === undefined ? null : Math.max(0, Math.floor(q.coldOmitted));
  const coldOmitted = injected ?? coldRemaining;
  // `capped` now mirrors `next` exactly. The injected legacy value keeps the old #34 QA assertion
  // meaningful for pure callers; production has no injection and therefore no contradiction.
  const capped = next !== null || (injected !== null && injected > 0);

  let groups: ListResult["groups"];
  if (q.by === "workspace") {
    applied.by = "workspace";
    // Buckets keep the order the rows already have, so the first group is the one that was active
    // most recently — the rail's own reading. Empty/unset workspace is its own bucket rather than
    // being folded into a neighbour: "somewhere I cannot name" is information.
    const byKey = new Map<string, CockpitSessionRow[]>();
    for (const row of page) {
      const key = normPath(row.workspace || "");
      const bucket = byKey.get(key);
      if (bucket) bucket.push(row);
      else byKey.set(key, [row]);
    }
    groups = [...byKey.entries()].map(([key, sessions]) => ({
      key: key || "(no workspace)",
      label: key ? (key.split("/").pop() || key) : "(no workspace)",
      sessions,
    }));
  }

  return {
    rows: page,
    ...(groups ? { groups } : {}),
    meta: {
      total,
      returned: page.length,
      capped,
      cold_omitted: coldOmitted,
      next,
      applied,
    },
  };
}

function normPath(p: string): string {
  return p.replace(/\/+$/, "") || "/";
}

/** A transcript row in the CLI's vocabulary: the payload is normalized to TEXT, because an agent's
 *  reader is a prompt, not a renderer. Unknown payload shapes are stringified rather than dropped —
 *  "something happened here that I cannot read" is better than a silent gap.
 *
 *  v0.34.1: single messages are COMPLETE. `truncated:false` stays for schema compatibility only. */
export function messageRow(m: StoredMessage): CockpitMessageRow {
  return {
    seq: m.seq,
    kind: m.kind,
    at: m.createdAt,
    text: textOf(m),
    truncated: false,
  };
}

function textOf(m: StoredMessage): string {
  const p = (m.payload ?? null) as
    | { content?: { text?: unknown }; text?: unknown; entries?: { content?: unknown }[]; _meta?: unknown }
    | null;
  if (!p || typeof p !== "object") return "";
  const direct = p.content?.text;
  if (typeof direct === "string") return direct;
  if (typeof p.text === "string") return p.text;
  // plan frames and tool rows: the text a reader wants is the steps / the title
  if (Array.isArray(p.entries)) return p.entries.map((e) => `- ${String(e.content ?? "")}`).join("\n");
  // Unknown shapes are stringified in full. The text is what the caller came to read.
  return JSON.stringify(p);
}

/** The tail of a transcript. `tail` is clamped rather than refused: a caller asking for 500 gets the
 *  documented maximum, and `meta.capped` says so — a silent short answer reads as "there was
 *  less". Filtering still happens BEFORE the slice — `--user --tail 3` must answer three user rows
 *  even when the end of the transcript is all tool output.
 *
 *  v0.34.1: the tail cap is the ONLY budget. Every returned message carries its complete text.
 *
 *  v0.37.1 (issue #128): `rows` is now the NEWEST bounded window (or the newest rows of the asked
 *  kind), not the oldest 2000 rows. `available` is the true session row count when supplied; `window`
 *  reports how many rows were actually read, so a byte-budget-short page is not misread as a short
 *  session. */
export function tailMessages(
  rows: readonly StoredMessage[],
  tail: number,
  role?: MessageRole,
  available = rows.length,
): { rows: CockpitMessageRow[]; meta: Record<string, unknown> } {
  const want = Number.isFinite(tail) ? Math.max(1, Math.floor(tail)) : MESSAGES_TAIL_DEFAULT;
  const max = messagesTailMax();
  const capped = Math.min(max, want);
  const pool = role ? rows.filter((m) => m.kind === role) : rows;
  const slice = pool.slice(-capped);
  const out = slice.map((m) => messageRow(m));
  return {
    rows: out,
    meta: {
      asked: want,
      returned: out.length,
      // v0.37.1: the WHOLE session row count, not the size of the window we happened to read.
      // `window` below says how many rows came back from the bounded tail/kind query.
      available,
      window: rows.length,
      // `filtered` is the pool the tail was taken from. 「只剩 2 条」 must be readable as 「这个池子里
      // 只有 2 条」, never as 「整段只有 2 条」 — the same discipline as `capped`.
      filtered: pool.length,
      role: role ?? null,
      capped: want > capped,
      // The bill, in characters of returned TEXT: a caller can see what it is about to put in a
      // prompt before pasting it. Complete messages make this number the real cost.
      chars: out.reduce((sum, row) => sum + row.text.length, 0),
    },
  };
}

/** The `send` gate, in ONE expression so the route and the CLI cannot disagree about it.
 *
 *  `read` is on by default (the operator can see everything; an agent reading it cannot damage
 *  anything, and it is what a 工作播报 observer lives on). `send` is OFF until the operator turns it
 *  on: an agent that can write into another agent's turn without being asked is a loop generator,
 *  and the operator is the one who pays for the tokens. */
export function sendAllowed(setting: unknown): boolean {
  return setting === true;
}

/** Refusal codes the CLI turns into stderr lines. Stable strings, because a model reads them. */
export const COCKPIT_ERRORS = {
  badToken: "bad_token",
  noSuchSession: "no_such_session",
  /** 这个 id 库里根本没有（多半是打错字）—— 与下面那条"有、但在作用域外"分开，
   *  否则调用方按稳定码分支时分不清「我打错了」和「我被拒了」（#73）。 */
  notFound: "not_found",
  outOfScope: "out_of_scope",
  sendsDisabled: "sends_disabled",
  targetBusy: "target_busy",
  targetCold: "target_cold",
  wakeFailed: "wake_failed",
  rateLimited: "rate_limited",
  badRequest: "bad_request",
  /** #125: a context budget outside the three fixed tiers (no clamp). */
  badBudget: "bad_budget",
  /** 0.35.0: a `voice-hotwords` batch failed validation; `field` names the offending entry. */
  invalidHotword: "invalid_hotword",
  /** 0.35.0: a `voice-hotwords` write lost its compare-and-swap race with the settings page. */
  conflict: "conflict",
} as const;

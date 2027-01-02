// Hermes Studio shared types. Design lineage: ACP protocol (agentclientprotocol.com)
// and behavioral rules studied from AionUi/hermes-studio (see docs/refs/),
// but types are our own minimal surface for the WS envelope between
// server <-> browser.
//
// WHY THERE IS NO `@hermes-studio/shared` SPECIFIER ANYWHERE ANYMORE
//   The cockpit ships as ONE npm package (`hermes-studio`), not as three workspace
//   packages: a global install must not need a registry scope, and the server runs
//   this file in place. So every consumer imports it by relative path
//   (`../../shared/src/index.js` from packages/server/src, `../../shared/src/index`
//   from packages/web/src — bundler resolution wants no extension). Consequence: the
//   `rootDir` option had to go from both package tsconfigs (it cannot contain a file
//   outside src). This file stays the single source of truth for the wire contract;
//   `packages/shared/package.json` survives only so the workspace layout and
//   `tsconfig.base.json`'s include keep working in-repo.
// Workflow 2.0 wire types live in workflow.ts, re-exported here as the single contract.
import type {
  GateRejectMode, WorkflowChatMessage, WorkflowDefView, WorkflowEdgeDef,
  WorkflowInstanceView, WorkflowNodeDef, WorkflowNodeRunView, InstanceStatus, NodeRunStatus,
  NodeVerify, JudgeContract, JudgeVerdict, NodeJudgeView, TurnOutcome,
} from "./workflow.js";
export type {
  GateRejectMode, WorkflowChatMessage, WorkflowDefView, WorkflowEdgeDef,
  WorkflowInstanceView, WorkflowNodeDef, WorkflowNodeRunView, InstanceStatus, NodeRunStatus,
  NodeVerify, JudgeContract, JudgeVerdict, NodeJudgeView, TurnOutcome,
};
import {
  NODE_STATUS_LABEL, INSTANCE_STATUS_LABEL, JUDGE_VERDICT_LABEL,
} from "./workflow.js";
export { NODE_STATUS_LABEL, INSTANCE_STATUS_LABEL, JUDGE_VERDICT_LABEL };
/** Backend ids are registry rows now (M6): the three builtin ones plus anything the operator
 *  adds in the cockpit ("hermes-fork", "hermes-live", …). The literal union keeps autocomplete
 *  for the builtins while letting a row id through. */
/** 通话表情标签的**规范词表** —— 服务端把它写进提示词，页面按它决定画哪张脸。
 *
 *  One list, two consumers: the server composes the instruction, the browser parses what comes
 *  back. Keeping them apart is how you get a prompt that offers `[emo:excited]` while the face
 *  silently ignores it, so the vocabulary lives here and the web side carries a superset of
 *  synonyms on top (see `EMO_MOODS` in tusMood.ts, guarded by the `tus-mood` test). */
export const EMO_TAG_VALUES = [
  // Grok Bot 的九个官方表情名（2026-10-24 起提示词照官方词表）
  "neutral", "happy", "surprised", "inspecting", "sad", "sleepy", "squinted", "calm", "confused",
  // 我们自己的四张：想、好奇、顶住、害羞（官方没有，或语义不同）
  "curious", "thinking", "angry", "shy",
  // aora-bot 的其余 27 态：写入提示词，LLM 才能在句首真的点出来
  "bored", "waking", "powering-down", "reading", "writing", "progress", "radar", "orbit",
  "uploading", "sending", "receiving", "messaging", "spawning", "composing", "dragging",
  "excited", "laughing", "playful", "proud", "celebrate", "bouncing", "suspicious",
  "scared", "humming", "alerting", "notifying", "refusing",
] as const;

/** The sentence the call prompt carries. Kept next to the vocabulary so they cannot drift. */
export function emoTagHint(): string {
  return (
    "（通话界面上的表情由你驱动，这是硬性要求，不是可选项：**每一句**的句首都必须写一个隐藏标记，" +
    `例如 [emo:happy] 后面接这一句正文；可用值：${EMO_TAG_VALUES.join("/")}。` +
    "并且要主动、频繁地换表情——按这一句的语气和内容选，同一个值不要连着用超过两句，" +
    "也不要把 neutral 当默认值一直挂着。标记不会被念出来、也不会显示给用户，不要解释它；" +
    "一句话里放多个标记时只有第一个生效；必须写在句首，不要写进句子中间，" +
    "也不要用代码块或反引号包起来。漏写会沿用上一句的表情，脸就会僵住。）"
  );
}

/** `[emo:x]` / `[emotion: x]` —— 控制信号，不是内容。正则也住 shared：提示词在这里写、剥离点在这里定义，
 *  服务端的历史摘要、页面的渲染与朗读都用同一份，词表和剥离才不会互相漂移（剥离点漏一处，标记就被逐字
 *  念出来）。
 *
 *  VALUE 部分故意放宽（任意非括号非换行、最多 32 字）：合法性由词表判定，不由正则判定。窄字符类会让
 *  `[emo:very.happy]` / `[emo:开心😊]` / `[emo:two words]` 漏网被念出来，还会把 `[emo:surprised!]`
 *  从 `!` 处劈开留下一个孤零零的 `]`。 */
export const EMO_TAG = /\[\s*(?:emo|emotion)\s*[:：]\s*([^\]\[\n]{0,32}?)\s*\]/gi;

/** 流式帧末尾的半截标记：`[emo:hap` / `[emo:开心`。VALUE 字符允许中文（流中途截断的中文值要整段去掉，
 *  不能被念出来），但不含标点 —— 于是 `[emo:ha气真好呀，阳光灿烂。` 不会一路匹配到句末把正文吃掉。 */
export const EMO_HALF_TAG = /\s*\[\s*(?:emo|emotion)\s*[:：]\s*[a-zA-Z\u4e00-\u9fa5_-]{0,16}$/i;

/** Non-global twin —— `.test()` on a `/g` regex is stateful and would skip matches. */
const EMO_TAG_TEST = new RegExp(EMO_TAG.source, "i");

/** 剥掉标记。调用点必须在**念出来之前**和**渲染/落库之前**；没有标记时字节恒等返回（不改空白、
 *  不破坏代码块缩进与对齐的表格行）。 */
export function stripEmoTags(text: string): string {
  const src = String(text ?? "");
  if (!EMO_TAG_TEST.test(src) && !EMO_HALF_TAG.test(src)) return src;
  return src.replace(EMO_TAG, "").replace(EMO_HALF_TAG, "").trim();
}

export type BackendId = "hermes" | "qoder" | "mock" | (string & {});

export type SessionStatus =
  | "starting" // subprocess spawned, initialize/newSession in flight
  | "ready" // accepts prompts
  | "running" // a prompt turn is in flight
  | "reaped" // no process: it was idle past the operator's threshold (settings.agent.idleKillMin)
  | "error" // subprocess died or handshake failed
  | "closed";

/** A model the agent offers (ACP session model state). Hermes reports these on the
 *  wire as ``models: {currentModelId, availableModels}`` — the type is not in the SDK's
 *  published surface, so we model the field ourselves. */
export interface SessionModelState {
  currentModelId: string | null;
  /** `name` is optional because an id can arrive with NO name at all: the set_model reply may
   *  return ids the live list did not carry, and inventing a name there (`name: id`) would overwrite
   *  a real display name in the cached handshake (#74 review). Rendering falls back to the id. */
  availableModels: { modelId: string; name?: string | null; description?: string | null }[];
}

/** The session's own LABEL on the rail (側邊欄的第二種分組). Deliberately NOT derived from
 *  `status`: a session's process state answers 「它现在在不在跑」, while this answers 「這件事
 *  到哪一步了」, and the operator is the only one allowed to move it (plus the cockpit CLI, which
 *  is the same statement made by hand from a shell — never an inference from a run event).
 *
 *  Four values, fixed on purpose. A fifth ("待确认") was considered and dropped: the
 *  signals it would carry (an approval waiting, a run that ended with steps open) are already drawn
 *  ON the row (`⚿ N`, the plan ring), so a fourth group would only add upkeep. */
export type SessionStage = "unclassified" | "todo" | "doing" | "done";

/** The rail's labels, in order. `shared` because the CLI prints them too — a second copy on the
 *  server side would be a second vocabulary for the same three strings.
 *  The first group is 未分类, not 待做: a freshly made session has not been sorted yet, and calling
 *  that a decision ("to do") would claim more than the operator said. */
export const SESSION_STAGES: { id: SessionStage; label: string }[] = [
  { id: "unclassified", label: "未分类" },
  { id: "todo", label: "待办" },
  { id: "doing", label: "进行中" },
  { id: "done", label: "已完成" },
];

export const STAGE_LABEL: Record<SessionStage, string> = {
  unclassified: "未分类",
  todo: "待办",
  doing: "进行中",
  done: "已完成",
};

export function isSessionStage(v: unknown): v is SessionStage {
  // `todo` came back as a real group: 未分类 = not sorted yet, 待办 = sorted but not started.
  return v === "unclassified" || v === "todo" || v === "doing" || v === "done";
}

/** Which scope a model switch was requested with (#176): only this session, or also the profile
 *  default persisted to the agent's config. */
export type ModelSwitchScope = "session" | "global";

/** Receipt for one model switch. Returned alongside SessionInfo; live-only, never persisted. */
export interface ModelSwitchResult {
  scope: ModelSwitchScope;
  modelId: string;
  /** true = the session is now on this model; false when the switch is pending or failed. */
  applied: boolean;
  /** true = the switch is queued for the next turn (running session) or for resume (cold/starting). */
  pending: boolean;
  /** null for session-only; true/false for a global request (false = the config write failed). */
  globalSaved: boolean | null;
  globalError?: string | null;
}

export interface SessionInfo {
  id: string; // our own id (browser-facing)
  backend: BackendId;
  acpSessionId: string | null; // agent-side id, null until newSession resolved
  cwd: string;
  /** The directory this slot's file/terminal panels work in. Separate from `cwd`
   *  because a live ACP child cannot be re-cd'd: re-pointing a running slot moves
   *  the panels (and the next resume), not the running process. null = same as cwd. */
  workspace?: string | null;
  status: SessionStatus;
  /** #115: a turn on this session is running in the agent but was admitted by the gateway owner
   *  (background wake / cron / another surface) without going through our prompt(), so `busy` is
   *  false. Live-only projection of the agent-side turn lease; the page's busyNow() folds it in so
   *  the composer shows STOP. Never persisted — it is not part of the stored session snapshot. */
  foreignBusy?: boolean;
  pid: number | null;
  title: string;
  /** `"main"` = this is THE 主 agent (issue #84). One per cockpit, created by `ensureMainBot()`, living
   *  in `<data>/main-bot`. It is an ordinary session in every other respect (listable, archivable=no,
   *  same transcript/messages API) — the rail just draws it on its own top row and the cockpit's
   *  write gate lets it delegate while 驾驶舱互发消息 is off. null = an ordinary session. */
  role?: "main" | null;
  /** Live-only, never stored: the sessions this one has handed work to and is still waiting on
   *  (`--reply-on-done`). Derived from the reply registrations the server already keeps — a target
   *  disappears the moment its turn settles, so a dot can never outlive the work it describes. */
  dispatched?: string[];
  /** WHO named this session's CURRENT title: null = the operator (or nobody in particular), a
   *  session id = that session's agent renamed it through the cockpit CLI. The rail shows a note
   *  when a name came from another agent — a rename is a claim about what a conversation IS, and
   *  nothing else in this product says who made one. */
  titleBy?: string | null;
  /** The GENERATED name (what the agent announced via ACP `session_info_update`, or our
   *  own derivation from the first prompt). `title` is what the rail shows — normally the
   *  same string, but the operator's rename lives only in `title`, so a hand-written name
   *  is never overwritten by a later automatic one and can always be cleared back. */
  autoTitle?: string | null;
  /** The session this one was FORKED from (null = not a branch). A branch opens with a COPY of the
   *  parent's transcript, and is allowed to stand up a fresh agent session if the agent no longer has
   *  the forked id — its history lives in our store, not in the agent's memory (#104). */
  forkedFrom?: string | null;
  createdAt: number;
  modes: SessionModeState | null;
  configOptions: ConfigOptionView[];
  /** models the agent advertised for this session (null = it offers none) */
  models?: SessionModelState | null;
  /** Operator override for the context window shown in the gauge. ACP has no method to
   *  change a model's window (it is a property of the provider), so the number is either
   *  what the agent reports via usage_update or this — the operator's declared window.
   *  null = use whatever the agent reports. */
  contextLimit?: number | null;
  /** 冷会话上「下一个模型」（#62-2）：没有 agent 进程可以发 session/set_model，于是把意图存下来，
   *  resume 成功后重放一次并清空。null = 没有待生效的选择。 */
  pendingModelId?: string | null;
  /** #176: the receipt of the last model switch on this response/row (live-only, not stored). */
  modelSwitch?: ModelSwitchResult | null;
  /** The window the operator declared for the CURRENT model (remembered per model, the way
   *  hermes-studio stores a context length per provider+model). Precedence for the gauge:
   *  contextLimit (this session) → this → the agent's own usage_update.size. */
  modelContextLimit?: number | null;
  commands: AvailableCommandView[]; // slash commands advertised by the agent
  /** context-window gauge, from ACP usage_update (AionUi F-DISPLAY-07 lineage) */
  usage?: UsageView | null;
  lastError?: string;
  /** highest persisted seq (resume anchor hint) */
  lastSeq?: number;
  /** When this session last received a message (wall clock; creation time when it has none).
   *  This — not `createdAt`, and not `lastSeq` (a per-session counter) — is what the rail
   *  orders by: "which of these did I last talk to". */
  lastAt?: number;
  /** The operator PUT THIS SESSION AWAY: it belongs in the rail's 已归档 section, whatever its
   *  process is doing. This is a STORAGE state, not a liveness one — the rail used to infer
   *  `archived` from `has no process`, which filed a crashed slot and a deliberately archived
   *  one in the same place (the operator's complaint: 「我设想的点击归档是一种存储态」). */
  archivedAt?: number | null;
  /** The operator's own LABEL for this session (未分类 / 进行中 / 已完成) — what the rail groups by
   *  when 「会话」 is switched to 标签. Storage state, like `archivedAt`, and set ONLY by a hand
   *  (a drag in the rail, or `hermes-studio session stage`): nothing infers it from a run event, so
   *  a session that starts running does NOT move by itself. null = a row older than the column that
   *  the one-time backfill could not classify; the rail draws it under 未分类. */
  stage?: SessionStage | null;
  /** Who set `stage`: 'manual' (the rail), 'cli' (the cockpit CLI or another agent through it),
   *  'migration' (the one-time backfill), 'server' (the insert default). Kept so 「这条是谁改的」
   *  stays answerable — the same reason `titleBy` exists. */
  stageSource?: string | null;
  stageAt?: number | null;
  /** No agent process right now — it was closed, it crashed, or it was REAPED for being idle.
   *  Derived server-side and sent with the row, so the client never infers liveness from which
   *  list a row arrived in (that inference is what merged 已归档 with 死了). */
  cold?: boolean;
  /** A SYSTEM session: the cockpit spawned it for itself, not for the operator (issue #16 — the
   *  工作播报 observer is the first one). It is a real ACP session with a real transcript, but it
   *  is NOT work in flight: the rail never draws it, the cockpit CLI never lists it, and it never
   *  occupies a warm-slot seat. Kept in the same table (and filtered at the emit boundary) so the
   *  idle reaper, close and resume keep working on it unchanged. */
  system?: boolean;
}

export interface AvailableCommandView {
  name: string;
  description?: string;
  /** Hermes marks installed skills in `_meta.hermes.kind`; absent means a transport command. */
  kind?: "command" | "skill";
  /** Skill provenance from the agent catalog (`local` / `bundled` / `hub`). */
  origin?: string;
  /** Observed skill activity, used only to order the picker when no query is typed. */
  usage?: number;
}

/** 会话之间的关系种类（会话拓扑面板，2026-11-03）。
 *
 *  'handoff'  = 输入框 `@` 转交（`/api/bridge`，可能顺手在目标工作空间建了新会话）
 *  'dispatch' = `session send --reply-on-done` 派活
 *  'spawn'    = 某个会话用 cockpit create 建了新会话（没有消息，只有这件事）
 *
 *  三种都画成边；区别只在悬停说明与「它是不是一次性的」。 */
export type EdgeKind = "handoff" | "dispatch" | "spawn";

/** 一条边：origin 把活交给了 target，来回 `n` 次。 */
export interface TopologyEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  n: number;
  firstAt: number;
  lastAt: number;
  /** 此刻还在等对方的回合结束（来自内存里的 #turnReplies，不落库 ⇒ 结算即消失）。 */
  live?: boolean;
}

/** 拓扑面板的一个节点。刻意复用它需要的几个字段，而不是塞一整个 SessionInfo：
 *  面板画的是「这个会话是谁、在哪个空间、什么状态、还剩几步」，不是一整套 ACP 能力。 */
export interface TopologyNode {
  id: string;
  title: string;
  backend: BackendId;
  /** 工作空间（没设 workspace 时就是 cwd）—— 分区就是这么来的。 */
  workspace: string;
  role: "main" | null;
  status: SessionStatus;
  cold: boolean;
  archived: boolean;
  /** 最后一次有动静（消息时间；没有消息时是创建时间）。 */
  lastAt: number;
  /** createdAt：窗口内「新出现的会话」按它排。 */
  createdAt: number;
  plan?: { done: number; total: number } | null;
  /** 它正等着谁的回合结束（live-only；来自 `SessionInfo.dispatched` 的反向索引）。 */
  waitingOn?: string[];
  /** 它派给谁、还在等（live-only）。 */
  dispatched?: string[];
}

export interface TopologyView {
  /** 服务端实际用的时间窗下界（ms）。 */
  since: number;
  nodes: TopologyNode[];
  edges: TopologyEdge[];
}

/** 记忆日历的一天（本地日，由服务端按浏览器的 UTC 偏移切好）。
 *
 *  三个类型是 Hindsight 自己的 fact_type：world / experience / observation。`invalidated`
 *  是当天被推翻的条数 —— 它是**状态**不是类型，所以单独一列，不混进三个类型里。
 */
export interface MemoryDay {
  /** 本地日 YYYY-MM-DD */
  date: string;
  world: number;
  experience: number;
  observation: number;
  total: number;
  invalidated: number;
}

/** 记忆页顶部那一行 + 日历需要的一切。
 *
 *  `available:false` 是**正常结果**：Hindsight 没跑、没有这个 bank、接口不认这张表，都不该
 *  变成一张画着零点的假日历。`code` 给面板选措辞，`why` 是给人看的原因。
 */
export interface MemoryOverview {
  available: boolean;
  code?: "unreachable" | "no_bank" | "auth" | "bad_response" | "upstream_error";
  why?: string;
  bank?: string;
  /** 服务端真正用的窗口（天）与分钟偏移（东八区 = 480）。 */
  days?: number;
  tz?: number;
  from?: number;
  to?: number;
  totals?: { all: number; valid: number; invalidated: number; week: number };
  calendar?: MemoryDay[];
  generatedAt?: number;
}

/** 一条记忆，按面板要的方式摊平（Hindsight 的字段原样保留可用的那几个）。 */
export interface MemoryItem {
  id: string;
  text: string;
  /** world / experience / observation */
  type: string;
  /** valid / invalidated */
  state: string;
  entities: string[];
  tags: string[];
  /** mentioned_at（取不到时退 date），ms */
  at: number | null;
  proofCount?: number;
  /** 「最近 N 天在 Studio 被召回过」——按文本前缀的**可能匹配**，不是准确计数。
   *  没有可靠数据（Hindsight 的 access_count 从未写入、已删除），所以这里只给疑似条数。 */
  recall?: { matches: number; windowDays: number };
}

export interface MemoryListPage {
  available: boolean;
  code?: "unreachable" | "no_bank" | "auth" | "bad_response" | "upstream_error";
  why?: string;
  bank?: string;
  items: MemoryItem[];
  total: number;
  limit: number;
  offset: number;
  /** 召回匹配的窗口（天）；0 = 没查（服务端还没扫） */
  recallWindowDays: number;
}

/** 一条 hermes 定时作业，按面板要的方式摊平。
 *
 *  字段全部来自 `<home>/cron/jobs.json` 里的那一行 —— 驾驶舱**不重算**调度、不改写状态，只决定
 *  展示哪些列。`schedule` 是表达式原文，`scheduleDisplay` 是 Hermes 自己渲染的人话（有就优先显示）。 */
export interface CronJob {
  id: string;
  name: string;
  /** 调度表达式的**原文**（cron 是 `0 6 * * 2-6`，interval 是 `every 30m` 一类） */
  schedule: string;
  /** `cron` / `interval` / `once` —— Hermes 的 `schedule.kind`，面板据此选措辞 */
  scheduleKind?: string | null;
  scheduleDisplay?: string | null;
  /** `active` / `paused` / `completed` …：Hermes 的 job state 原样透出 */
  state: string;
  enabled: boolean;
  pausedReason?: string | null;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastStatus?: string | null;
  lastError?: string | null;
  /** `{times, completed}`：`times === null` 是无限重复（面板画 ∞） */
  repeat?: { times: number | null; completed: number } | null;
  script?: string | null;
  /** no-agent 作业：脚本的 stdout 直接投递，没有模型回合 */
  noAgent?: boolean;
  deliver?: string | null;
  model?: string | null;
  provider?: string | null;
  workdir?: string | null;
  failureStreak?: number;
  createdAt?: string | null;
  /** the instruction the job runs; long, so the panel folds it away */
  prompt?: string | null;
  /** A cheap monitor command (Hermes cron `monitor_script`/`monitor_url`): a tick whose hash did
   *  not change is silent (`lastRunSilent`). Flattened verbatim from jobs.json. */
  monitorScript?: string | null;
  monitorUrl?: string | null;
  /** Hermes' persisted monitor state (last hash/output/first run); shape is the kernel's. */
  monitorState?: unknown;
  /** The run produced nothing to show (agent `[SILENT]`, monitor no_change, empty script). */
  lastRunSilent?: boolean;
  /** Sticky last failure stamp (`{at, detail}`) Hermes keeps across later successes. */
  lastFailure?: { at?: string | null; detail?: string | null } | null;
}

/** 一次执行尝试（`executions` 表；`hermes cron runs` 的同一份数据）。 */
export interface CronRun {
  id: string;
  jobId: string;
  status: string;
  source?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  scheduledInstant?: string | null;
  error?: string | null;
  deliveryOutcome?: string | null;
}

/** 失败账本（`cron_incidents` 表）。Hermes 会把同一错误签名聚成一条，所以这里也能看出
 *  「同一个坑踩了几次」。 */
export interface CronIncident {
  id: string;
  jobId: string;
  state: string;
  failureType?: string | null;
  firstSeenAt?: string | null;
  lastSeenAt?: string | null;
  ackedAt?: string | null;
  closedAt?: string | null;
  error?: string | null;
}

/** `/api/cron` 的响应：一个 hermes 目标（home + profile）下的全部作业。
 *
 *  `available: false` 是**正常结果**，不是错误：hermes 二进制不可达、这个 home 没有 cron 目录、
 *  或者 jobs.json 坏了 —— 面板据此整块隐藏（issue #92 的「优雅降级」）。 */
export interface CronView {
  available: boolean;
  why?: string;
  home?: string;
  cronDir?: string;
  profile?: string | null;
  updatedAt?: string | null;
  jobs: CronJob[];
}

export interface CronRunsView {
  available: boolean;
  why?: string;
  runs: CronRun[];
}

export interface CronIncidentsView {
  available: boolean;
  why?: string;
  incidents: CronIncident[];
}

// ---- Activity / watches (issue #157) ---------------------------------------------------------
// Quiet-by-default supervision objects. A watch receives events (`liveness`, `progress`,
// `attention`, `terminal`) from a watcher script / cron job; it owns no scheduler itself.
export type ProactivityLevel = "off" | "low" | "default" | "high";
/** v2 keeps the legacy states and adds the runtime states: waiting (dependency), paused (operator),
 *  closed_no_change (nothing happened) and failed (unobservable/deadline). */
export type WatchState =
  | "active" | "stale" | "waiting" | "paused"
  | "done" | "closed_no_change" | "failed" | "stopped";
export type WatchEventKind = "liveness" | "progress" | "attention" | "terminal";
export type WatchMode = "external" | "supervise" | "scheduled" | "patrol";

export interface WatchTargetView {
  id: string;
  kind?: "session" | "repo" | "url" | "cron" | "custom" | null;
  label?: string | null;
  state?: string | null;
  summary?: string | null;
  updatedAt?: number;
}

export interface WatchSchedule {
  onceAt?: number | null;
  cron?: string | null;
  intervalMs?: number | null;
  timezone?: string | null;
  /** What to do when a due time passed while the server was down (default: run once). */
  missedPolicy?: "run_once" | "skip";
}

export interface WatchPatrol {
  enabled: boolean;
  intervalMs: number;
  idleBackoffMs: number;
  maxChecks: number;
  /** Number of consecutive quiet checks before auto-closing as closed_no_change (0 = never). */
  noChangeAfterChecks: number;
}

export interface WatchWakePolicy {
  /** Which routed signals may wake the owner session. Scheduled watches always wake at due. */
  mode: "never" | "attention" | "terminal" | "both";
  cooldownMs: number;
  mergeWindowMs: number;
  maxPerHour: number;
  maxPerDay: number;
}

export interface WatchSensorPolicy {
  approvalAfterMs?: number;
  stuckAfterMs?: number;
  settleMs?: number;
  /** How a successful bound Hermes cron run is routed: progress (default) or terminal. */
  cronOnSuccess?: "progress" | "terminal";
}

export interface WatchRunView {
  id: number;
  watchId: string;
  kind: "sensor" | "patrol" | "schedule" | "wake";
  at: number;
  verdict?: string | null;
  decision?: string | null;
  summary?: string | null;
  error?: string | null;
  durationMs?: number | null;
  runKey?: string | null;
  evidence?: string | null;
}

export interface WatchWakeAttemptView {
  id: number;
  jobId: string;
  watchId?: string | null;
  ownerSessionId?: string | null;
  at: number;
  channel: string;
  woken: boolean;
  delivered: boolean;
  error?: string | null;
  reason?: string | null;
}

export interface WatchWakeJobView {
  id: string;
  watchId?: string | null;
  ownerSessionId?: string | null;
  reason: string;
  summary?: string | null;
  prompt?: string | null;
  status: "pending" | "claimed" | "done" | "failed" | "cancelled";
  attempts: number;
  availableAt: number;
  deliveredAt?: number | null;
  lastError?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface WatchAttentionView {
  fingerprint: string;
  summary: string;
  since: number;
  resolvedAt?: number | null;
  notifiedAt?: number | null;
  /** "now" = immediate push; "later" = panel/digest/morning brief only (sole-spokesperson rule). */
  urgency?: "now" | "later";
  ackedAt?: number | null;
  escalatedAt?: number | null;
}

export interface WatchResultView {
  body: string;
  final: boolean;
  quiet: boolean;
}

export interface WatchEventView {
  id: number;
  watchId: string;
  kind: WatchEventKind;
  fingerprint?: string | null;
  summary?: string | null;
  at: number;
  sourceKey?: string | null;
  quiet?: boolean;
  result?: WatchResultView | null;
}

/** Durable mapping between a watch and its warm, read-only forked observer session (v0.62.0). */
export interface WatchObserverView {
  watchId: string;
  observerSessionId: string;
  forkedFrom: string;
  sourceSeq: number;
  sourceAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  mode: string | null;
  backend: string | null;
  lastError: string | null;
}

export interface WatchView {
  id: string;
  /** Caller-chosen idempotency key for `POST /api/watches` (watcher scripts re-create safely). */
  key?: string | null;
  title: string;
  /** What drives this watch. Legacy watches without one are `external` (fed by API only). */
  mode?: WatchMode;
  goal?: string | null;
  /** Instruction handed to the owner session when a schedule fires / attention wakes it. */
  instruction?: string | null;
  schedule?: WatchSchedule | null;
  patrol?: WatchPatrol | null;
  wakePolicy?: WatchWakePolicy | null;
  sensor?: WatchSensorPolicy | null;
  /** Next scheduled wake or next patrol check, epoch ms. */
  nextRunAt?: number | null;
  lastLookAt?: number | null;
  dependsOn?: string[];
  continueOnFailure?: boolean;
  groupId?: string | null;
  deadline?: number | null;
  until?: string | null;
  patrolChecks?: number;
  noChangeChecks?: number;
  wakeNoInteraction?: number;
  wakePaused?: boolean;
  /** Runtime capability/degradation marker (e.g. observer disabled/budget, unavailable backend). */
  runtimeNote?: string | null;
  /** True when a session sensor row exists for this watch (machine-checkable anti-shell). */
  sensorBound?: boolean;
  /** Present on watch detail when a warm read-only observer fork is bound to this watch. */
  observer?: WatchObserverView | null;
  runs?: WatchRunView[];
  wakeAttempts?: WatchWakeAttemptView[];
  wakeJobs?: WatchWakeJobView[];
  /** Session the server-side notes (digest / terminal / reminder) are written into. */
  ownerSessionId?: string | null;
  state: WatchState;
  /** Monotonic version for all fields/attentions on this watch. */
  revision: number;
  /** Per-watch: may `progress` events be folded into a server-side chat note? */
  chatDigest: boolean;
  /** Per-watch proactivity override; null/absent = follow the global level. */
  level?: ProactivityLevel | null;
  /** Unresolved attention older than this escalates once (default 30 min). */
  escalateAfterMs?: number | null;
  /** No heartbeat for this long → stale + one attention (default 5 min). */
  staleAfterMs?: number | null;
  lastTickAt?: number | null;
  staleAt?: number | null;
  targets: WatchTargetView[];
  progress?: string | null;
  summary?: string | null;
  result?: WatchResultView | null;
  /** OPEN attentions only (resolved ones move to events / disappear from Needs attention). */
  attentions: WatchAttentionView[];
  createdAt: number;
  updatedAt: number;
  lastEventAt?: number | null;
  stoppedAt?: number | null;
  snoozeUntil?: number | null;
  /** Detail endpoint only: recent routed events (newest last). */
  events?: WatchEventView[];
}

export interface WatchReminderView {
  id: string;
  text: string;
  deliverAt: number;
  deliveredAt?: number | null;
  ownerSessionId?: string | null;
  createdAt: number;
}

/** Global proactivity level + quiet-hours window (issue #157 §7.3 #8). `enabled` is kept as a
 *  compatibility mirror: false === level "off". */
export interface ProactivitySettings {
  enabled: boolean;
  level: ProactivityLevel;
  quietHours: {
    enabled: boolean;
    /** HH:MM local time; the window may cross midnight (22:00 -> 08:00). */
    start: string;
    end: string;
  };
}

export const PROACTIVITY_DEFAULT: ProactivitySettings = {
  enabled: true,
  level: "default",
  quietHours: { enabled: false, start: "22:00", end: "08:00" },
};

export interface WatchSnapshot {
  watches: WatchView[];
  reminders: WatchReminderView[];
  proactivity: ProactivitySettings;
  serverNow: number;
  /** Global monotonic cursor for watch changes (incremental reconnect via ?since=). */
  cursor: number;
  morningBrief: MorningBriefItem[];
  /** v2 runtime capability: the panel must never show a create form that cannot run. */
  runtime?: { enabled: boolean; observerAvailable: boolean; scheduled: boolean };
}

export interface MorningBriefItem {
  id: string;
  watchId?: string | null;
  title: string;
  body: string;
  at: number;
  kind: "watch_digest" | "watch_attention" | "watch_terminal" | "observer" | "other";
}

// ---- Intent / evaluation ledger (issue #157 §7.3 #11) ----------------------------------------
export type GoalState = "active" | "paused" | "done" | "cancelled";
export type StepState = "pending" | "in_progress" | "done" | "blocked" | "skipped";
export type EvalVerdict = "verified" | "partial" | "unknown" | "contradicted";
export type EvalDecision = "continue" | "replan" | "escalate" | "stop";

export interface GoalStepView {
  id: string;
  title: string;
  state: StepState;
  updatedAt: number;
}

export interface PlanProposalView {
  id: string;
  goalId: string;
  title: string;
  reason: string;
  /** Opaque proposed step list; applied only on accept. */
  steps: Array<{ id?: string; title: string; state?: StepState }>;
  status: "pending" | "accepted" | "dismissed";
  createdAt: number;
  decidedAt?: number | null;
}

export interface EvaluationView {
  id: string;
  goalId?: string | null;
  contractHash: string;
  runId: string;
  attempt: number;
  verdict: EvalVerdict;
  decision: EvalDecision;
  evidenceDigest: string;
  summary: string;
  createdAt: number;
}

export interface GoalView {
  id: string;
  title: string;
  state: GoalState;
  steps: GoalStepView[];
  proposals: PlanProposalView[];
  evaluations: EvaluationView[];
  createdAt: number;
  updatedAt: number;
}

// ---- Feedback / learned rules / observer audit -----------------------------------------------
export interface LearnedRuleView {
  id: string;
  text: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  source?: string | null;
}

export interface WatchFeedbackView {
  id: string;
  watchId: string;
  fingerprint?: string | null;
  value: "useful" | "not_useful" | "dismiss";
  at: number;
}

export interface ObserverLookView {
  id: string;
  watchId?: string | null;
  at: number;
  verdict: string;
  decision: string;
  summary: string;
  reason?: string | null;
  heldBack?: string | null;
  error?: string | null;
  durationMs?: number | null;
  budgetUsed?: number | null;
}

export interface ObserverStateView {
  paused: boolean;
  pausedReason?: string | null;
  pausedAt?: number | null;
  raisedWithoutInteraction: number;
  looks: ObserverLookView[];
  learned: LearnedRuleView[];
  heldBack: string[];
  budget: { maxStepsPerLook: number; timeoutMs: number; perHour: number; perDay: number };
}

export interface UsageView {
  used: number;
  size: number;
  cost?: number | null;
  at: number;
  /** SESSION-CUMULATIVE token counters from `PromptResponse.usage`, as the agent reported them
   *  (ACP's own semantics: "Total ... across all turns"). Kept beside the context gauge because
   *  that is the only place a reload can learn them again — `usage_update` carries no token
   *  breakdown, and the per-turn numbers are differences of these. Absent = the agent never
   *  reported any (Qoder), which reads as "not available", NEVER as measured zero. */
  totals?: UsageTotals | null;
}

/** One account-usage window reported by a provider (Codex Session/Weekly, etc.).
 *  Mirrors `hermes usage --json` from the runtime; `used_percent` is USED, not remaining. */
export interface AccountUsageWindow {
  label: string;
  used_percent: number | null;
  resets_at: string | null;
  detail: string | null;
}

export interface AccountUsageBalanceEntry {
  currency: string;
  total_balance: string;
  granted_balance: string;
  topped_up_balance: string;
}

export interface AccountUsageBalance {
  available: boolean;
  entries: AccountUsageBalanceEntry[];
}

/** Current-cycle API spend reported by a provider (OpenAI API "spend_api"). */
export interface AccountUsageSpend {
  amount: number;
  currency: string;
  cycle_start: string;
  cycle_end: string;
  today_amount: number | null;
}

/** Which reading the runtime produced. Additive: older runtimes omit it (normalized to null)
 *  and the original windows/balance fields stay in place for every provider. */
export type AccountUsageKind = "windows" | "balance" | "spend";

/** Normalized account usage read from the runtime for one provider.
 *  `reset_credits` / `balance` / `spend` / `kind` are additive fields on top of the original
 *  CLI JSON; older runtimes that do not report them normalize to null. */
export interface AccountUsageView {
  provider: string;
  source: string;
  title: string;
  plan: string | null;
  fetched_at: string;
  windows: AccountUsageWindow[];
  details: string[];
  unavailable_reason: string | null;
  reset_credits: number | null;
  balance: AccountUsageBalance | null;
  spend?: AccountUsageSpend | null;
  kind?: AccountUsageKind | null;
}

/** Read-only response of `/api/account-usage?backend=<id>&providers=a,b`. Only providers whose
 *  read actually produced something are present; failures are omitted (UI hides silently). */
export interface AccountUsageResponse {
  backend: string;
  at: number;
  providers: Record<string, AccountUsageView>;
}

/** Cumulative token buckets a turn's usage is measured against (ACP `Usage`).
 *  `cacheRead`/`cacheWrite` are null = the agent never reports that bucket (issue #71); a
 *  baseline of null diffs the first REPORTED value as the turn's own, same as undefined. */
export interface UsageTotals {
  total: number;
  input: number;
  output: number;
  thought: number;
  cacheRead: number | null;
  cacheWrite: number | null;
}

/** One turn's token bill (issue #70) — the DELTA of the agent's cumulative counters.
 *
 *  `cacheHitPercent` is cacheRead / input, where ACP's `inputTokens` is ALREADY the full prompt
 *  (fresh + cache read + cache write — issue #71; do not add the buckets back, it counts cached
 *  tokens twice and pins the reading near 50%). Null when the agent reports no cache buckets at
 *  all — a Qoder session must read as unavailable, not as a 0% hit rate. `tps` is the turn AVERAGE
 *  (output tokens over wall time, tool calls included); it is deliberately labelled as an average
 *  rather than sold as instantaneous speed. */
export interface TurnUsage {
  input: number;
  output: number;
  thought: number;
  /** NULL = the agent never reports this bucket (issue #71). A reported 0 is a real 0 — the
   *  two must not collapse into one number, or 「写 0」 lies about cache writes (1.25× billed). */
  cacheRead: number | null;
  cacheWrite: number | null;
  total: number;
  durationMs?: number;
  cacheHitPercent?: number | null;
  tps?: number | null;
}

export interface SessionModeState {
  currentModeId: string;
  availableModes: { id: string; name: string; description?: string }[];
}

export interface ConfigOptionView {
  id: string;
  name: string;
  type: "boolean" | "select" | "string" | "number";
  /** ACP's semantic hint: "model" | "mode" | "thought_level" | … — lets a client place
   *  the control (own button vs settings) instead of guessing from the id (which is all
   *  a backend like Hermes gives us today). */
  category?: string | null;
  currentValue?: string | number | boolean | null;
  options?: { value: string; name: string }[];
  /** The option's ACP `_meta`, passed through verbatim. Custom option kinds describe extra
   *  shape here (e.g. Hermes's `context_budget` marks itself `freeform: true` with a unit,
   *  a floor and preset shortcuts) — a client that understands the marker can offer an input
   *  where a plain dropdown would only ever show the presets. */
  meta?: Record<string, unknown> | null;
}

export interface PersistentReasoningMeta {
  eligible?: boolean;
  modelSupported?: boolean;
  routeSupported?: boolean;
  selected?: boolean;
  active?: boolean;
  fallback?: boolean;
  running?: boolean;
  state?: string;
  recoverable?: boolean;
  canStop?: boolean;
  canResume?: boolean;
  budgetSeconds?: number | null;
  refreshSeconds?: number | null;
  deadline?: string | null;
  deadlineAt?: number | null;
}

export interface ReasoningChoiceMeta {
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiMode?: string;
  options?: string[];
  inherited?: string | null;
  inheritedSource?: string;
  unresolved?: boolean;
  persistent?: PersistentReasoningMeta;
}

export interface ReasoningMeta {
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiMode?: string;
  inherited?: string | null;
  inheritedSource?: string;
  sessionOverride?: string | null;
  effective?: string | null;
  effectiveWire?: string | null;
  source?: string;
  unresolved?: boolean;
  persistent?: PersistentReasoningMeta;
  models?: Record<string, ReasoningChoiceMeta>;
}

/** The reasoning source/capability meta projected by the fork on the effort config option. */
export function reasoningMetaOf(option: ConfigOptionView | null | undefined): ReasoningMeta | null {
  const meta = option?.meta;
  if (!meta || typeof meta !== "object") return null;
  const hermes = (meta as { hermes?: unknown }).hermes;
  if (!hermes || typeof hermes !== "object") return null;
  const reasoning = (hermes as { reasoning?: unknown }).reasoning;
  return reasoning && typeof reasoning === "object" && !Array.isArray(reasoning)
    ? (reasoning as ReasoningMeta) : null;
}

export type PermissionDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

/** One structured question from Hermes `clarify`, rendered as its own card instead of an
 *  approval prompt. `choices` is empty for a free-text question; multi-select answers travel
 *  as a JSON array string in the existing `clarify.respond` contract. */
export interface QuestionRequestView {
  requestId: string;
  sessionId: string;
  question: string;
  choices: string[];
  multiSelect: boolean;
  createdAt: number;
}

export type QuestionDecision =
  | { action: "accept"; answer: string }
  | { action: "decline" }
  | { action: "cancel" };

/** A side-question thread entry. Deliberately separate from StoredMessage: /btw answers never
 *  enter the main transcript, prompt cache, fork lineage, or memory. */
export interface SideMessage {
  id: number;
  role: "question" | "answer";
  text: string;
  createdAt: number;
}

export type PermissionResolved = {
  requestId: string;
  decision: PermissionDecision;
};

export interface PermissionRequestView {
  requestId: string;
  sessionId: string;
  toolCallTitle: string;
  kind: string;
  options: { optionId: string; name: string; kind: string }[];
  createdAt: number;
  /** When the cockpit's own permission timer gives up (epoch ms). The card shows a countdown;
   *  old persisted rows may lack it, so callers fall back to no countdown rather than guessing. */
  expiresAt?: number;
  /** The file the request is about, when the agent named one (its own diff content path,
   *  else the tool call's `rawInput.path`). Null for a request that is not about a file. */
  path?: string | null;
  /** What the file looks like now and after, BOUNDED (an edit proposal carries the whole
   *  file twice). Exists so the operator can decide about a file edit from the surface that
   *  asks, instead of from a bare title. */
  diff?: PermissionDiff | null;
}

/** A bounded before/after preview of the file a request proposes to write.
 *  `truncated` is set when either side was cut, so the surface can say so instead of
 *  showing a file whose tail silently went missing. */
export interface PermissionDiff {
  path: string;
  oldText: string | null;
  newText: string | null;
  truncated: boolean;
}

// ---- WS envelope (server -> browser) ----
/** How many tokens a chunk of streamed text will ROUGHLY bill (issue #70 step 1).
 *
 *  The operator asked for tokens/second, and the stream only gives us characters — ACP carries no
 *  usage until the turn ends. So the live number is an ESTIMATE, and the two ratios below are the
 *  honest ones for the models this cockpit runs:
 *   · CJK (and full-width punctuation) ≈ 0.6 token per character — Qwen/Claude-class BPEs pack
 *     Chinese at roughly 1.5 characters per token;
 *   · everything else ≈ 0.25 token per character — the usual ~4 characters per token for Latin
 *     text, code and JSON.
 *  Deliberately coarse: this is a speedometer, not a bill. The exact numbers are on the usage row,
 *  measured from the provider's own `usage`. */
export function estimateStreamTokens(text: string): number {
  let cjk = 0, other = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c <= 0x20) continue;                                   // whitespace bills with its word
    if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk++;
    else other++;
  }
  return cjk * 0.6 + other * 0.25;
}

export type ServerEvent =
  | { t: "hello"; clientId: string; resumed: boolean }
  | { t: "sessions"; sessions: SessionInfo[]; /** current background snapshots, for a page that connects AFTER the frame that carried them */ background?: { sessionId: string; tasks: BackgroundTask[] }[]; /** latest structured compaction statuses per live session (issue #179) — STATE, re-sent on attach so a reload during a wait still shows exactly that one status */ compactions?: { sessionId: string; entries: CompactionStatusEntry[] }[]; /** native Hermes goal snapshots per live session (issue #186) — STATE, re-sent so refresh/reconnect/switching restores the bar even when no frame arrives again */ goals?: { sessionId: string; goal: SessionGoal | null }[]; /** rows on disk with NO process and no archive flag — they belong in 工作空间 beside the live ones (a crashed slot must not look archived, and must not vanish from the rail either) */ cold?: SessionInfo[]; /** rows the operator explicitly archived (archivedAt set) — the 已归档 section, whatever their process state */ archived?: SessionInfo[];  /** requests already waiting for an answer, so a page that connects or refreshes learns about them (they are STATE; the events happened before it existed) */ pending?: PermissionRequestView[]; /** clarify questions waiting for an answer — same STATE contract as pending approvals */ questions?: QuestionRequestView[] }
  | { t: "session"; session: SessionInfo }
  | { t: "messages"; sessionId: string; messages: StoredMessage[]; hasMore: boolean; partial?: boolean }
  | { t: "message"; message: StoredMessage; /** text to APPEND for a streamed block that grew (absent
   *  for a plain append/replay row, where `message` is the whole truth). The row is authoritative on
   *  reads; the delta only exists so a live turn does not re-send the accumulated text every frame. */
      delta?: string;
      /** the block's TOTAL length after this frame. A row that grew KEEPS its seq, so this — not the
       *  seq — is what tells a client whether it has already applied this frame (see the web
       *  transcript's `planTextFrame`: dedup by seq swallowed every chunk after a reply's first). */
      n?: number }
  | { t: "permission"; request: PermissionRequestView }
  | { t: "permission-resolved"; requestId: string; decision: PermissionDecision }
  | { t: "question"; request: QuestionRequestView }
  | { t: "question-resolved"; requestId: string; decision: QuestionDecision }
  | { t: "question-expired"; requestId: string; sessionId: string }
  /** An answer arrived for a request the server no longer holds (its own timeout fired, or the
   *  agent gave up first). Said out loud instead of dropped: a click that does nothing is the
   *  worst failure shape there is — the operator cannot tell it from a broken button. */
  | { t: "permission-expired"; requestId: string; sessionId: string }
  /** A prompt the server HAS, but has not handed to the agent yet: it arrived on the same socket
   *  right behind a control frame for that session (a new session's replayed picks), and it goes out
   *  as soon as that frame settles. Sent so the page stops counting down its "did it land" budget
   *  (issue #74 review): the message is in the server's hands, and reporting it as lost invites a
   *  retry that sends it twice. */
  | { t: "prompt-held"; sessionId: string; pid: string }
  /** 0.55.0 忙时插话（Hermes steer）落地：这一句被塞进了**正在跑的回合**，不会再起新回合 ——
   *  所以没有 `turn-start` 可等。页面像拿到 turn-start 一样结清这一发（队列行退休、看门狗停表），
   *  但不动「这一轮在忙」：同一轮还在跑。 */
  | { t: "prompt-steered"; sessionId: string; pid: string }
  /** The server recognises this prompt as a SECOND delivery of one it already ran (#104): same session,
   *  same queue row (`rowId`), inside the duplicate window. The words are in the transcript — the frame
   *  is a confirmation, not a refusal, so the page retires the row instead of asking for a resend. */
  | { t: "prompt-duplicate"; sessionId: string; pid: string; rowId: string }
  /** #122: the agent refused a prompt because the PREVIOUS turn was lost in a restart. This is a
   *  decision for the operator, not a failed turn: the page opens the same discard dialog the
   *  resume path uses (409 `lost_turn`), with no red transcript bubble. `rejectedPrompt` is present
   *  only for an operator-typed prompt — nothing was submitted, so the words go back to the queue. */
  | { t: "session-blocked"; sessionId: string; code: "lost_turn"; message: string;
      pid?: string; rejectedPrompt?: string }
  /** #123: a lost turn was recovered AUTOMATICALLY — no dialog, no stall. `mode:"resend"` means the
   *  operator typed a message and the cockpit discarded the lost turn and sent theirs (the page runs
   *  the same discard/resume/drain as the dialog did); `mode:"settle"` is a cross-session dispatch,
   *  settled with a not-delivered receipt and NOT resent. The page only logs a non-interrupting notice. */
  | { t: "session-auto-recover"; sessionId: string; mode: "resend" | "settle"; message: string;
      pid?: string }
  /** Issue #70 step 1: the live speed meter. 1Hz while a turn is streaming, and ONLY while the
   *  operator's 「显示流式速度」 switch is on — otherwise the timer never starts and no frame is
   *  ever sent.
   *
   *  `tps` is TOKENS per second — what the operator asked to see — but it is ESTIMATED from the
   *  characters that actually arrived (`estimateStreamTokens`), because ACP's stream carries no
   *  usage: the real counts arrive once, on the prompt response, and that per-turn average is the
   *  `turn-usage` row. `cps` rides along so a client can show the raw measurement behind the
   *  estimate, and `estimated: true` is always set — this number must never be presented as a
   *  reading taken from the provider. `available: false` closes the meter (the turn's text stopped
   *  arriving) — the chip goes away rather than showing a stale number. */
  | { t: "tps"; sessionId: string; tps?: number; cps?: number; windowMs?: number; available: boolean;
      estimated?: boolean; unit?: "tokens"; streaming?: boolean; at: number }
  /** A config pick (thinking depth / context budget) the agent did NOT take: the picker showed the
   *  new value while the wire dropped it — the exact shape an operator reads as "这个设置没用".
   *  `actual` is what the session really runs with, so the cockpit can put the control back and say
   *  so instead of pretending the pick landed. */
  | { t: "config-rejected"; sessionId: string; configId: string; value: string; actual: string; name?: string }
  /** ONE line the cockpit wants spoken (issue #16). The server owns every decision behind it —
   *  which events are worth a voice, the per-session throttle, the observer agent's wording — so
   *  the page only has to hand `text` to the speaker in 工作播报 mode. Zero-cost events (an
   *  approval is waiting, a step just completed) arrive here too, with no model call behind them. */
  | { t: "speak"; id: string; sessionId: string; text: string;
      kind: "approval" | "plan-step" | "brief" | "fallback";
      /** Higher wins when two lines compete for the speaker. An approval (2) interrupts a brief (1). */
      priority: 1 | 2 }
  | { t: "turn-end"; sessionId: string; stopReason?: string; error?: string;
      /** Wall time from the moment the turn was announced to the moment the agent answered (ms).
       *  Exists so a notification can say "用时 1m12s" instead of a protocol token like `end_turn`,
       *  which is a fact about the wire, not about the operator's wait (absent when unknowable). */
      durationMs?: number;
      /** What this turn cost in tokens (issue #70), subtracted from the agent's cumulative
       *  counters. Absent when the agent reports none — the page then says 「未上报」, never 0. */
      usage?: TurnUsage | null }
  /** per-turn trace: what model/effort/mode this turn is actually running with
   *  (AionUi F-DISPLAY-11 lineage — "why did it behave differently?" ) */
  /** `pid` is the id of the prompt that started this turn, copied from the client's command (issue
   *  #26): it is the only thing that can prove a particular frame landed. Absent for turns the page
   *  did not start (a call utterance, the cockpit's cross-session `send`, a resumed transcript). */
  | { t: "turn-start"; sessionId: string; trace?: TurnTrace; pid?: string }
  /** A one-line status from the AGENT itself (issue #18): `👁️ Hindsight — recalled 8 memories`,
   *  a compaction countdown, a provider wait. Deliberately NOT a transcript row and not persisted —
   *  it describes what the process is doing NOW, so the page shows the latest one beside the running
   *  turn and forgets it at turn-end (stored, it would put 「recalled 8 memories」 above a
   *  conversation from last week). Carrier on the ACP side: an empty thought chunk tagged
   *  `_meta.hermes.kind = "status"`. */
  | { t: "status"; sessionId: string; text: string; statusKind?: string;
      /** Structured compaction detail (issue #179 §4.5), present only when the agent sent a
       *  valid `_meta.hermes.compaction` object. Same frame, same in-session status area as the
       *  traditional text compaction — the page renders one status per `compaction.id`, updated
       *  in place. Live STATE, retained by the server and re-sent on attach (like `background`). */
      compaction?: CompactionStatus }
  /** Background processes this session still has (issue #22) — the ACP equivalent of the desktop's
   *  status stack, and the reason a turn can end while work goes on.
   *
   *  SNAPSHOT, replaced wholesale, never stored: the agent re-sends the whole list whenever it changes,
   *  and the last one wins. A row is 「running」 or 「exited」 (with `exitCode`) — the exit is reported
   *  once, because a process without `notify_on_complete` publishes no event and this frame is the only
   *  witness it ever ended. Empty `tasks` = nothing runs; the page shows nothing.
   *  Carrier on the ACP side: an empty thought chunk tagged `_meta.hermes.kind = "background"`. */
  | { t: "background"; sessionId: string; tasks: BackgroundTask[] }
  /** The session's native Hermes goal (issue #186). STATE, replaced wholesale, never a transcript
   *  row. `null` is the explicit "no goal / cleared" value that retires the goal bar; frames arrive
   *  on attach and on every owner `session.control.update`. */
  | { t: "goal"; sessionId: string; goal: SessionGoal | null }
  /** The session's plan object — the TRUTH the card renders, not the transcript's frames. Sent on
   *  every change, and the same object is available over GET /api/sessions/:id/plan, so a page that
   *  loads after the agent process died still renders the real plan instead of nothing. */
  | { t: "plan"; sessionId: string; plan: PlanSnapshot | null }
  /** context-window usage for a slot (ACP usage_update) */
  | { t: "usage"; sessionId: string; usage: UsageView }
  /** A browser notification for this machine (the web channel of the notify feature).
   *
   *  Same decision as the phone's cards, second renderer: the server maps an ACP event to a
   *  title/body ONCE (notify/center.ts §ACP mapping) and hands the page a render-ready object, so the
   *  page never re-derives what happened. Nothing here is Android's `ActivityObject` — no channels,
   *  importances or actions; a browser ignores them, and sending fields a renderer cannot use is how a
   *  second contract starts.
   *
   *  No cursor and no replay, unlike the phone's device socket: a tab that was closed has a
   *  transcript to catch up in, and a wall of stale cards after a reload is worse than none. */
  | { t: "notify"; notice: WebNotice }
  /** Agent工作流实例状态变化（发起/节点推进/门/驳回/续跑/恢复）。带全量实例，页面按 id upsert。 */
  | { t: "workflow-instance"; instance: WorkflowInstanceView }
  /** 节点级事件（产出落地、门卡打开）——实例对象里也带，这个帧用于即时刷新详情。 */
  | { t: "workflow-node"; instanceId: string; nodeId: string }
  /** 发起实例的服务端确认：带新实例 id。面板据此明确选中刚发起的实例，不靠列表顺序/时序猜。 */
  | { t: "workflow-started"; instanceId: string }
  /** Activity surface snapshot (issue #157): watches + reminders as STATE, sent on every connect
   *  (and after reminder changes) so a reloaded page is current without a REST sweep. */
  | { t: "watch-snapshot"; watches: WatchView[]; reminders: WatchReminderView[]; cursor?: number; morningBrief?: MorningBriefItem[]; observer?: ObserverStateView; runtime?: { enabled: boolean; observerAvailable: boolean; scheduled: boolean } }
  /** One watch changed (event routed / action applied). Page upserts by id. */
  | { t: "watch"; watch: WatchView; cursor?: number }
  | { t: "error"; error: string };

/**
 * Server -> page, one browser notification (see the `notify` frame above).
 *
 * NOTE for whoever touches drawing: the page's ONLY jobs are (1) is this device allowed and willing
 * (`Notification` exists, secure context, permission granted, the operator's local switch on), (2) is
 * this tab in the background (`document.hidden` — the page's own answer to 「我正在看就不弹」, made
 * where the fact lives), (3) draw it with `noticeId` as the notification `tag`. Everything about WHAT
 * happened and WHEN to say it is decided server-side. */
/** One background process as the agent reports it (issue #22). Field names are the wire's, not the
 *  registry's: `uptimeSeconds`/`exitCode` are normalised server-side so the page never has to know
 *  whether it is reading `list_sessions()` or a completion event. */
export interface BackgroundTask {
  id: string;
  command: string;
  pid?: number | null;
  status: "running" | "exited";
  uptimeSeconds?: number;
  exitCode?: number | null;
  /** What this row IS (issue #39). `process` = a `terminal(background=true)` child in the process
   *  registry; `delegation` = a live `delegate_task(background=true)` subagent, which never appears
   *  there. Absent on frames from an older agent, and absent must read as `process`: that is what
   *  every field above has always meant. */
  kind?: "process" | "delegation";
  /** Delegations only: the ledger's own phase (`running` / `stalling` / `finalizing`). `status`
   *  stays the host's two-state vocabulary, so a `finalizing` child still reads as running. */
  phase?: string;
  /** Delegations only: 这一行所属**整批**的子代理总数（`subagent.*` 投影是一行一个子代理，
   *  `id = subagent:<subagent_id>`；`taskCount` 是批大小，不是「这一行已经完成了几个」）。 */
  taskCount?: number;
  /** Does this process OWE the session a wake-up (`notify_on_complete`)? Issue #35: that is the
   *  difference between 「agent 已经收工」 and 「agent 还在等这次唤醒才能继续」. Optional — an
   *  older agent never sends it, and `undefined` must read as "silent", never as "unknown so
   *  show it anyway". */
  notifyOnComplete?: boolean;
}

/** Native Hermes goal contract (issue #186). Only the visible, operator-authored fields cross the
 *  wire — no route, credentials or internal round keys. */
export interface SessionGoalContract {
  outcome: string;
  verification: string;
  constraints: string;
  boundaries: string;
  stopWhen: string;
}

export interface SessionGoalGate {
  command: string;
  timeoutSeconds: number;
  maxRetries: number;
  attempts: number;
  lastExitCode: number | null;
}

export interface SessionGoalWaitBarrier {
  type: "until" | "session" | "pid";
  untilAt?: number;
  target?: string | number;
  reason?: string;
}

/** One session's persistent Hermes goal as the cockpit renders it. `status` is whatever the owner
 *  says (active / paused / done); the page derives 「needs you / waiting / budget」 from the same
 *  snapshot fields the desktop card uses. */
export interface SessionGoal {
  title: string;
  status: "active" | "paused" | "done" | string;
  turnsUsed: number;
  maxTurns: number;
  contract: SessionGoalContract;
  subgoals: string[];
  gates: SessionGoalGate[];
  createdAt?: number;
  updatedAt?: number;
  pausedReason?: string;
  lastVerdict?: string;
  lastReason?: string;
  waitBarrier?: SessionGoalWaitBarrier;
}

/** Structured controls the goal bar may send. The gateway validates every argument again. */
export const GOAL_CONTROL_ACTIONS = [
  "goal.pause", "goal.resume", "goal.clear", "goal.unwait",
  "goal.edit", "subgoal.add", "subgoal.remove", "subgoal.clear",
] as const;
export type GoalControlAction = typeof GOAL_CONTROL_ACTIONS[number];

/** 一条**已经结束**的后台任务，落库那一行的结构化字段（issue #97）。
 *
 *  它来自 agent 发给服务端的那一行 `BackgroundTask`，不是从唤醒文本里解析出来的 —— 「成功还是失败」
 *  因此是一个可以核对的判定（`exitCode`），而不是形容词。`exitCode` 为 null 表示 agent 没报（watch
 *  命中这类没有退出码的形状），界面必须说「已结束」而不是「失败」。 */
export interface BgDoneTask {
  id: string;
  kind?: "process" | "delegation";
  command?: string;
  status?: string;
  exitCode?: number | null;
  uptimeSeconds?: number | null;
  /** Delegations only: 这一行所属整批的子代理总数（一行仍只代表一个子代理）。 */
  taskCount?: number | null;
  phase?: string | null;
}

export interface WebNotice {
  /** `upsert` = show (or replace) the card for `noticeId`; `dismiss` = take it away. */
  op: "upsert" | "dismiss";
  /** The page's slot AND its notification `tag`: one id = one card, a newer one replaces the old.
   *  Chosen so a session's running/done cards replace themselves while each pending approval keeps
   *  its own (every one of those is a decision still waiting for an answer). */
  noticeId: string;
  /** Semantic kind, for the page's own choices (per-kind sound, and whether a click is expected). */
  kind: "agent_running" | "approval" | "agent_done" | "error" | "watch_attention" | "watch_reminder" | "watch_terminal";
  /** What happened (short — the line the OS draws first). */
  title: string;
  /** `<会话名> · <detail>`, the same shape the phone's cards use. */
  body: string;
  /** Where a click lands, relative to this server (`/?session=<id>`). The phone's tap target is the
   *  same URL, so "open the session that notified me" has one owner. */
  open?: string | null;
  /** True when the card must WAIT for the operator (an approval) rather than fade on its own. */
  sticky?: boolean;
  at: number;
}

export interface TurnTrace {
  model?: string;
  provider?: string;
  effort?: string | null;
  mode?: string | null;
}

/** One step of a plan: ACP's own shape (`PlanEntry` in v1) and nothing more. There is no per-step
 *  note in the protocol, so we do not invent one — Studio keeps its remark at the plan level
 *  (`PlanSnapshot.explanation`), and so do we. */
export interface PlanItem {
  content: string;
  /** pending | in_progress | completed | cancelled — unknown values pass through (v2 reserves
   *  `_`-prefixed ones), because dropping what we do not understand shows a quietly wrong plan. */
  status: string;
  priority?: string;
}

/** The session's plan as the SERVER holds it.
 *
 *  Why the server and not the transcript: an ACP plan frame is a replace-semantics SNAPSHOT, and the
 *  agent's own todo state dies with its process — so a plan read from replayed frames can be empty
 *  or stale exactly when it matters (after a restart). The object below has a monotonic `revision`
 *  so a client can treat it as a cursor. */
export interface PlanSnapshot {
  sessionId: string;
  revision: number;
  items: PlanItem[];
  /** WHAT this piece of work is, in one action phrase (≤40 chars) — the slot a completion
   *  notification reads. A step list answers "how far", a remark answers "why it changed"; neither
   *  answers "what finished", which is the only question a phone card asks (issue #11). Written by
   *  the plan writer, carried as `undefined` when not given so a later `items`-only write keeps it. */
  title?: string | null;
  /** plan-level remark, Studio-style ("brief reason for the update or scope change"), ≤1000 chars */
  explanation?: string | null;
  /** who wrote it: a native ACP frame, the plan MCP tool, or the server's own turn lifecycle */
  source: "acp" | "mcp" | "server";
  /** set by the turn lifecycle when the run ended with unfinished steps */
  terminal?: string | null;
  updatedAt: number;
}

// ---- the built-in plan-hint wording ----
//
// It lives in `shared` because TWO sides need the same bytes: the server injects it
// (`session-manager.ts#planReminder`) and the settings page has to be able to SHOW the operator
// what "leave the box empty" actually sends. Keeping a prose copy on the web side would drift,
// and a settings screen that paraphrases the thing it configures is a control that lies.
//
// Three variants, because what is worth saying depends on the channel the agent really has:
//
//  - `INTRO` — no plan on the session yet. The moment the nudge matters most: an agent that has
//    not been told `update_plan` exists will reach for its own todo tool, which never reaches the
//    cockpit's card. Explicitly teaches the deferred-tool lookup, because the tool's own
//    description ("prefer this over any todo tool") is invisible until the model finds it.
//  - `ACTIVE` — a plan exists with steps still open, on an MCP-driven backend.
//  - `NATIVE` — a backend whose row opted into native plan frames: those frames are what feed the
//    card, so its own todo tool IS the right instrument and `update_plan` is not mentioned.
//
// The per-turn plan STATUS (which steps are still open) is NOT part of these strings — the server
// generates it from the card on every call, so an operator editing the hint text cannot make the
// prompt disagree with what the cockpit displays.

/** Injected when the session has no plan yet and the backend is MCP-driven. */
export const PLAN_GUIDANCE_INTRO = [
  "This session has an `update_plan` tool mounted on it (MCP server `studio_plan`), and the",
  "plan it holds is the one the operator sees — a todo list of your own is invisible there and",
  "dies with your process. For anything with more than one step, publish the steps with",
  "`update_plan` and update it as you go: mark a step completed only once its work is actually",
  "verified, and drop or cancel what you are no longer doing. If `update_plan` is not in your",
  "tool list it is deferred — search for `studio_plan update_plan` to find it, then call it by",
  "that exact name. On that first call also give a `title`: one short action phrase (≤40 chars)",
  "naming the job — it is the line the operator's completion notification shows, so the phone says",
  "what finished instead of just which conversation ended. A one-step request needs no plan.",
].join("\n");

/** Injected when the session HAS an open plan and the backend is MCP-driven. */
export const PLAN_GUIDANCE_ACTIVE = [
  "Carry on with it, and keep it updated with the `update_plan` tool as you go — that list is",
  "the ONLY one the cockpit shows the operator, so a built-in todo/checklist tool of yours will",
  "not be seen there. Mark a step completed once its work is actually verified, and drop or",
  "cancel what you are no longer doing. If you disagree with an item, change it rather than",
  "quietly skipping it. When the job is finished or abandoned, retire the card with",
  "`clear_plan` — do not leave a placeholder step just to close it; a later `update_plan`",
  "starts a fresh card.",
].join("\n");

/** Injected when the backend's row feeds the card from its OWN native plan frames. */
export const PLAN_GUIDANCE_NATIVE = [
  "Carry on with it, and keep it updated with your own plan/todo tool as you go: mark a step",
  "completed only once its work is actually verified, and drop or cancel what you are no",
  "longer doing. If you disagree with an item, change it rather than quietly skipping it.",
].join("\n");

/** The three built-ins with the case each one covers — so a surface can list them without
 *  inventing its own labels (and without a second copy of the prose). */
export const PLAN_GUIDANCE_VARIANTS: ReadonlyArray<{ id: string; when: string; text: string }> = [
  { id: "intro", when: "该会话还没有计划（最要紧的一刻：不告诉它，它就会用自己的 todo）", text: PLAN_GUIDANCE_INTRO },
  { id: "active", when: "已有未完成的计划，且 agent 是 MCP 驱动", text: PLAN_GUIDANCE_ACTIVE },
  { id: "native", when: "该后端的计划卡由它自己的原生计划帧喂（不用 update_plan）", text: PLAN_GUIDANCE_NATIVE },
];

// ---- WS envelope (browser -> server) ----
/** Media the operator attaches to a prompt. Images ride ACP as base64 blocks (that
 *  is the wire shape the protocol defines), text files are inlined as text with a
 *  header naming the file, links pass through as resource_link. Nothing is uploaded
 *  anywhere: an attachment is turned into a prompt block and nothing else. */
export type PromptAttachment =
  | { kind: "image"; mimeType: string; data: string; name?: string }
  | { kind: "text"; name: string; text: string }
  | { kind: "link"; uri: string; name?: string };

/** What the transcript remembers about an attachment (never the bytes: a 4MB
 *  base64 blob has no business in the message log). */
export interface AttachmentSummary {
  kind: PromptAttachment["kind"];
  name?: string;
  mimeType?: string;
}

export type ClientCommand =
  | { t: "resume"; lastSeq: Record<string, number>; watchCursor?: number }
  /** `steer: true` = 「忙时插话」: if a turn is still running, put this sentence INTO that running
   *  turn (Hermes' own steer, ACP `/steer <text>` → gateway `session.steer`) instead of cancelling
   *  and starting over — the agent adjusts while it works. Call mode sends every utterance this way
   *  (the operator speaking over the agent is steering it). On an idle session it is a plain prompt;
   *  when the running turn cannot be steered (attachments, a turn we did not submit, a non-gateway
   *  agent) the server falls back to cancel → wait-until-stopped → new turn. `interrupt` is the
   *  pre-0.55.0 name of the same intent and is still accepted as an alias. */
  | { t: "prompt"; sessionId: string; text: string; attachments?: PromptAttachment[]; steer?: boolean; interrupt?: boolean;
      /** Client-generated id for THIS prompt, echoed back on the `turn-start` it causes (issue #26).
       *  Without it a page can only guess whether its frame landed: a socket that dies without a FIN
       *  stays `OPEN` in JS, so `send()` returns true for a frame nobody received and the operator's
       *  words vanish with no error. With it, "the server started a turn for prompt X" is a fact. */
      pid?: string;
      /** The QUEUE row this prompt came from (issue #104). The same row can reach the wire twice — two
       *  drains in one frame storm, a retry after a dead socket — and row ids are stable across both
       *  copies, so the server can recognise the second delivery instead of running the words twice. */
      rowId?: string;
      /** 实时通话（live 档）把语音模型的请求改写后交给本会话 —— 这一行不是操作者说的，聊天记录里
       *  不能冒充成用户气泡（#148）。 */
      via?: "live-call" }
  | { t: "cancel"; sessionId: string }
  | { t: "set-mode"; sessionId: string; modeId: string }
  | { t: "set-config"; sessionId: string; configId: string; value: string | number | boolean }
  /** `fromReplay` = 这条帧是在重放对话框里的选择（新会话建立时那一轮），不是操作者刚点的切换：
   *  写回全局默认与用量计数都只认后者（见 session-manager 的 `#writeBackModelDefault`/`bumpModelUsage`）。 */
  | { t: "set-model"; sessionId: string; modelId: string; fromReplay?: boolean; scope?: ModelSwitchScope }
  | {
      t: "respond-permission";
      sessionId: string;
      requestId: string;
      decision: PermissionDecision;
      optionKind?: string; // kind of chosen option (allow_always etc.)
      signature?: string; // "<kind>:<toolCallTitle>" for always-allow memory
    }
  | { t: "respond-question"; sessionId: string; requestId: string; decision: QuestionDecision }
  /** ---- Agent工作流 2.0 ---- */
  | { t: "workflow-save-def"; def: WorkflowDefView }
  | { t: "workflow-delete-def"; defId: string }
  | { t: "workflow-start"; defId: string; input: string; cwd?: string; backend?: string;
      /** 复用新建会话输入区的选项：模型/权限模式/思考深度，透传到实例的唯一 agent 会话。 */
      setup?: { kind: "model" | "mode" | "config"; value: string; id?: string }[];
      /** 初始输入带的附件（图片/文本/链接），随首个节点 prompt 一起投递。 */
      attachments?: PromptAttachment[] }
  | { t: "workflow-gate-decide"; instanceId: string; nodeId: string; decision: "approve" | "reject"; mode?: GateRejectMode; comment?: string; decisionId: string }
  | { t: "workflow-continue"; instanceId: string }
  | { t: "workflow-cancel"; instanceId: string }
  | { t: "workflow-node-chat"; instanceId: string; nodeId: string; text: string };

/** Structured compaction phases (issue #179). A compaction run keeps ONE `id` across all phases;
 *  the page updates its single status row in place. `adopted` is true only on `completed`, and only
 *  after the session actually adopted the result. */
export type CompactionPhase = "started" | "waiting" | "fallback" | "completed" | "resumed" | "failed" | "cancelled";

/** Which mechanism is doing the work (issue #179). */
export type CompactionMethod = "native_inline" | "native_checkpoint" | "local_summary" | "prepared_summary";

/** What input the session kept when a compaction failed or was cancelled. */
export type CompactionRetained = "new_input" | "turn" | "tool_results";

/** Closed commit-status enum carried by the P4 attempt ledger (issue #192). */
export type CompactionCommitStatus = "committed" | "aborted" | "failed" | "blocked" | "skipped" | "unknown" | "other";

/** Closed attempt outcome (build11 G7): what happened to this attempt, distinct from phase timeline. */
export type CompactionOutcome = "pending" | "adopted" | "failed" | "skipped" | "aborted" | "cancelled";

/** Closed result classification (build11 G7): what result was adopted or seen (incl. stale/expired). */
export type CompactionResultKind = "native_inline" | "native_checkpoint" | "local_summary" | "prepared_summary" | "stale" | "none";

export const COMPACTION_OUTCOMES: readonly CompactionOutcome[] = [
  "pending", "adopted", "failed", "skipped", "aborted", "cancelled",
];

export const COMPACTION_RESULT_KINDS: readonly CompactionResultKind[] = [
  "native_inline", "native_checkpoint", "local_summary", "prepared_summary", "stale", "none",
];

/** Every attempt-ledger field added by issue #192 P4; null when an older producer omits it. */
export const COMPACTION_ATTEMPT_FIELDS = [
  "commitStatus", "failureClass", "auxProvider", "auxModel",
  "tokensBefore", "tokensAfter", "effectiveThreshold", "contextLimit",
  "summaryGenerationMs", "auxCallDurationMs", "commitMs", "queueWaitMs",
] as const;

/** Boundary-state fields added by build11 G6–G9; null when an older producer omits them. */
export const COMPACTION_BOUNDARY_FIELDS = [
  "turnId", "outcome", "resultKind", "fallbackExplanation",
] as const;

/** Every optional ledger/boundary field that a later frame merges forward instead of erasing. */
export const COMPACTION_STATUS_EXTRA_FIELDS = [
  ...COMPACTION_ATTEMPT_FIELDS, ...COMPACTION_BOUNDARY_FIELDS,
] as const;

export const COMPACTION_COMMIT_STATUSES: readonly CompactionCommitStatus[] = [
  "committed", "aborted", "failed", "blocked", "skipped", "unknown", "other",
];

/** The exact contract of `_meta.hermes.compaction` (issue #179 + P4 #192 + G6–G9 build11). No percentages, ever. */
export interface CompactionStatus {
  /** same run across every phase of one compaction */
  id: string;
  phase: CompactionPhase;
  method: CompactionMethod;
  /** why the method changed (fallback only), stable code or legacy text, null otherwise */
  fallbackReason: string | null;
  elapsedMs: number;
  /** true ONLY on `completed`, and only after the result was truly adopted */
  adopted: boolean;
  retained: CompactionRetained | null;
  /** whether the operator needs to retry (failed / cancelled); null when unknown */
  retryable: boolean | null;
  /** G6: the turn this compaction belongs to; prevents cross-turn status reuse */
  turnId?: string | null;
  /** G7: closed outcome (pending/adopted/failed/skipped/aborted/cancelled) */
  outcome?: CompactionOutcome | null;
  /** G7: closed adopted/result classification, including stale/expired results */
  resultKind?: CompactionResultKind | null;
  /** G9: fixed, content-free English explanation for fallbackReason; hosts may localize */
  fallbackExplanation?: string | null;
  /** P4 attempt ledger — stable enums / identifiers / non-negative ints only, never content */
  commitStatus: CompactionCommitStatus | null;
  failureClass: string | null;
  auxProvider: string | null;
  auxModel: string | null;
  tokensBefore: number | null;
  tokensAfter: number | null;
  effectiveThreshold: number | null;
  contextLimit: number | null;
  summaryGenerationMs: number | null;
  auxCallDurationMs: number | null;
  commitMs: number | null;
  queueWaitMs: number | null;
}

/** Fill absent P4 fields with null and preserve an explicit 0 (a real duration). */
export function normalizeCompactionAttempt(c: Partial<CompactionStatus>): Pick<CompactionStatus, typeof COMPACTION_ATTEMPT_FIELDS[number]> {
  const out = {} as Record<string, unknown>;
  for (const key of COMPACTION_ATTEMPT_FIELDS) {
    const v = c[key];
    out[key] = v === undefined ? null : v;
  }
  return out as Pick<CompactionStatus, typeof COMPACTION_ATTEMPT_FIELDS[number]>;
}

/** One retained compaction status, as re-sent in the `sessions` snapshot on attach. */
export interface CompactionStatusEntry {
  id: string;
  /** the sentence the agent's status carrier carried (kept for title/debug; the page composes
   *  its own phase copy from the structured fields) */
  text: string;
  statusKind?: string;
  compaction: CompactionStatus;
}

/** Monotonic order of one compaction run's phases (issue #180 E). A replayed or out-of-order
 *  frame with a LOWER rank must never overwrite a row that has already advanced. `failed`,
 *  `cancelled` and `completed` share the terminal rank: a terminal failure/cancellation is
 *  final, an ADOPTED completion is final success, but an UNADOPTED completion may still be
 *  replaced by a real failure/cancellation for the same id. */
export const COMPACTION_PHASE_RANK: Record<CompactionPhase, number> = {
  started: 0,
  waiting: 1,
  fallback: 2,
  completed: 3,
  failed: 3,
  cancelled: 3,
  resumed: 4,
};

/**
 * Merge an incoming compaction frame into the existing status for the same operation id
 * (issue #180 E). Returns the merged status, or `null` when the frame is stale / replayed /
 * out-of-order and must be ignored (no regression, no duplicate notice).
 *
 * Rules:
 *  - phase rank never decreases; a terminal `failed`/`cancelled` is final and cannot switch to
 *    another phase (including `resumed`); `resumed` can only follow `completed` or `resumed`;
 *  - adoption is confirmed ONLY by `completed` with `adopted=true`; a lone `resumed` frame with
 *    `adopted=false` is not an adoption event. A `resumed` frame (or snapshot entry — the server
 *    already normalizes live wire frames and merges snapshots) with `adopted=true` carries a
 *    previously confirmed adoption and is kept;
 *  - once adoption was independently confirmed, later frames retain it (never downgraded);
 *  - an ADOPTED `completed` is final success; an UNADOPTED `completed` is not final — a failure
 *    or cancellation for the same id is allowed to replace it (the task did not take the result);
 *  - elapsedMs is monotonic for the lifecycle: same-phase or later frames never regress it.
 */
export function mergeCompactionStatus(
  prev: CompactionStatus | null | undefined,
  next: CompactionStatus,
): CompactionStatus | null {
  const carryAttemptFields = (): Pick<CompactionStatus, typeof COMPACTION_STATUS_EXTRA_FIELDS[number]> => {
    const out = {} as Record<string, unknown>;
    for (const key of COMPACTION_STATUS_EXTRA_FIELDS) {
      const nv = next[key];
      let carried: unknown = nv === undefined || nv === null ? (prev?.[key] ?? null) : nv;
      // G7: a later resumed/waiting frame may legitimately carry the producer's "pending/none"
      // defaults. Never let those erase an already-known outcome/result (e.g. adopted native
      // checkpoint); a concrete later value (failed/cancelled/stale) still wins.
      if (key === "outcome" && (nv === undefined || nv === null || nv === "pending")
        && prev?.outcome && prev.outcome !== "pending") carried = prev.outcome;
      if (key === "resultKind" && (nv === undefined || nv === null || nv === "none")
        && prev?.resultKind && prev.resultKind !== "none") carried = prev.resultKind;
      out[key] = carried;
    }
    return out as Pick<CompactionStatus, typeof COMPACTION_STATUS_EXTRA_FIELDS[number]>;
  };
  // The server normalizes live wire frames to `adopted=true` only on `completed`, but a snapshot
  // re-sends its already-merged entry, so a `resumed` row may legitimately arrive adopted=true.
  const trustedAdoption = (next.phase === "completed" || next.phase === "resumed") && next.adopted === true;
  if (!prev) return { ...next, ...carryAttemptFields(), adopted: trustedAdoption };
  const prevAdopted = prev.adopted === true;
  const prevFinalSuccess = prev.phase === "completed" && prevAdopted;
  const prevUnadoptedCompleted = prev.phase === "completed" && !prevAdopted;
  const terminalFailure = prev.phase === "failed" || prev.phase === "cancelled";
  if (terminalFailure && next.phase !== prev.phase) return null;
  // Adopted completion is final success; an unadopted completion may still turn into a real
  // failure/cancellation for the same id (see the "not final" note above).
  if (prevFinalSuccess && next.phase !== "completed" && next.phase !== "resumed") return null;
  const elapsedMs = Math.max(prev.elapsedMs, next.elapsedMs);
  if (prevUnadoptedCompleted && (next.phase === "failed" || next.phase === "cancelled")) {
    return { ...next, ...carryAttemptFields(), elapsedMs, adopted: false };
  }
  const prevRank = COMPACTION_PHASE_RANK[prev.phase];
  const nextRank = COMPACTION_PHASE_RANK[next.phase];
  if (nextRank < prevRank) return null;
  const adopted = prevAdopted || trustedAdoption;
  return { ...next, ...carryAttemptFields(), adopted, elapsedMs };
}

/** 一条记忆召回条目 —— `note` 行 `payload.items` 的元素（issue #37）。
 *
 *  「recalled 8 memories」只说记忆被用上了，没说用上的是哪几条，于是「召回错了/召回旧了」和
 *  「召回得好」在屏幕上长得一模一样。条目由 provider 侧截断（200 字符/条、6K/轮），server 再按
 *  自己的上限（20 条 / 300 字符）限一次，因为这条数据来自 agent 进程并且要落库。
 */
export interface StatusNoteItem {
  text: string;
  tags?: string[];
  type?: string;
}

export interface StoredMessage {
  seq: number; // monotonic per session — reconnect dedup anchor
  sessionId: string;
  /** `note` = a 「状态行」 that is not a message: 「recalled 8 memories」 / 「compacting」 / a warning.
   *  Deliberately a transcript row (not a separate table): its position IS the seq — after the
   *  operator's sentence, before the reply — and the page already orders, pages and replays by seq.
   *  `meta` stays what it was: a line the HOST says (a rejected send), never persisted.
   *  `approval` = an approval request as a transcript row (it asks a question, then carries the
   *  decision), and `project-skills` = the agent reporting that this repo ships skills it is NOT
   *  loading. Both are DUrable on purpose: a modal that vanishes leaves no record of what was
   *  asked or what was answered. `turn-usage` = one turn's token bill (issue #70): it is written at
   *  turn-end, so it sits at the TAIL of the reply it bills, and it is persisted because a reload
   *  must show the same numbers instead of losing the one part of the turn the agent will never
   *  re-send. `voice` = a line said during a live voice call, written down at hang-up so the
   *  conversation stays in the session's transcript (payload `{ role: "user" | "assistant", text }`). */
  kind: "user" | "agent" | "thought" | "tool" | "plan" | "meta" | "note" | "approval" | "question" | "project-skills" | "turn-usage" | "voice";
  payload: unknown; // raw ACP content/update fragment (kept lossless)
  toolCallId?: string; // set for kind=tool; upsert key
  createdAt: number;
  /** 这一行属于哪一轮（`messages.turn_id`）。库里一直有这一列，现在随消息下发给页面：实时通话的
   *  字幕要按轮次归组（#148），而 `voice` 行是在轮次之外、由服务端按说话时刻补的归属。旧行没有
   *  这个字段（undefined），渲染按「未归属」处理。 */
  turnId?: number;
}

export type {
  VoiceModelFamily,
  VoiceOption,
  VoiceModelOption,
  VoiceStack,
  VoiceStackId,
} from "./voice-models.js";
export {
  VOICE_ASR_MODELS,
  VOICE_ASR_BATCH_MODELS,
  VOICE_TTS_MODELS,
  VOICE_LIVE_MODELS,
  VOICE_STACKS,
  VOICE_LEGACY_DEFAULTS,
  voiceStack,
  matchVoiceStack,
  voicesOf,
} from "./voice-models.js";

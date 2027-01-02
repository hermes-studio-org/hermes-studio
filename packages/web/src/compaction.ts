// Structured compaction copy (issue #179 §4.5 / §5 Studio UI acceptance).
//
// The page composes the sentence from the STRUCTURED fields rather than trusting the carrier's free
// text: the operator must see the same facts for native and traditional compression — what method
// started, what the turn is waiting for and for how long, why the method fell back and to which
// one, completion ONLY when the result was adopted, resumption only when execution really resumed,
// and on failure/cancellation whether the task stopped, what input is retained and what to retry.
// No percentages are ever derived here: elapsed time and durations are the only numbers.
import type { CompactionCommitStatus, CompactionMethod, CompactionRetained, CompactionStatus } from "../../shared/src/index";

/** Human duration (seconds → 1 分 12 秒). Never a percentage, never a countdown. */
export function formatCompactionDuration(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分`;
}

/** Compact duration for attempt-ledger milliseconds (sub-second stays readable). */
export function formatCompactionSpan(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "未说明";
  const rounded = Math.round(ms);
  if (rounded < 1000) return `${rounded} 毫秒`;
  if (rounded % 1000 === 0) return `${rounded / 1000} 秒`;
  return `${(rounded / 1000).toFixed(1)} 秒`;
}

function formatTokens(n: number): string {
  return Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "未说明";
}

/** Stable fallback codes → readable Chinese. Raw codes never reach the user. */
export const COMPACTION_FALLBACK_REASON_LABEL: Record<string, string> = {
  unsupported: "当前模型或路由不支持原生压缩",
  rejected: "服务端拒绝了原生压缩请求",
  timeout: "原生压缩超时",
  empty_checkpoint: "原生压缩未返回检查点",
  too_large: "请求超出模型窗口",
  unknown_reserve: "无法确定输出预留",
  unknown_window: "无法确定模型上下文窗口",
  route_changed: "模型或路由已切换",
  stale: "压缩结果已过期",
  error: "原生压缩失败",
  wait_timeout: "等待压缩超时",
  context_timeout: "压缩超时",
  checkpoint_timeout: "原生 checkpoint 超时",
  no_progress: "压缩没有进展",
  overflow: "上下文已溢出",
  budget_exhausted: "压缩预算已用尽",
  provider_error: "压缩服务返回错误",
  unsupported_model: "当前模型不支持原生压缩",
  native_unavailable: "原生压缩不可用",
  summary_failed: "本地摘要生成失败",
};

/** Readable explanation for a fallback reason; unknown stable codes become generic copy. */
export function compactionFallbackReasonLabel(reason: string | null | undefined): string {
  const raw = (reason ?? "").trim();
  if (!raw) return "未说明";
  const key = raw.toLowerCase().replace(/[-\s]+/g, "_");
  if (COMPACTION_FALLBACK_REASON_LABEL[key]) return COMPACTION_FALLBACK_REASON_LABEL[key];
  // Legacy/malformed producers may carry an already-Chinese sentence; keep that. Any non-Chinese
  // prose or bare code is never echoed raw — stable codes are mapped above, the rest is generic.
  if (/[\u3400-\u9fff]/.test(raw)) return raw;
  return "原生压缩不可用";
}

const FAILURE_CLASS_LABEL: Record<string, string> = {
  none: "",
  would_grow: "压缩后反而变大",
  no_progress: "压缩没有进展",
  empty_transcript: "对话为空",
  attempt_superseded: "已被新的压缩取代",
  snapshot_stale: "压缩结果已过期",
  commit_fence_cancelled: "提交被取消",
  stall_interrupted: "流停滞中断",
  session_ownership_lost: "会话归属已丢失",
  summary_model_benched: "摘要模型被暂停",
  summary_server_failure: "摘要服务返回错误",
  timeout: "压缩超时",
  exception: "压缩过程异常",
  rollback: "提交后回滚",
};

/** Readable failure-class explanation; unknown classes stay generic rather than leaking codes. */
export function compactionFailureClassLabel(failureClass: string | null | undefined): string {
  const raw = (failureClass ?? "").trim();
  if (!raw || raw === "none") return "";
  const key = raw.toLowerCase();
  if (FAILURE_CLASS_LABEL[key]) return FAILURE_CLASS_LABEL[key];
  if (key.startsWith("blocked:")) return "压缩被前置条件阻塞";
  if (key.startsWith("exception:")) return "压缩过程异常";
  if (key.startsWith("rollback:")) return "提交后回滚";
  return "其他原因";
}

const COMMIT_STATUS_LABEL: Record<CompactionCommitStatus, string> = {
  committed: "已提交",
  aborted: "已中止",
  failed: "提交失败",
  blocked: "提交被阻塞",
  skipped: "已跳过",
  unknown: "提交状态未说明",
  other: "其他结局",
};

const OUTCOME_LABEL: Record<NonNullable<CompactionStatus["outcome"]>, string> = {
  pending: "进行中",
  adopted: "已采纳",
  failed: "已失败",
  skipped: "已跳过",
  aborted: "已中止",
  cancelled: "已取消",
};

const RESULT_KIND_LABEL: Record<NonNullable<CompactionStatus["resultKind"]>, string> = {
  native_inline: "原生内联",
  native_checkpoint: "原生检查点",
  local_summary: "本地摘要",
  prepared_summary: "后台准备摘要",
  stale: "过期结果",
  none: "无",
};

/** G7: what this attempt actually adopted / yielded (distinguishes stale prepared results). */
export function compactionResultKindLabel(kind: CompactionStatus["resultKind"]): string {
  return kind ? (RESULT_KIND_LABEL[kind] ?? "未说明") : "";
}

export function compactionOutcomeLabel(outcome: CompactionStatus["outcome"]): string {
  return outcome ? (OUTCOME_LABEL[outcome] ?? "未说明") : "";
}

export function compactionCommitStatusLabel(status: CompactionCommitStatus | null | undefined): string {
  return status ? (COMMIT_STATUS_LABEL[status] ?? "提交状态未说明") : "";
}

/** Name of the mechanism doing the work, said in full on start/fallback. */
export const COMPACTION_METHOD_LABEL: Record<CompactionMethod, string> = {
  native_inline: "原生 inline 压缩",
  native_checkpoint: "原生 checkpoint 压缩",
  local_summary: "本地摘要",
  prepared_summary: "后台准备摘要",
};

/** What the turn is actually waiting for while in `waiting`. */
const WAIT_FOR: Record<CompactionMethod, string> = {
  native_inline: "原生 inline 压缩",
  native_checkpoint: "原生 checkpoint",
  local_summary: "本地摘要生成",
  prepared_summary: "后台准备摘要提交",
};

const RETAINED: Record<CompactionRetained | "unknown", string> = {
  new_input: "新输入已保留",
  turn: "当前回合已保留",
  tool_results: "工具结果已保留",
  unknown: "保留的输入未说明",
};

/** Explicit retry guidance: never a bare boolean. A non-retryable failure says so plainly and
 *  never contradicts itself by also instructing a manual retry (issue #180 E). The reason is
 *  phase-aware: a cancelled run is not a model/context-window settings problem (review r2 #4). */
function retryText(retryable: boolean | null, phase: "failed" | "cancelled"): string {
  if (retryable === true) return "需要你重试：请重新发送这条消息";
  if (retryable === false) {
    return phase === "cancelled"
      ? "不可重试：未自动继续"
      : "不可重试：请检查模型与上下文窗口设置";
  }
  return "是否可重试未说明";
}

/** Machine-stable reason/outcome key for aggregation and data attributes (never rendered raw). */
export function compactionReasonCode(c: CompactionStatus): string {
  const fallback = (c.fallbackReason ?? "").trim();
  if (fallback) {
    const normalized = fallback.toLowerCase().replace(/[-\s]+/g, "_");
    return COMPACTION_FALLBACK_REASON_LABEL[normalized] ? normalized : fallback;
  }
  const failure = (c.failureClass ?? "").trim();
  if (failure && failure !== "none") return failure;
  return c.commitStatus || c.phase;
}

/**
 * Aggregate attempt outcomes by the same stable reason key that is exposed as
 * `data-reason-code` (fallback code › failure class › commit status › phase). Operations can build
 * "why does this session take the slow path" counts without reading any message content.
 */
export function aggregateCompactionReasons(statuses: Array<Pick<CompactionStatus, "fallbackReason" | "failureClass" | "commitStatus" | "phase">>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const s of statuses) {
    const code = compactionReasonCode(s as CompactionStatus);
    counts[code] = (counts[code] ?? 0) + 1;
  }
  return counts;
}

/**
 * Second line for the P4 attempt ledger (#192): commit status / failure cause / aux route / token
 * deltas / threshold / durations. Returns null when the producer supplied none of the fields, so
 * older agents render exactly the row they rendered before.
 */
export function compactionMetaLine(c: CompactionStatus): string | null {
  const parts: string[] = [];
  const source = c.resultKind && c.resultKind !== "none" ? compactionResultKindLabel(c.resultKind) : "";
  if (source) parts.push(`来源：${source}`);
  const commit = compactionCommitStatusLabel(c.commitStatus);
  const outcome = c.outcome;
  if (outcome && outcome !== "pending" && outcome !== "adopted") {
    const outcomeLabel = compactionOutcomeLabel(outcome);
    // Do not repeat the same word twice (outcome=aborted + commitStatus=aborted); outcome still
    // adds information when it differs (e.g. stale prepared result: 已取消 vs 已中止).
    if (outcomeLabel && outcomeLabel !== commit) parts.push(`结局：${outcomeLabel}`);
  }
  const failure = compactionFailureClassLabel(c.failureClass);
  if (commit) parts.push(failure ? `${commit} · 原因：${failure}` : commit);
  else if (failure) parts.push(`原因：${failure}`);
  if (c.auxProvider || c.auxModel) {
    parts.push(`辅助 ${[c.auxProvider, c.auxModel].filter(Boolean).join("/")}`);
  }
  if (c.tokensBefore != null || c.tokensAfter != null) {
    const before = c.tokensBefore == null ? "未说明" : formatTokens(c.tokensBefore);
    const after = c.tokensAfter == null ? "未说明" : formatTokens(c.tokensAfter);
    parts.push(`上下文 ${before} → ${after}`);
  }
  if (c.effectiveThreshold != null) parts.push(`阈值 ${formatTokens(c.effectiveThreshold)}`);
  if (c.contextLimit != null) parts.push(`窗口 ${formatTokens(c.contextLimit)}`);
  if (c.summaryGenerationMs != null) parts.push(`摘要 ${formatCompactionSpan(c.summaryGenerationMs)}`);
  if (c.auxCallDurationMs != null) parts.push(`辅助调用 ${formatCompactionSpan(c.auxCallDurationMs)}`);
  if (c.commitMs != null) parts.push(`提交 ${formatCompactionSpan(c.commitMs)}`);
  if (c.queueWaitMs != null) parts.push(`排队 ${formatCompactionSpan(c.queueWaitMs)}`);
  return parts.length ? parts.join(" · ") : null;
}

/**
 * The one visible sentence for a compaction status.
 *
 * `elapsedNowMs` lets a `waiting` row tick between server frames (elapsedMs + time since arrival).
 * Terminal phases always render the producer-reported total, so a stale row cannot invent progress.
 */
export function compactionStatusLine(c: CompactionStatus, elapsedNowMs?: number): string {
  const label = COMPACTION_METHOD_LABEL[c.method] ?? c.method;
  switch (c.phase) {
    case "started":
      return `已开始：${label}`;
    case "waiting": {
      const ms = elapsedNowMs === undefined ? c.elapsedMs : Math.max(c.elapsedMs, elapsedNowMs);
      return `回合等待${WAIT_FOR[c.method] ?? label} · 已等待 ${formatCompactionDuration(ms)}`;
    }
    case "fallback": {
      const reason = compactionFallbackReasonLabel(c.fallbackReason);
      return `已回退到${label} · 原因：${reason}`;
    }
    case "completed":
      // Completion is claimed ONLY for an adopted result. A finished-but-unadopted frame must not
      // read as success — the session did not take the result, so it is not done.
      return c.adopted
        ? `压缩完成并已采纳（${label}）· 总耗时 ${formatCompactionDuration(c.elapsedMs)}`
        : `压缩结果未被采纳，上下文未变化（${label}）· 耗时 ${formatCompactionDuration(c.elapsedMs)}`;
    case "resumed":
      // A resumed frame alone is NOT an adoption event (issue #180 E): say adoption only when a
      // confirmed `completed`/`adopted=true` was retained for this operation id.
      return c.adopted
        ? `已恢复执行（${label} 已采纳）`
        : `已恢复执行（${label}）`;
    case "failed":
      if (c.fallbackReason === "wait_timeout") {
        return `等待压缩超时，新消息已保存（${label}）· 可稍后手动重试`;
      }
      return `压缩失败，任务已停止（${label}）· ${RETAINED[c.retained ?? "unknown"]} · ${retryText(c.retryable, "failed")}`;
    case "cancelled":
      if (c.fallbackReason === "wait_timeout") {
        return `等待压缩超时，新消息已保存（${label}）· 可稍后手动重试`;
      }
      return `压缩已取消，任务已停止（${label}）· ${RETAINED[c.retained ?? "unknown"]} · ${retryText(c.retryable, "cancelled")}`;
    default:
      return label;
  }
}

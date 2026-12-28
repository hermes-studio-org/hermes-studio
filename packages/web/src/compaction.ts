// Structured compaction copy (issue #179 §4.5 / §5 Studio UI acceptance).
//
// The page composes the sentence from the STRUCTURED fields rather than trusting the carrier's free
// text: the operator must see the same facts for native and traditional compression — what method
// started, what the turn is waiting for and for how long, why the method fell back and to which
// one, completion ONLY when the result was adopted, resumption only when execution really resumed,
// and on failure/cancellation whether the task stopped, what input is retained and what to retry.
// No percentages are ever derived here: elapsed time and durations are the only numbers.
import type { CompactionMethod, CompactionRetained, CompactionStatus } from "../../shared/src/index";

/** Human duration (seconds → 1 分 12 秒). Never a percentage, never a countdown. */
export function formatCompactionDuration(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分`;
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
      ? "不可重试：本次压缩已取消，未自动继续"
      : "不可重试：请检查模型与上下文窗口设置";
  }
  return "是否可重试未说明";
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
      const reason = (c.fallbackReason ?? "").trim() || "未说明";
      return `已回退到${label} · 原因：${reason}`;
    }
    case "completed":
      // Completion is claimed ONLY for an adopted result. A finished-but-unadopted frame must not
      // read as success — the session did not take the result, so it is not done.
      return c.adopted
        ? `压缩完成并已采纳（${label}）· 总耗时 ${formatCompactionDuration(c.elapsedMs)}`
        : `压缩结果未被采纳（${label}）· 耗时 ${formatCompactionDuration(c.elapsedMs)}`;
    case "resumed":
      // A resumed frame alone is NOT an adoption event (issue #180 E): say adoption only when a
      // confirmed `completed`/`adopted=true` was retained for this operation id.
      return c.adopted
        ? `已恢复执行（${label} 已采纳）`
        : `已恢复执行（${label}）`;
    case "failed":
      return `压缩失败，任务已停止（${label}）· ${RETAINED[c.retained ?? "unknown"]} · ${retryText(c.retryable, "failed")}`;
    case "cancelled":
      return `压缩已取消，任务已停止（${label}）· ${RETAINED[c.retained ?? "unknown"]} · ${retryText(c.retryable, "cancelled")}`;
    default:
      return label;
  }
}

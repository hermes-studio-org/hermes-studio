import type { SessionGoal } from "../../shared/src/index";

/** The six operator-facing states of a native Hermes goal (issue #186). */
export type GoalPhase = "running" | "waiting" | "needs_user" | "paused" | "budget" | "done";

export const GOAL_PHASE_LABEL: Record<GoalPhase, string> = {
  running: "推进中",
  waiting: "等待外部",
  needs_user: "需要你处理",
  paused: "已暂停",
  budget: "预算耗尽",
  done: "已完成",
};

const BUDGET_PREFIX = "turn budget exhausted";
const NEEDS_USER_PREFIX = "waiting on you: ";

export function goalPhaseOf(goal: SessionGoal): GoalPhase {
  if (goal.status === "done" || goal.status === "cleared") return "done";
  if (goal.status === "active") return goal.waitBarrier ? "waiting" : "running";
  const reason = goal.pausedReason ?? "";
  if (reason.startsWith(BUDGET_PREFIX)) return "budget";
  if (goal.waitBarrier) return "waiting";
  if (reason.startsWith(NEEDS_USER_PREFIX)) return "needs_user";
  return "paused";
}

/** Why the goal is in this state, in the operator's words (not a raw token). */
export function goalReasonOf(goal: SessionGoal, phase: GoalPhase): string {
  const raw = (goal.pausedReason ?? "").trim();
  if (phase === "needs_user") return raw.slice(NEEDS_USER_PREFIX.length).trim() || raw;
  if (phase === "waiting") {
    const b = goal.waitBarrier;
    const barrier = !b ? ""
      : b.type === "until" ? `等待至 ${new Date((b.untilAt ?? 0) * 1000).toLocaleString("zh-CN", { hour12: false })}`
      : b.type === "session" ? `等待会话 ${String(b.target ?? "")}`
      : `等待进程 ${String(b.target ?? "")}`;
    return [barrier, b?.reason, goal.lastReason].map((s) => (s ?? "").trim()).filter(Boolean).join(" · ");
  }
  if (phase === "budget") return raw || "回合预算用尽";
  if (phase === "paused") return raw && raw !== "user-paused" ? raw : "已暂停（或由你中断）";
  return goal.lastReason ?? "";
}

/** What happens next from this state, without making the operator guess. */
export function goalNextStepOf(phase: GoalPhase): string {
  switch (phase) {
    case "running": return "会自动推进，达到验收条件后完成";
    case "waiting": return "外部任务结束后会自动继续；也可取消等待";
    case "needs_user": return "处理阻塞后点「继续」";
    case "paused": return "点「继续」恢复自动推进";
    case "budget": return "点「继续」追加回合";
    case "done": return "";
  }
}

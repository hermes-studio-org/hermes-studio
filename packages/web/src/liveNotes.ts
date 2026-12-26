// 实时通话里发给前台语音模型的「静默状态注记」（`<system>…</system>` user 项，不念、不触发回复）。
//
// #152 根因：人设里写着「With no note, say it is still working」，而「没有注记」既可能是
// 「任务在跑、还没到第一条进度注记（12s 节奏）」，也可能是「模型漏了委托、压根没任务」。
// 后者时前台只能照人设谎报「还在跑」。现在每种状态都有明确的注记：
//   · 接通（尚无人委托）→ liveIdleNote  ：「没有在跑的任务」
//   · 刚交出委托         → liveStartNote ：「已开始跑，尚未完成」（不再依赖 12s 空窗期的人设兜底）
//   · 跑了 ≥12s          → liveProgressNote（带当前步骤）
//   · 任务完成 / 回推念完 → liveFinishedNote：「已完成，现在没有任务在跑」
//   · 用户取消 / cancel_hermes → liveCancelledNote
// 人设同步改成：最新注记说没有任务 → 如实说还没开始，不许说在跑；注记永远不是结果。
// 单独成模块是为了离开浏览器就能被单测验（scripts/qa/live-status-notes.mts）。

/** 接通时 / 尚无委托：本通话没有任务在跑（只描述本通话，不代表别的会话/任务）。 */
export const liveIdleNote = (): string =>
  "Status note (do not read out): THIS CALL has not started any task yet; no background task is running for this call and no task has been started by this call. This note only describes work started by this call and says nothing about tasks started elsewhere or in other Studio sessions. If the user asks about work in this call, say honestly that you have not started it yet and ask whether to start it. If the user asks about other sessions, other tasks, or background work not started by this call, delegate the check to Hermes with ask_hermes instead of answering from this note. Never claim work is in progress and never say it is still working.";

/** 刚把请求交给 Studio 会话：本通话的任务确实开始跑了，尚未完成。 */
export const liveStartNote = (): string =>
  "Status note (do not read out): THIS CALL has started working on the user's request; nothing is finished yet. This note only describes this call's task and says nothing about tasks in other sessions. If the user asks how this call's task is going, say in one sentence that it is still working. A status note is never a result.";

/** 本通话的任务仍在跑（每 12s 节流一条，可带当前步骤）。 */
export const liveProgressNote = (step?: string | null): string =>
  `Status note (do not read out): THIS CALL's task is still running; nothing is finished yet. This note only describes this call's task and says nothing about tasks in other sessions. If the user asks how this call's task is going, say in one sentence that it is still working.${step ? ` Current step: ${step}.` : ""} A status note is never a result.`;

/** 本通话的结果已交给前台念出：本通话任务结束，没有任务在跑；别的会话不在此说明范围。 */
export const liveFinishedNote = (): string =>
  "Status note (do not read out): THIS CALL's task is finished and its result is being said to the user now; the full text is in the chat. No background task is running now in this call. This note says nothing about tasks in other sessions.";

/** 本通话的任务被取消（cancel_hermes）：本通话没有任务在跑；别的会话不在此说明范围。 */
export const liveCancelledNote = (): string =>
  "Status note (do not read out): THIS CALL's task was cancelled; nothing is running now in this call. This note says nothing about tasks in other sessions. If the user asks how this call's task is going, say it was cancelled.";

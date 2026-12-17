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

/** 接通时 / 尚无委托：没有任何后台任务在跑。 */
export const liveIdleNote = (): string =>
  "Status note (do not read out): no background task is running right now; no task has been started yet. If the user asks how it is going, say honestly that nothing is running yet and ask whether to start it. Never claim work is in progress and never say it is still working.";

/** 刚把请求交给 Studio 会话：任务确实开始跑了，尚未完成。 */
export const liveStartNote = (): string =>
  "Status note (do not read out): Hermes has started working on the user's request; nothing is finished yet. If the user asks how it is going, say in one sentence that it is still working. A status note is never a result.";

/** 任务仍在跑（每 12s 节流一条，可带当前步骤）。 */
export const liveProgressNote = (step?: string | null): string =>
  `Status note (do not read out): Hermes is still working on the user's request; nothing is finished yet. If the user asks how it is going, say in one sentence that it is still working.${step ? ` Current step: ${step}.` : ""} A status note is never a result.`;

/** 结果已交给前台念出：任务结束，没有任务在跑。 */
export const liveFinishedNote = (): string =>
  "Status note (do not read out): the task is finished and its result is being said to the user now; the full text is in the chat. No background task is running now.";

/** 任务被取消（cancel_hermes）：没有任务在跑。 */
export const liveCancelledNote = (): string =>
  "Status note (do not read out): the task was cancelled; nothing is running now. If the user asks how it is going, say it was cancelled.";

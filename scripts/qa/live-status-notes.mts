// #152：实时通话「没注记就说还在跑」谎报回归守卫。
//   · 人设不再把「没有注记」当作「任务在跑」，反而要求如实说还没开始；官方 guardrail 补回；
//   · 每种状态都有显式静默注记：接通(空闲)/刚委托(已开始)/进度(带步骤)/完成/取消；
//   · 「空闲注记」明确禁止说还在跑；「开始注记」才允许说还在跑。
//   npx tsx scripts/qa/live-status-notes.mts
import { LIVE_PERSONA } from "../../packages/server/src/realtime.ts";
import {
  liveCancelledNote, liveFinishedNote, liveIdleNote, liveProgressNote, liveStartNote,
} from "../../packages/web/src/liveNotes.ts";

let pass = 0;
const fails: string[] = [];
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fails.push(name); console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

// ① 人设：旧的那句已不存在
check("persona drops 「With no note, say it is still working」",
  !/With no note, say it is still working/i.test(LIVE_PERSONA));
check("persona forbids saying it is still working when there is no status note",
  /With no status note at all, nothing has been started/i.test(LIVE_PERSONA)
  && /never say it is still working/i.test(LIVE_PERSONA));
check("persona: when the note says nothing is running, say so and ask whether to start",
  /this call has nothing running \(or no task has been started in this call\), say honestly that nothing is running yet and ask whether to start it/i.test(LIVE_PERSONA)
  && /never claim work is in progress/i.test(LIVE_PERSONA));
// ② 官方 guardrails 补回（之前被截掉）
check("guardrail restored: a status note is never a result",
  /A status note is never a result: say what is happening now, never that a part is done/i.test(LIVE_PERSONA));
check("guardrail restored: once finished, say so and give its result",
  /Once a note says the task is finished, say so and give its result/i.test(LIVE_PERSONA));
check("guardrail restored: never guess a result", /Never guess a result\./.test(LIVE_PERSONA));
check("persona still keeps the one-voice / delegation rules untouched",
  /One-voice policy/.test(LIVE_PERSONA) && /Never hand a status question/i.test(LIVE_PERSONA)
  && /Result policy/.test(LIVE_PERSONA));
check("persona scopes status notes to THIS call and delegates outside-session checks",
  /describe ONLY the task started by THIS voice call/i.test(LIVE_PERSONA)
  && /say nothing about tasks, background work, or sessions outside this call/i.test(LIVE_PERSONA)
  && /other sessions, other tasks, or background work not started by this call/i.test(LIVE_PERSONA)
  && /delegate the check to Hermes with ask_hermes/i.test(LIVE_PERSONA));
check("persona allows the long-answer wrap-up exception under Result policy",
  /if a system note says the opening was already spoken and asks you to summarize the remaining part/i.test(LIVE_PERSONA)
  && /at most two short sentences/i.test(LIVE_PERSONA) && /pointer sentence/i.test(LIVE_PERSONA));

// ③ 状态注记：空闲 ≠ 在跑
const idle = liveIdleNote();
const start = liveStartNote();
const progress = liveProgressNote("running pytest");
const finished = liveFinishedNote();
const cancelled = liveCancelledNote();
check("idle note says no task is running && no task started",
  /no background task is running/i.test(idle) && /no task has been started/i.test(idle), idle);
check("idle note forbids claiming work is in progress / still working",
  /Never claim work is in progress/i.test(idle) && /never say it is still working/i.test(idle), idle);
check("start note says Hermes has started && nothing finished yet",
  /started working/i.test(start) && /nothing is finished yet/i.test(start) && /still working/i.test(start), start);
check("start note marks a status note as not a result", /never a result/i.test(start), start);
check("progress note carries the current step and says nothing finished",
  /still working/i.test(progress) && progress.includes("Current step: running pytest") && /nothing is finished yet/i.test(progress), progress);
check("progress note without a step still reads cleanly",
  liveProgressNote() === liveProgressNote(null) && !/Current step/.test(liveProgressNote(null)));
check("finished note says task finished + no background task is running now",
  /task is finished/i.test(finished) && /No background task is running now/i.test(finished), finished);
check("cancelled note says cancelled + nothing running",
  /cancelled/i.test(cancelled) && /nothing is running now/i.test(cancelled), cancelled);
check("every status note is explicitly scoped to THIS call, not other sessions",
  [idle, start, progress, finished, cancelled].every((t) => /THIS CALL/i.test(t) && /other (?:Studio )?sessions/i.test(t)),
  "notes must not claim anything about tasks outside this call");
check("idle note tells the model to delegate questions about other sessions/tasks",
  /delegate the check to Hermes with ask_hermes/i.test(idle) && /other sessions, other tasks, or background work not started by this call/i.test(idle), idle);
check("all notes are marked do-not-read-out and are distinct",
  [idle, start, progress, finished, cancelled].every((t) => t.includes("do not read out"))
  && new Set([idle, start, progress, finished, cancelled]).size === 5);

console.log(`\n${fails.length ? "FAIL" : "GREEN"} — ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);

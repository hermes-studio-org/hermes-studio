// 逐句表情：表情切换节流的纯函数单测（受控时钟，不真等）。
//
// 目标「丰富但不抽搐」：
//   1. 最短保持 MIN_HOLD_MS：一句情绪上脸后，短时间内不让另一句把它顶掉
//      （相邻几句都短、或一句里塞了多个标签时，否则脸会抽搐）；
//   2. 相似情绪不重复切：同一族的两种情绪（happy/shy、sad/sleepy）之间不切；
//   3. 被挡下的候选不丢：保持期内攒着，保持期一过用最后一个候选上脸。
//
// Run: npm run emo-gate-units   (tsx)
import { moodGate, initialMoodGate, type MoodGateState } from "../../packages/web/src/tusMood.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

// 1. 第一句立即上脸（开场没有"上一句"要保护）。
{
  const s0 = initialMoodGate();
  const s1 = moodGate(s0, "happy", 0);
  check("first mood applies immediately", s1.mood === "happy" && s1.since === 0, JSON.stringify(s1));
}

// 2. 最短保持：紧跟着的第二句情绪被挡，脸不抽搐。
{
  let s = moodGate(initialMoodGate(), "happy", 0);
  s = moodGate(s, "sad", 700);       // 700ms < 1000ms 保持期
  check("a different mood inside the hold window is withheld", s.mood === "happy", JSON.stringify(s));
}

// 3. 保持期过后用最后一个候选上脸（攒着的候选不丢）。
{
  let s = moodGate(initialMoodGate(), "happy", 0);
  s = moodGate(s, "sad", 700);
  s = moodGate(s, "strive", 900);
  s = moodGate(s, "strive", 1000);    // 到达保持期边界
  check("after the hold, the latest pending mood applies", s.mood === "strive", JSON.stringify(s));
}

// 4. 相似情绪不重复切（happy→wink 同族；sad→drowsy 同族）。
{
  let s = moodGate(initialMoodGate(), "happy", 0);
  s = moodGate(s, "wink", 5000);      // 早就过了保持期，但同族
  check("similar mood (happy→wink) does not re-cut", s.mood === "happy", JSON.stringify(s));
  s = moodGate(initialMoodGate(), "sad", 0);
  s = moodGate(s, "drowsy", 5000);
  check("similar mood (sad→drowsy) does not re-cut", s.mood === "sad", JSON.stringify(s));
}

// 5. 不同族在保持期后正常切。
{
  let s = moodGate(initialMoodGate(), "happy", 0);
  s = moodGate(s, "sad", 5000);
  check("a different family applies once past the hold", s.mood === "sad" && s.since === 5000, JSON.stringify(s));
}

// 6. 同一情绪反复出现不刷新 since（不算一次切换）。
{
  let s = moodGate(initialMoodGate(), "happy", 0);
  s = moodGate(s, "happy", 5000);
  check("repeating the same mood does not reset the clock", s.since === 0, JSON.stringify(s));
}

// 7. null 候选（无标签兜底拿不到情绪）保持当前脸，不制造切换。
{
  let s = moodGate(initialMoodGate(), "happy", 0);
  s = moodGate(s, null, 3000);
  check("a null candidate keeps the current mood", s.mood === "happy", JSON.stringify(s));
}

console.log(`\nemo-gate-units: ${pass} ok, ${fail} failed`);
if (fail) process.exit(1);

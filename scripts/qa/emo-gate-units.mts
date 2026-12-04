// 逐句表情：表情切换节流的纯函数单测（受控时钟，不真等）。
//
// 目标「丰富但不抽搐」：
//   1. 最短保持 MIN_HOLD_MS：一句情绪上脸后，短时间内不让另一句把它顶掉
//      （相邻几句都短、或一句里塞了多个标签时，否则脸会抽搐）；
//   2. 相似情绪不重复切：同一族的两种情绪（happy/shy、sad/sleepy）之间不切；
//   3. 被挡下的候选不丢：保持期内攒着，保持期一过用最后一个候选上脸。
//
// Run: npm run emo-gate-units   (tsx)
import { moodGate, flushMoodGate, initialMoodGate, type MoodGateState } from "../../packages/web/src/tusMood.ts";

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

// 3. 保持期过后由 flush 提升攒着的候选 —— 不靠"边界 re-offer 同一个 mood"（那会掩盖
//    pending 只写不读：真实播放循环只取 gated.mood，从不 re-offer）。
{
  let s = moodGate(initialMoodGate(), "happy", 0);
  s = moodGate(s, "sad", 700);
  s = moodGate(s, "strive", 900);      // 保持期内连续的短句，最新候选是 strive
  check("pending mood is withheld during the hold", s.mood === "happy" && s.pending === "strive", JSON.stringify(s));
  const early = flushMoodGate(s, 999);
  check("flush does nothing before the hold expires", early === s, JSON.stringify(early));
  const flushed = flushMoodGate(s, 1000);
  check("flush promotes the withheld candidate without re-offering it",
    flushed.mood === "strive" && flushed.pending === null, JSON.stringify(flushed));
  // 同族的 pending 到期只清掉、不重复切脸。
  let t = moodGate(initialMoodGate(), "happy", 0);
  t = moodGate(t, "wink", 100);
  check("a same-family pending is dropped, not re-cut", t.pending === null && t.mood === "happy", JSON.stringify(t));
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

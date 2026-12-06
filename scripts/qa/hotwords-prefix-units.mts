// Explicit voice learning — prefix boundary units (0.43.0 task B).
//
// The bug: when the operator rewrites the OPENING words after dictation, `final` no longer starts
// with the captured `prefix`. The old code fell back to the WHOLE sentence, so the pre-typed words
// were treated as an ASR correction and learned into the hotword pool. The fix learns nothing on a
// mismatch. These units pin that boundary on the pure helper App.tsx calls.
//
//   npx tsx scripts/qa/hotwords-prefix-units.mts
//
// MUTATION: change asr-learning.ts back to `final.trim()` on mismatch — the "mismatch learns
// nothing" case below turns RED. That is the proof this test has teeth.

const { asrCorrection } = await import("../../packages/web/src/asr-learning.ts");

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `  — ${detail}` : ""}`);
};

console.log("asrCorrection — prefix boundary units");

// 1. prefix hit → only the dictated suffix is the correction (and it differs from the ASR original)
check("prefix hit returns dictating suffix only",
  asrCorrection("帮我用 kmv 连上去", "kasmvnc 连上去", "帮我用 ") === "kmv 连上去");

// 2. THE BUG — prefix mismatch must NOT fall back to the whole sentence
check("prefix mismatch learns nothing (no whole-text fallback)",
  asrCorrection("请用 kasmvnc 连上去", "kasmvnc 连上去", "帮我用 ") === null);
check("prefix mismatch with all-new text learns nothing",
  asrCorrection("全新内容 kasmvnc", "kasmvnc 连上去", "帮我用 ") === null);

// 3. empty prefix → the whole trimmed message IS the dictated segment (normal path; must keep)
check("empty prefix keeps whole trimmed text",
  asrCorrection("  第二句改过  ", "第一句", "") === "第二句改过");

// 4. unchanged (corrected === original) → nothing to learn
check("unchanged text learns nothing",
  asrCorrection("第二句", "第二句", "") === null);

// 5. empty result → nothing to learn
check("empty final learns nothing",
  asrCorrection("   ", "第二句", "") === null);

// 6. consecutive dictation: second ASR sent verbatim equals original → no learn
check("second verbatim dictation learns nothing",
  asrCorrection("第二句", "第一句", "") === "第二句" && // segment is valid…
  asrCorrection("第二句", "第二句", "") === null);       // …but equal-original is filtered

// 7. prefix hit but only whitespace dictated → nothing
check("prefix hit with empty suffix learns nothing",
  asrCorrection("帮我用   ", "kasmvnc", "帮我用 ") === null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

// 第 3 件：显式学习只学「替换」，不学「追加」。
//
// 旧实现拿 corrected 的每个词去和 original 的**词集合**对比，凡是没有的字面就是「学到的词」。
// 于是最常见的两种编辑被整句吃掉：
//
//   今天开会      → 今天下午三点开会        学「今天下午三点开会」（一句里插进去的话）
//   收到          → 收到，另外记得买牛奶      学「另外记得买牛奶」
//   Got it        → Got it, also remember…   学 remember / buy / milk
//
// 这些不是「纠正」，是**追加内容**。新实现把两句话做序列对齐（Needleman–Wunsch），只从
// substitution（同一个位置换掉的东西）里取候选；纯 insertion/deletion 一律不学。中文按字符
// 对齐（旧的 WORD_RE 会把最多 8 个汉字当成一个"词"，正好把整句吞成一个候选）。
//
// 候选也不立刻生效：第一次记 Suggested（hits=1，不进识别词表），同一处再纠正一次（hits>=2）
// 才转 Learned。
//
//   npx tsx scripts/qa/hotwords-learn.mts        （npm run hotwords-learn）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const { Store } = await import("../../packages/server/src/store/store.ts");
const { initSettings, saveSettings, getSettings } = await import("../../packages/server/src/settings.ts");
const { hotwordsFor, learnFromCorrection, forgetCorrectedHotword } = await import("../../packages/server/src/hotwords.ts");

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `  — ${detail}` : ""}`);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentus-learn-"));
const store = new Store(path.join(dir, "hermes-studio.sqlite"));
initSettings(dir, store);
const reset = (): void => {
  saveSettings({ hotwords: [], correctedHotwords: [], dynamicHotwords: false, hotwordLimit: 100 });
};
reset();
const SID = "sess-learn-probe";
const wordsOf = (r: { learned: { word: string }[]; suggested?: string[]; skipped: string[] }): string =>
  [...r.learned.map((h) => h.word), ...(r.suggested ?? [])].join(",");
const inVocabulary = (word: string): boolean => hotwordsFor(store).some((h) => h.word === word);

// ---- 1. 追加内容不是纠正：整句追加什么都不学 ------------------------------------------------
const cases: [string, string, string][] = [
  ["今天开会", "今天下午三点开会", "今天下午三点开会"],
  ["我去公司", "我明天去公司再回来", "我明天去公司再回"],
  ["收到", "收到，另外记得买牛奶", "另外记得买牛奶"],
  ["Got it", "Got it, also remember to buy milk", "remember"],
];
for (const [original, corrected, wouldHaveLearned] of cases) {
  reset();
  const r = learnFromCorrection(SID, original, corrected);
  check(`appending to 「${original}」 learns nothing`, r.learned.length === 0 && (r.suggested ?? []).length === 0,
    `learned/suggested: ${wordsOf(r) || "(none)"}`);
  check(`…the old whole-clause candidate 「${wouldHaveLearned}」 never enters the pool`,
    !getSettings().voice.correctedHotwords.some((c) => c.word.includes(wouldHaveLearned) || wouldHaveLearned.includes(c.word)),
    getSettings().voice.correctedHotwords.map((c) => c.word).join(","));
}

// ---- 2. 真正的替换要学，但先记候选 ----------------------------------------------------------
reset();
const sub1 = learnFromCorrection(SID, "用腾讯会议开个会", "用飞书会议开个会");
check("a real substitution is captured (腾讯 → 飞书)", wordsOf(sub1).includes("飞书"), wordsOf(sub1));
check("…the first time it is only a suggestion", sub1.learned.length === 0 && (sub1.suggested ?? []).includes("飞书"),
  `learned=${sub1.learned.length} suggested=${(sub1.suggested ?? []).join(",")}`);
check("…and it is NOT in the recognition vocabulary yet", !inVocabulary("飞书"));
check("…it is stored with hits=1 and status suggested",
  getSettings().voice.correctedHotwords.some((c) => c.word === "飞书" && c.hits === 1 && c.status === "suggested"));

const sub2 = learnFromCorrection(SID, "用腾讯会议开个会", "用飞书会议开个会");
check("the same correction again promotes it (hits>=2)", sub2.learned.some((h) => h.word === "飞书"), wordsOf(sub2));
check("…a learned word is in the vocabulary", inVocabulary("飞书"));
check("…and its stored status flips to learned",
  getSettings().voice.correctedHotwords.some((c) => c.word === "飞书" && c.hits === 2 && c.status === "learned"));

// ---- 3. 拉丁词替换同样按位置取，不按集合差 --------------------------------------------------
reset();
const latin = learnFromCorrection(SID, "用 kasmvnc 连上去", "用 kasm 连上去");
check("a latin substitution is captured (kasmvnc → kasm)", wordsOf(latin).includes("kasm"), wordsOf(latin));
const latin2 = learnFromCorrection(SID, "用 kasmvnc 连上去", "用 kasm 连上去");
check("…and promotes on the second hit", latin2.learned.some((h) => h.word === "kasm"), wordsOf(latin2));

// ---- 4. 删除不学 ---------------------------------------------------------------------------
reset();
const del = learnFromCorrection(SID, "我们明天下午三点开会", "我们明天下午开会");
check("a pure deletion learns nothing", del.learned.length === 0 && (del.suggested ?? []).length === 0, wordsOf(del));

// ---- 5. 噪声仍然被形状规则挡住 --------------------------------------------------------------
reset();
const noise = learnFromCorrection(SID, "不对", "改成 kasmvnc / a551e / https://x.com / 客户 / ```ts const x=1```");
check("noise-only edits learn nothing", noise.learned.length === 0 && (noise.suggested ?? []).length === 0,
  `skipped: ${noise.skipped.join(",")}`);
check("…and the rejected shapes are reported", noise.skipped.includes("客户") && noise.skipped.length > 0,
  JSON.stringify(noise.skipped));

// ---- 6. 反斜杠/转义：断言的是真的字符串，不是被吃掉一层转义的字面 --------------------------
reset();
const win = learnFromCorrection(SID, "打开那个文件夹", "打开 C:\\Users\\liang 那个文件夹");
const winWords = [...getSettings().voice.correctedHotwords.map((c) => c.word)];
check("a windows path is refused, and the check is on the real string (no double-escaping false green)",
  !winWords.some((w) => w.includes("C:") || w.includes("\\")), winWords.join(","));
check("…it is reported as skipped with the backslash intact",
  win.skipped.some((w) => w.includes("\\")) || win.skipped.some((w) => w === "C" || w === "Users"),
  JSON.stringify(win.skipped));

// ---- 7. 中文 8 字贪婪块不再把整句当一个词 ---------------------------------------------------
reset();
const greedy = learnFromCorrection(SID, "今天开会", "今天开会另外记得买牛奶");
check("the greedy 8-char Han block no longer becomes a candidate",
  !getSettings().voice.correctedHotwords.some((c) => c.word.length > 6), getSettings().voice.correctedHotwords.map((c) => c.word).join(","));
check("…and nothing at all was learned from the appended clause",
  greedy.learned.length === 0 && (greedy.suggested ?? []).length === 0, wordsOf(greedy));

// ---- 8. 迁移：老数据没有 status，视为已生效 ------------------------------------------------
reset();
saveSettings({ correctedHotwords: [{ word: "旧热词", weight: 4, createdAt: 1, hits: 5 }] as never });
check("a legacy entry without status still reaches the recogniser", inVocabulary("旧热词"));
forgetCorrectedHotword("旧热词");
check("…and can still be forgotten", !inVocabulary("旧热词"));

// ---- 8b. 一次发送里同一处改两次，不能把两击门槛走完 --------------------------------------
reset();
const twice = learnFromCorrection(SID, "用 calude 写 calude 很快", "用 claude 写 claude 很快");
check("fixing the same typo twice in ONE send still counts once",
  twice.learned.length === 0 && twice.suggested.includes("claude"), JSON.stringify(twice));
check("…so it is not in the vocabulary yet", !inVocabulary("claude"));
check("…and it appears in exactly one of the two lists", twice.suggested.filter((w) => w === "claude").length === 1
  && !twice.learned.some((h) => h.word === "claude"), JSON.stringify(twice));

// ---- 8c. 单字母/数字不是热词（"方案A" → "B"） ----------------------------------------------
reset();
learnFromCorrection(SID, "用方案A", "用方案B");
learnFromCorrection(SID, "用方案A", "用方案B");
check("a single latin character or digit is never learned", !inVocabulary("B") && !inVocabulary("4"),
  getSettings().voice.correctedHotwords.map((c) => c.word).join(","));

// ---- 8d. 换位不是纠正 ----------------------------------------------------------------
reset();
const swapped = learnFromCorrection(SID, "明天下午开会", "下午明天开会");
check("a pure reordering learns nothing (nothing was replaced)", swapped.learned.length === 0 && swapped.suggested.length === 0,
  JSON.stringify(swapped));

// ---- 8e. 旧数据保持原样（形状分不出「整句」和 7 字专名，所以不猜）--------------------------
reset();
saveSettings({ correctedHotwords: [
  { word: "今天下午三点开会", weight: 4, createdAt: 1, hits: 1 },
  { word: "北京证券交易所", weight: 4, createdAt: 2, hits: 5 },
  { word: "kasmvnc", weight: 4, createdAt: 3, hits: 1 },
] as never });
check("legacy entries keep working, including 7-character proper names", inVocabulary("北京证券交易所") && inVocabulary("kasmvnc"),
  JSON.stringify(hotwordsFor(store).map((h) => h.word)));

// ---- 8f. 合法单词里可以带一个拉丁字母（U盘 / B超） ----------------------------------------
reset();
learnFromCorrection(SID, "用优盘拷过来", "用U盘拷过来");
const usb = learnFromCorrection(SID, "用优盘拷过来", "用U盘拷过来");
check("U盘 is a word, not a stray letter", usb.learned.some((h) => h.word === "U盘"), JSON.stringify(usb));

// ---- 8g. 满表也要能继续学（给候选留位） ----------------------------------------------------
reset();
const full = Array.from({ length: 200 }, (_, i) => ({
  word: `w${i}`, weight: 4, createdAt: 1 + i, hits: 2, status: "learned" as const,
}));
saveSettings({ correctedHotwords: full as never });
learnFromCorrection(SID, "用 aa 连", "用 zzzword 连");
const learnedOnFull = learnFromCorrection(SID, "用 aa 连", "用 zzzword 连");
check("a full pool still learns a new correction (space is reserved for candidates)",
  learnedOnFull.learned.some((h) => h.word === "zzzword"), JSON.stringify(learnedOnFull));
check("…and the pool stays capped", getSettings().voice.correctedHotwords.length <= 200,
  String(getSettings().voice.correctedHotwords.length));

// ---- 9. 满表时不能为了记一个候选把已生效的词挤掉 --------------------------------------------
reset();
const seeded = Array.from({ length: 200 }, (_, i) => ({
  word: `w${i}`, weight: 4, createdAt: 1 + i, hits: 2, status: "learned" as const,
}));
saveSettings({ correctedHotwords: seeded as never });
const overflow = learnFromCorrection(SID, "用 aa 连", "用 zzzword 连");
const after = getSettings().voice.correctedHotwords;
check("a full pool keeps most learned words and the new candidate",
  after.filter((c) => c.status !== "suggested").length >= 150 && after.some((c) => c.word === "zzzword"),
  `n=${after.length} active=${after.filter((c) => c.status !== "suggested").length}`);
check("…and the oldest active words are the ones that made room",
  !after.some((c) => c.word === "w0"), after.slice(0, 3).map((c) => c.word).join(","));
check("…the vocabulary still holds recent learned words", hotwordsFor(store).some((h) => h.word === "w100"));

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);

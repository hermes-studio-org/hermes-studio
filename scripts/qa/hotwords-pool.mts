// The word pool and the dictation context (issue #21): two features that existed on paper and were
// dead in practice.
//
// The ASR request carries two enrichment channels — a dynamic `vocabulary` mined from the transcript,
// and `input.context` with the last few turns. Both read the message table with the wrong assumptions:
//
//   1. every kind fed the pool, so `tool` rows (whose `payload.title` IS the command —
//      `execute_code: import sqlite3 …`) contributed `input_mouse`, `emulation`, `https`, `n3.`;
//   2. `agent` rows keep their text at `payload.content.text`, and reading `payload.text` yielded
//      undefined — while `String(payload.content)` contributed the literal token `object`;
//   3. the context window was applied BEFORE the kind filter (`tail(8)` then skip non-user/agent), and
//      a dictated turn almost always follows a burst of 40+ tool/thought rows → context was empty.
//
// This drives the real Store and the real functions, with payloads copied from the shapes the live
// database actually holds.
//
//   npx tsx scripts/qa/hotwords-pool.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const { Store } = await import("../../packages/server/src/store/store.ts");
const { initSettings, saveSettings, getSettings } = await import("../../packages/server/src/settings.ts");
const {
  contextTexts, contextItems, dictationContext, rowText, stripFencedCode, hotwordsFor,
  extractWeightedHotwords, learnFromCorrection, forgetCorrectedHotword,
} = await import("../../packages/server/src/hotwords.ts");

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `  — ${detail}` : ""}`);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentus-hotwords-"));
const store = new Store(path.join(dir, "hermes-studio.sqlite"));
initSettings(dir, store);
saveSettings({ hotwords: [], correctedHotwords: [], dynamicHotwords: true, hotwordLimit: 100 });
const SID = "sess-voice-probe";
const OTHER = "sess-voice-other";
for (const id of [SID, OTHER]) {
  store.upsertSession({
    id, backend: "mock", acpSessionId: "a", cwd: "/tmp", title: id, status: "idle",
    pid: null, createdAt: 1, closedAt: null, home: null,
  } as never);
}

let clock = 1_000;
const add = (kind: string, payload: unknown, sessionId = SID): void =>
  void store.appendMessage({ sessionId, kind: kind as never, payload, createdAt: (clock += 10) });

// ---- the transcript, in the shapes the live table uses ----
add("user", { text: "帮我看下 kasmvnc 的 betabox 转发卡在哪了", attachments: [] });
add("agent", { content: { type: "text", text: "betabox 的转发没问题，问题在 kasmvnc 的 WebSocket 握手" }, messageId: "m1", sessionUpdate: "agent_message_chunk" });
add("thought", { content: { type: "text", text: "先看看 kasmvnc 的地址 10.0.0.8" }, messageId: "t1", sessionUpdate: "agent_thought_chunk" });
add("tool", {
  toolCallId: "c1", kind: "execute",
  title: "execute_code: import sqlite3, json db=\"/tmp/x\" input_mouse emulation UDP https n1. n2. n3.",
  content: [{ content: { text: "```py\nimport urllib.parse\n```" }, type: "content" }],
  locations: [], sessionUpdate: "tool_call",
});
// a model pasting identifiers into a fenced block: prose matters, the snippet does not
add("agent", {
  content: { type: "text", text: "改这一段就行：\n```ts\nconst input_mouse = await page.emulation();\n```\n然后重试 kasmvnc" },
  messageId: "m2", sessionUpdate: "agent_message_chunk",
});
add("user", { text: "好，betabox 那边我再看一眼", attachments: [] }, OTHER);

// ---- 1. where a row's text lives ----
check("rowText: a user row reads payload.text", rowText({ kind: "user", payload: { text: "喂" } } as never) === "喂");
check("rowText: an agent row reads payload.content.text (not payload.text)",
  rowText({ kind: "agent", payload: { content: { type: "text", text: "正文" } } } as never) === "正文");
check("rowText: a tool row yields NOTHING — its title is a command, not speech",
  rowText({ kind: "tool", payload: { title: "execute_code: input_mouse" } } as never) === "");
check("stripFencedCode: drops the snippet, keeps the prose",
  stripFencedCode("改这一段：\n```ts\nconst x = 1;\n```\n然后重试") === "改这一段： 然后重试",
  stripFencedCode("改这一段：\n```ts\nconst x = 1;\n```\n然后重试"));

// ---- 2. the pool: natural language only ----
const texts = contextTexts(store, SID);
const joined = texts.join("\n");
check("the pool holds the operator's words", joined.includes("kasmvnc 的 betabox 转发"), `${texts.length} text(s)`);
check("…and the agent's own prose (the half that used to be missing)",
  joined.includes("问题在 kasmvnc 的 WebSocket 握手"), joined.slice(0, 80));
check("…but not the tool command line", !joined.includes("input_mouse") && !joined.includes("execute_code"), joined.slice(0, 80));
check("…and not the [object Object] artifact", !/object Object|^\s*object\s*$/m.test(joined));
check("…and fenced code is stripped from the agent's reply", !joined.includes("await page.emulation()"), joined.slice(0, 60));
check("a term from another session still surfaces", contextTexts(store, SID).some((t) => t.includes("betabox 那边")));

// ---- 3. the hotword list actually shipped ----
const words = hotwordsFor(store, SID).map((h) => h.word);
const noise = ["input_mouse", "emulation", "udp", "https", "n1.", "n2.", "n3.", "object", "execute_code"];
check("no tool/code token survives into vocabulary", !words.some((w) => noise.includes(w.toLowerCase())), words.join(","));
check("the real names are there to bias", words.some((w) => w.toLowerCase() === "kasmvnc") && words.some((w) => w.toLowerCase() === "betabox"),
  words.join(","));

// ---- 4. the context window: filter FIRST, then take the last 5 ----
const heavy = "sess-voice-heavy";
store.upsertSession({
  id: heavy, backend: "mock", acpSessionId: "a", cwd: "/tmp", title: heavy, status: "idle",
  pid: null, createdAt: 1, closedAt: null, home: null,
} as never);
// 60 rows of tool noise, i.e. a burst of work; then the turns a dictated sentence would follow
for (let i = 0; i < 30; i++) {
  add("thought", { content: { type: "text", text: `第 ${i} 步想一下` }, messageId: `h${i}`, sessionUpdate: "agent_thought_chunk" }, heavy);
  add("tool", { toolCallId: `hc${i}`, kind: "execute", title: `terminal: npm test -- ${i}`, content: [], sessionUpdate: "tool_call" }, heavy);
}
for (let i = 0; i < 6; i++) {
  add("user", { text: `第 ${i} 轮提问`, attachments: [] }, heavy);
  add("agent", { content: { type: "text", text: `第 ${i} 轮回答` }, messageId: `ha${i}`, sessionUpdate: "agent_message_chunk" }, heavy);
}
const ctx = dictationContext(store, heavy);
check("context is NOT empty after a tool-heavy burst (it always was)", ctx.length > 0, `${ctx.length} turn(s)`);
check("…capped at the API's 5", ctx.length === 5, `${ctx.length}`);
check("…in chronological order, newest last", ctx.at(-1)?.text.includes("第 5 轮") ?? false, JSON.stringify(ctx.at(-1)));
check("…roles alternate as user/assistant", ctx.some((c) => c.role === "user") && ctx.some((c) => c.role === "assistant"),
  ctx.map((c) => c.role).join(","));
check("…and the agent turns carry text, not [object Object]",
  ctx.filter((c) => c.role === "assistant").every((c) => c.text.includes("轮回答")), JSON.stringify(ctx));

// ---- 5. the burst is INSIDE the current turn (how it actually fails on a live session) ----
// The fixture above puts the turns last, so `tail(200)` still reached them. In reality the operator
// dictates while the agent is working: the newest rows are the burst, and the human sentences are
// far outside any fixed row window. Measured on a live session that answered `[]`: 275 rows,
// 153 tool + 106 thought, 7 user + 7 agent — every user/agent row older than the window.
const midTurn = "sess-voice-midturn";
store.upsertSession({
  id: midTurn, backend: "mock", acpSessionId: "a", cwd: "/tmp", title: midTurn, status: "idle",
  pid: null, createdAt: 1, closedAt: null, home: null,
} as never);
add("user", { text: "这次先改热词，然后再说上下文", attachments: [] }, midTurn);
add("agent", { content: { type: "text", text: "我先看热词表" }, messageId: "mt1", sessionUpdate: "agent_message_chunk" }, midTurn);
for (let i = 0; i < 130; i++) {
  add("thought", { content: { type: "text", text: `在想第 ${i} 件事` }, messageId: `mt${i}`, sessionUpdate: "agent_thought_chunk" }, midTurn);
  add("tool", { toolCallId: `mc${i}`, kind: "execute", title: `terminal: grep -n hotword ${i}`, content: [], sessionUpdate: "tool_call" }, midTurn);
}
const midCtx = dictationContext(store, midTurn);
check("context survives a burst that sits INSIDE the current turn (260 rows of tool/thought after the words)",
  midCtx.length === 2, `${midCtx.length} turn(s)`);
// newest-last is the AGENT here (it answered before the burst), so look at the user turns
check("…and it holds the operator's actual sentence, not just the burst",
  midCtx.some((c) => c.role === "user" && c.text.includes("这次先改热词")), JSON.stringify(midCtx));
check("the pool sees the same session (dynamic hotwords too, not only `context`)",
  contextTexts(store, midTurn).some((t) => t.includes("这次先改热词")), `${contextTexts(store, midTurn).length} text(s)`);

// ---- 6. base16 fragments are not words ----
const sha = "sess-voice-sha";
store.upsertSession({
  id: sha, backend: "mock", acpSessionId: "a", cwd: "/tmp", title: sha, status: "idle",
  pid: null, createdAt: 1, closedAt: null, home: null,
} as never);
add("user", { text: "看 a551e 这个提交，还有 a551e 里面的改动；LITE 和 NVDA 也看一下", attachments: [] }, sha);
add("user", { text: "a551e 再确认一次，LITE 和 NVDA 再核一遍", attachments: [] }, sha);
const shaWords = hotwordsFor(store, sha).map((h) => h.word);
check("a commit-sha fragment never becomes a hotword",
  !shaWords.some((w) => /^(?=.*\d)[0-9a-f]{5,}$/i.test(w)), shaWords.join(","));
check("…while tickers that merely look hex-ish still bias (LITE / NVDA)",
  shaWords.some((w) => w === "LITE") && shaWords.some((w) => w === "NVDA"), shaWords.join(","));

// ---- 7. one word, one slot ----
// `Release` and `release` are the same word to a recogniser. Counting them apart spends two of the
// operator's slots on one term and sends both as separate vocabulary keys; a dynamic `hermes` beside a
// fixed `Hermes` did the same. The spelling that survives is the one seen most often.
const dup = "sess-voice-case";
store.upsertSession({
  id: dup, backend: "mock", acpSessionId: "a", cwd: "/tmp", title: dup, status: "idle",
  pid: null, createdAt: 1, closedAt: null, home: null,
} as never);
add("user", { text: "Release 发了吗，release 流程里 hermes 的 tag 要不要动", attachments: [] }, dup);
add("user", { text: "release 的说明写进 Hermes 了吗，release 正文也要提", attachments: [] }, dup);
const dupWords = hotwordsFor(store, dup).map((h) => h.word);
const releaseForms = dupWords.filter((w) => w.toLowerCase() === "release");
check("case variants of one word collapse to a single slot",
  releaseForms.length === 1, `release-like: ${releaseForms.join(",")} / ${dupWords.join(",")}`);
check("…and it is the spelling seen most often (`release` 3 vs `Release` 1)",
  releaseForms[0] === "release", String(releaseForms[0]));
const hermesForms = dupWords.filter((w) => w.toLowerCase() === "hermes");
check("…a fixed word is not repeated by a differently-cased dynamic twin",
  hermesForms.length === 1, `hermes-like: ${hermesForms.join(",")} / ${dupWords.join(",")}`);

// ---- 8. capacity ceiling and the 50 super-hotword guard ----
store.setSetting("voice", { ...getSettings().voice, hotwordLimit: 5000 });
initSettings(dir, store);
check("hotwordLimit is clamped to the vendor ceiling (2000)", getSettings().voice.hotwordLimit === 2000,
  String(getSettings().voice.hotwordLimit));
const manyFixed = Array.from({ length: 2050 }, (_, i) => `词${i}`);
saveSettings({ hotwords: manyFixed, correctedHotwords: [], dynamicHotwords: false });
check("vocabulary never exceeds 2000 words", hotwordsFor(store).length === 2000, String(hotwordsFor(store).length));

let warned = "";
const oldWarn = console.warn;
console.warn = (...args: unknown[]) => { warned += args.join(" "); };
try {
  const manySuper = Array.from({ length: 52 }, (_, i) => `超级词${i}=50`);
  saveSettings({ hotwords: manySuper, correctedHotwords: [], hotwordLimit: 2000 });
  const shipped = hotwordsFor(store);
  check("at most 50 fixed super-hotwords survive", shipped.filter((h) => h.weight === 50).length === 50,
    String(shipped.filter((h) => h.weight === 50).length));
  check("the rest are demoted to 5, not dropped", shipped.filter((h) => h.word.startsWith("超级词")).length === 52
    && shipped.filter((h) => h.word.startsWith("超级词") && h.weight === 5).length === 2);
  check("a warning records the demotion", warned.includes("super hotwords"), warned);
} finally {
  console.warn = oldWarn;
  saveSettings({ hotwords: [], correctedHotwords: [], dynamicHotwords: true, hotwordLimit: 100 });
}

// ---- 9. explicit learning: substitution-only diff, noise filters, two-hit gate, undo ----
// 对齐是按位置的：这里每处都是「把一个词换成另一个词」。追加整句不算纠正，
// 那四个现场例子（今天开会→今天下午三点开会 等）在 hotwords-learn.mts 里守着。
const SRC = "打开 aa 和 bb 和 cc 和 dd 用";
const DST = "打开 kasmvnc 和 betabox 和 nvtop 和 wanda 用";
const first = learnFromCorrection("sess-learn", SRC, DST);
check("a genuine substitution is captured on the first sighting, capped at 3",
  first.learned.length === 0 && first.suggested.length === 3, `learned=${first.learned.length} suggested=${first.suggested.join(",")}`);
check("…suggestions stay out of the recognition pool",
  first.suggested.every((w) => !hotwordsFor(store).some((h) => h.word === w && h.origin === "corrected")),
  first.suggested.join(","));
const second = learnFromCorrection("sess-learn", SRC, DST);
check("the second sighting promotes them (hits>=2)",
  second.learned.length === 3 && second.learned.every((h) => h.origin === "corrected" && h.weight === 4),
  second.learned.map((h) => h.word).join(","));
check("…and they carry the session/time/hits",
  getSettings().voice.correctedHotwords.some((c) => c.word === "kasmvnc" && c.sessionId === "sess-learn"
    && c.createdAt > 0 && c.hits === 2 && c.status === "learned")
  && hotwordsFor(store).some((h) => h.origin === "corrected" && h.word === "kasmvnc"));
check("generic words, hex ids, URLs and code are refused",
  learnFromCorrection("sess-noise2", "打开 aa", "打开 a551e").learned.length === 0
  && learnFromCorrection("sess-noise3", "打开 aa", "打开 aa 客户").learned.length === 0);
const noiseOnly = learnFromCorrection("sess-learn-noise", "原文", "a551e https://x.com 客户 朋友 ```ts const x=1```");
check("a correction made only of additions learns nothing and reports the rejected shapes",
  noiseOnly.learned.length === 0 && noiseOnly.suggested.length === 0
  && ["a551e", "https", "x.com"].every((w) => noiseOnly.skipped.includes(w))
  && noiseOnly.skipped.join("").includes("客户") && noiseOnly.skipped.join("").includes("朋友"),
  `skipped: ${noiseOnly.skipped.join(",")}`);
check("re-learning an existing correction increments hits instead of duplicating",
  learnFromCorrection("sess-learn", "aa", "kasmvnc").learned.length === 1
  && getSettings().voice.correctedHotwords.filter((c) => c.word === "kasmvnc").length === 1);
check("a correction can be forgotten without touching fixed words",
  forgetCorrectedHotword("KASMVNC")
  && !getSettings().voice.correctedHotwords.some((c) => c.word === "kasmvnc"));

// ---- 10. dynamic scoring weights user-typed and recent turns; one-offs need proper-noun shape ----
const oneOff = extractWeightedHotwords([
  { text: "模型正文里偶然提到 长飞光纤", kind: "agent", recent: false },
], 10);
check("a one-off term in model prose still needs a second occurrence",
  !oneOff.some((h) => h.word === "长飞光纤"), oneOff.map((h) => h.word).join(","));
const typedOnce = extractWeightedHotwords([
  { text: "长飞光纤", kind: "user", recent: true },
], 10);
check("a one-off proper noun the operator typed is collected once",
  typedOnce.some((h) => h.word === "长飞光纤" && h.weight === 4), typedOnce.map((h) => `${h.word}:${h.weight}`).join(","));
const scored = extractWeightedHotwords([
  { text: "kasmvnc kasmvnc", kind: "user", recent: true },
  { text: "betabox betabox betabox", kind: "agent", recent: false },
], 10);
check("score >= 5 gets weight 5, otherwise 4 (never 50)",
  scored.find((h) => h.word === "kasmvnc")?.weight === 4   // 2 + 1 typed + 1 recent
  && scored.find((h) => h.word === "betabox")?.weight === 4 // 3 prose-only + 0 + 0
  && scored.every((h) => h.weight <= 5),
  scored.map((h) => `${h.word}:${h.weight}`).join(","));
const oftenTyped = extractWeightedHotwords([
  { text: "kasmvnc kasmvnc kasmvnc", kind: "user", recent: true },
], 10);
check("three user-typed recent occurrences cross the weight-5 threshold",
  oftenTyped.find((h) => h.word === "kasmvnc")?.weight === 5,
  oftenTyped.map((h) => `${h.word}:${h.weight}`).join(","));
// ---- 11. "recent" counts usable turns, not raw rows (code-heavy windows) ----
const noisy = "sess-voice-fenced";
store.upsertSession({
  id: noisy, backend: "mock", acpSessionId: "a", cwd: "/tmp", title: noisy, status: "idle",
  pid: null, createdAt: 1, closedAt: null, home: null,
} as never);
for (let i = 0; i < 70; i += 1) {
  add("agent", { content: { type: "text", text: "```ts\nconst hidden = 1;\n```" }, messageId: `nz${i}`, sessionUpdate: "agent_message_chunk" }, noisy);
}
for (let i = 0; i < 3; i += 1) add("user", { text: "kasmvnc", attachments: [] }, noisy);
for (let i = 0; i < 7; i += 1) {
  add("agent", { content: { type: "text", text: "```ts\nconst hidden = 2;\n```" }, messageId: `nz${i + 70}`, sessionUpdate: "agent_message_chunk" }, noisy);
}
const noisyItems = contextItems(store, noisy);
const noisyWords = noisyItems.filter((i) => i.text === "kasmvnc");
check("fenced-only rows do not erase the recent flag of the last usable turns",
  noisyWords.length === 3 && noisyWords.every((i) => i.recent),
  JSON.stringify(noisyWords));
check("…so the +1 recency bonus still crosses the weight-5 threshold",
  extractWeightedHotwords(noisyWords, 10).find((h) => h.word === "kasmvnc")?.weight === 5,
  extractWeightedHotwords(noisyWords, 10).map((h) => `${h.word}:${h.weight}`).join(","));

reset: {
  saveSettings({ hotwords: [], correctedHotwords: [], dynamicHotwords: true, hotwordLimit: 100 });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// Official-aligned caption rules (packages/web/src/liveCaptions.ts) — pure unit checks.
// Run: npx tsx scripts/qa/live-captions.mts
import { LiveVoiceCaptions } from "../../packages/web/src/liveCaptions.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

function collect() {
  const out: { text: string; speaker?: "user" }[] = [];
  const cap = new LiveVoiceCaptions({ emit: (text, speaker) => out.push({ text, speaker }), isSpeaking: () => false });
  return { out, cap };
}

// 1. small talk: user line waits for voice reply, then emitted before it; relayed not filed.
{
  const { out, cap } = collect();
  cap.userSaid({ text: "讲个笑话", item: "u1", startMs: 100, endMs: 200 });
  cap.voiceSaid({ text: "好呀。", item: "r1", startMs: 300, endMs: 400 });
  cap.flush();
  check("user small-talk line + own reply are both filed", out.length === 2 && out[0].speaker === "user" && out[1].text === "好呀。",
    JSON.stringify(out));
}

// 1b. #154 — 定稿落库的文本必须保住换行：清洗只用来判断「有没有实词」，不改写内容。
{
  const { out, cap } = collect();
  const multi = "好，一个一个对。\n\n**第一件：检索注入** 被动接口，你调它才返回。\n\n**第二件：结束自动留存** 用户不用手动点保存。\n\n结论：前六件是胶水。";
  cap.voiceSaid({ text: multi, item: "r-multi", startMs: 100, endMs: 200 });
  cap.flush();
  const filed = out.find((o) => o.text.includes("结论"));
  check("#154 定稿行保住段落换行（LF 数 > 0，不再被压成空格）", Boolean(filed) && (filed!.text.match(/\n/g) ?? []).length >= 3,
    JSON.stringify(filed?.text?.match(/\n/g)?.length));
  check("#154 换行前后内容一字不改（流式看得见什么，落库就是什么）",
    Boolean(filed) && filed!.text.replace(/\n/g, "") === multi.replace(/\n/g, ""), filed?.text?.slice(0, 80));
  check("#154 行尾空白清掉、段首不缩进", Boolean(filed) && !/[ \t]\n/.test(filed!.text) && !/^\n/.test(filed!.text));
}
{
  // 过滤语义不变：纯标点/无实词的行照旧不落库（probe 仍用压平后的文本判断）
  const { out, cap } = collect();
  cap.voiceSaid({ text: "……\n\n———\n", item: "r-punct", startMs: 100, endMs: 200 });
  cap.userSaid({ text: "嗯。", item: "u-back", startMs: 50, endMs: 60 });
  cap.flush();
  check("#154 无实词的行仍然不落库（过滤没被放宽）", out.every((o) => /[\p{L}\p{N}]/u.test(o.text)), JSON.stringify(out));
}

// 2. relayed read-out (Hermes answer already in chat) is never filed.
{
  const { out, cap } = collect();
  cap.voiceSaid({ text: "杭州今天晴，最高 18 度。", item: "r2", relayed: true, startMs: 100, endMs: 200 });
  cap.flush();
  check("relayed answer is not filed", out.length === 0, JSON.stringify(out));
}

// 3. barge-in cut keeps only the words played.
{
  const { out, cap } = collect();
  cap.voiceSaid({ text: "这是一段很长的回答，后面还有", item: "r3", startMs: 100, endMs: 200 });
  cap.voiceCut("r3", "这是一段");
  cap.flush();
  check("cut reply keeps only what was heard", out.length === 1 && out[0].text === "这是一段", JSON.stringify(out));
}

// 4. a delegated user utterance is dropped (the prompt row already exists).
{
  const { out, cap } = collect();
  cap.userSaid({ text: "今天杭州天气怎么样", item: "u4", startMs: 100, endMs: 200 });
  cap.delegated();
  cap.voiceSaid({ text: "我来帮你查一下。", item: "r4", startMs: 300, endMs: 400 });
  cap.flush();
  check("delegated user words are dropped, ack stays", out.length === 1 && out[0].text === "我来帮你查一下。" && !out[0].speaker,
    JSON.stringify(out));
}

// 5. backchannel while the user keeps talking is dropped, next sentence is its own line.
{
  const { out, cap } = collect();
  cap.userSaid({ text: "我想问", item: "u5", startMs: 0, endMs: 50 });
  cap.voiceSaid({ text: "嗯嗯。", item: "r5a", startMs: 100, endMs: 150 });
  cap.userSaid({ text: "然后呢", item: "u5", startMs: 200, endMs: 250 });
  cap.voiceSaid({ text: "我接着说。", item: "r5b", startMs: 500, endMs: 600 });
  cap.flush();
  check("backchannel dropped, real line kept",
    out.length === 2 && out[0].speaker === "user" && out[0].text === "我想问然后呢" && out[1].text === "我接着说。",
    JSON.stringify(out));
}

console.log(`\nlive-captions: ${pass} ok / ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;

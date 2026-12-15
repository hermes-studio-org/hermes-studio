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

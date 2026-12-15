// 实时通话行按句子开始时间归位（packages/web/src/voiceOrder.ts）——纯函数断言。
// Run: npx tsx scripts/qa/voice-order.mts
import { orderTranscriptMessages } from "../../packages/web/src/voiceOrder.ts";

type M = any;
const v = (key: string, at?: number) => ({ key, kind: "voice", role: key.endsWith("u") ? "user" : "assistant", text: key, at }) as M;
const m = (key: string, kind: string, at?: number) => ({ key, kind, text: key, at }) as M;

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

// 1. 语音行写入晚（seq 靠后）但 at 较早：显示时插回用户 prompt 之前。
{
  const user = m("m1", "user", 100);
  const agent = m("m2", "agent", 120);
  const voice = v("v1", 50); // 说在 prompt 之前
  const out = orderTranscriptMessages([user, agent, voice]);
  check("voice row slots before later messages by at", out.map((x) => x.key).join(",") === "v1,m1,m2", out.map((x) => x.key).join(","));
}

// 2. 多句语音 + 中间夹 Hermes 消息：各自归位，非 voice 相对顺序不动。
{
  const u = m("m1", "user", 1000);
  const a = m("m2", "agent", 1100);
  const v1 = v("v1", 900);
  const v2 = v("v2", 1050);
  const v3 = v("v3", 1200);
  const out = orderTranscriptMessages([u, a, v1, v2, v3]);
  check("multiple voice lines interleave chronologically", out.map((x) => x.key).join(",") === "v1,m1,v2,m2,v3", out.map((x) => x.key).join(","));
}

// 3. 没有 at 的 voice 放最前（当作最旧），同 at 保持原相对顺序。
{
  const u = m("m1", "user", 100);
  const v1 = v("v1", undefined);
  const v2 = v("v2", 100);
  const out = orderTranscriptMessages([u, v1, v2]);
  check("missing at treated as oldest; tie keeps input order", out.map((x) => x.key).join(",") === "v1,m1,v2", out.map((x) => x.key).join(","));
}

// 4. 没有 voice 行时原数组原样返回（不复制、不排序）。
{
  const arr = [m("m1", "user", 200), m("m2", "agent", 100)];
  const out = orderTranscriptMessages(arr);
  check("no voice rows returns the same array untouched", out === arr);
}

console.log(`\nvoice-order: ${pass} ok / ${fail} FAIL`);
process.exit(fail ? 1 : 0);

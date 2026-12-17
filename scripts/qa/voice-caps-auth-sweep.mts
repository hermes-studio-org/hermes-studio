// QA: #150 —— 登录前探测语音能力别把「问不到」缓存成「永远没有」
//
// 复刻 issue 的时序：页面在未登录时就调 `loadVoiceCaps()`（/api/voice 回 401），登录后应能重新探到
// 服务端能力，而不是整个 page load 都停在 browser 档。
//   npx tsx scripts/qa/voice-caps-auth-sweep.mts
let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

// voice.ts reads window/location/navigator/localStorage at import time.
const w = globalThis as unknown as Record<string, unknown>;
w.window = globalThis;
w.location = { protocol: "http:", host: "127.0.0.1:8901" };
w.isSecureContext = true;
w.localStorage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };

const SERVER_CAPS = {
  provider: "dashscope",
  tts: { server: true, streaming: false, sampleRate: null, model: "cosyvoice", voice: "longxiaochun" },
  stt: { server: true, streaming: false, model: "paraformer", batchModel: null, language: "zh" },
  hotwords: { fixed: 0, dynamic: false, limit: 0 },
};
type Reply = { ok: boolean; status: number; body?: unknown };
let reply: Reply = { ok: false, status: 401 };
let fetches = 0;
w.fetch = () => {
  fetches++;
  return Promise.resolve({
    ok: reply.ok,
    status: reply.status,
    json: () => Promise.resolve(reply.body ?? {}),
  });
};

const voice = await import("../../packages/web/src/voice.ts");
const { loadVoiceCaps, voiceCaps } = voice;

// ① 未登录：401 必须「不缓存」—— 再问一次会重新打网络
reply = { ok: false, status: 401 };
const r1 = await loadVoiceCaps();
check("401 keeps the browser-only fallback for now", r1.provider === "browser" && r1.tts.server === false);
check("401 is not cached as 'no voice' (the next call asks again)", fetches === 1);
const r2 = await loadVoiceCaps(); // 同一轮 page load 里再问，不打 force
check("401 again: the probe hits the network a second time", fetches === 2, `fetches=${fetches}`);
check("…still falling back to browser while unauthorised", r2.provider === "browser");

// ② 403 同样不缓存（别的鉴权失败形状）
reply = { ok: false, status: 403 };
await loadVoiceCaps();
check("403 is not cached either", fetches === 3);

// ③ 登录成功：同一个模块、不刷新，重探拿到服务端能力
reply = { ok: true, status: 200, body: SERVER_CAPS };
const r3 = await loadVoiceCaps();
check("after auth the same page load picks up the server voice caps",
  r3.provider === "dashscope" && r3.tts.server === true && voiceCaps().stt.server === true,
  JSON.stringify({ provider: r3.provider, tts: r3.tts.server }));
check("…and that probe went to the network", fetches === 4, `fetches=${fetches}`);

// ④ 缓存生效：正常成功之后不再无谓重问
reply = { ok: true, status: 200, body: SERVER_CAPS };
await loadVoiceCaps();
check("a successful caps answer is still cached (no extra fetch)", fetches === 4, `fetches=${fetches}`);

// ⑤ 已持有能力时 force 探测遇 401：保留已有答案，不要被降级覆盖
reply = { ok: false, status: 401 };
await loadVoiceCaps(true);
check("a 401 on a forced re-probe leaves working caps in place", voiceCaps().provider === "dashscope",
  voiceCaps().provider);

// ⑥ 真正的故障（500/网络）仍落 browser-only 并缓存 —— issue 要求这条行为不变
reply = { ok: false, status: 500 };
const r5 = await loadVoiceCaps(true);
check("a genuine 500 still degrades to browser-only", r5.provider === "browser");
const before = fetches;
await loadVoiceCaps();
check("…and that fallback IS cached (behaviour unchanged)", fetches === before, `fetches=${fetches}`);

console.log(`\n${fail === 0 ? "GREEN" : "RED"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

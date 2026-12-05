import "../../packages/shared/src/env-alias.mjs";
// 第 2 件（普通语音识别吞开头）：客户端一半的红绿证据。驱动真实的 `packages/web/src/voice.ts`，
// 只把 WebSocket 换成可控替身、麦克风走原生桥（和 app 里同一条路径）。
//
// 四条断言对应这次改的四处：
//   1. asr-ready 之前不许宣称「在听」——必须是 connecting（否则"有波形没反应"看起来像麦克风坏了）；
//   2. 一直 CONNECTING 的 socket 会被 3 s 超时关掉并重开（旧代码只有 close/error 才重试，页面不刷新就永远卡住）；
//   3. 连不上时文案说的是「识别中继」，不是「麦克风没有送出任何音频」；
//   4. 停止时 8 s 没等到 final，已经识别出的 interim 要落进 text，不能清空。
//
//   node --import tsx scripts/qa/asr-client-connect.mts   （npm run asr-client-connect）
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn: () => boolean, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(50); }
  return false;
};

// ---- the page, reduced to what voice.ts touches ------------------------------------------------
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const g = globalThis as any;
g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
g.window = {
  setInterval: g.setInterval.bind(g),
  clearInterval: g.clearInterval.bind(g),
  setTimeout: g.setTimeout.bind(g),
  clearTimeout: g.clearTimeout.bind(g),
  addEventListener: () => {},
  AgentusMic: { available: () => true, start: () => "ok", stop: () => {} },
};
g.location = { protocol: "http:", host: "127.0.0.1:9" };

/** mode: "open" = opens but never says asr-ready; "hang" = stays CONNECTING; "flap" = closes at once */
class FakeWS {
  static OPEN = 1; static CONNECTING = 0; static CLOSING = 2; static CLOSED = 3;
  static mode: "open" | "hang" | "flap" = "open";
  static all: FakeWS[] = [];
  readyState = 0;
  binaryType = "arraybuffer";
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  constructor(public url: string) {
    FakeWS.all.push(this);
    if (FakeWS.mode === "open") {
      setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(); } }, 10);
    } else if (FakeWS.mode === "flap") {
      setTimeout(() => this.close(), 10);
    }
  }
  send(): void { /* frames are counted by voice.ts before this point */ }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setTimeout(() => this.onclose?.(), 0);
  }
  /** test helper: the relay speaks */
  emit(msg: unknown): void { this.onmessage?.({ data: JSON.stringify(msg) }); }
}
g.WebSocket = FakeWS;

// the server's capability probe (loadVoiceCaps → /api/voice): streaming on
g.fetch = async () => ({ ok: true, json: async () => ({ provider: "dashscope", stt: { server: true, streaming: true, model: "fake" } }) });
const { dictation, loadVoiceCaps } = await import("../../packages/web/src/voice.ts");
await loadVoiceCaps(true);
const prefs = { autoRead: false, speakMode: "off" as const, voiceURI: "", rate: 1, lang: "zh-CN", serverTts: false, stt: "stream" as const, hotkey: "off" as const };
const state = (): { status: string; text: string; interim: string; error: string } => dictation.getSnapshot();

// ---- 1) no "listening" before asr-ready --------------------------------------------------------
FakeWS.mode = "open"; FakeWS.all = [];
const started = await dictation.start(prefs, undefined);
check("start() takes the microphone", started === true);
check("before asr-ready the page says connecting, not listening", state().status === "connecting", state().status);
check("…and it really opened a relay socket", FakeWS.all.length === 1, `sockets=${FakeWS.all.length}`);
FakeWS.all[0].emit({ t: "asr-ready", model: "fake" });
check("asr-ready flips it to listening", await waitFor(() => state().status === "listening", 2000), state().status);
dictation.cancel();
await sleep(200);
check("cancel returns to idle", state().status === "idle", state().status);

// ---- 2) a socket stuck in CONNECTING is closed and retried ------------------------------------
FakeWS.mode = "hang"; FakeWS.all = [];
await dictation.start(prefs, undefined);
check("the stuck socket starts as CONNECTING", FakeWS.all[0]?.readyState === 0);
check("…and the page does NOT claim to be listening", state().status === "connecting", state().status);
const retried = await waitFor(() => FakeWS.all.length >= 2, 5000);
check("3 s later it was closed and reopened (the reload-only bug)", retried, `sockets=${FakeWS.all.length}`);
check("…the first socket really was closed", FakeWS.all[0]?.readyState === 3, String(FakeWS.all[0]?.readyState));
dictation.cancel();
await sleep(200);

// ---- 2b) a slow permission prompt must not be read as a dead microphone ----------------------
// The socket opens BEFORE the microphone on purpose. Arming the silence verdict on the socket alone
// meant "permission prompt / A2DP handshake longer than 6 s" produced 「麦克风没有送出任何音频」,
// closed the stream, and left the page stuck while the device kept recording.
FakeWS.mode = "open"; FakeWS.all = [];
let asks = 0;
(g.window as any).AgentusMic.start = () => (++asks <= 10 ? "permission" : "ok"); // ~6.6 s of "prompt"
const slowStart = dictation.start(prefs, undefined);
await sleep(7000); // past STREAM_WATCH_MS with the socket long since open, capture still pending
check("a slow microphone prompt is not reported as a dead microphone",
  !/麦克风没有送出任何音频/.test(state().error), JSON.stringify(state()));
check("…and the page is still waiting, not failed", state().status === "requesting" || state().status === "connecting", state().status);
await slowStart;
check("…once the microphone opens the page moves on to connecting", state().status === "connecting" || state().status === "listening", state().status);
check("…with no error left over", state().error === "", state().error);
dictation.cancel();
await sleep(200);
(g.window as any).AgentusMic.start = () => "ok";

// ---- 2b2) asr-ready during the permission prompt must not be lost --------------------------
// The recogniser's task often starts before the operator has finished granting the microphone
// (0.25–0.5 s upstream vs a modal prompt). The old code only flipped to listening from
// "connecting", so that early ready was dropped and the whole utterance showed 正在连接识别…
FakeWS.mode = "open"; FakeWS.all = [];
let promptTicks = 0;
(g.window as any).AgentusMic.start = () => (++promptTicks <= 2 ? "permission" : "ok"); // ~1.2 s prompt
const earlyReady = dictation.start(prefs, undefined);
await waitFor(() => FakeWS.all.length === 1, 3000);
await sleep(300);
FakeWS.all[0].emit({ t: "asr-ready", model: "fake" });
await earlyReady;
check("a ready that arrives during the prompt still ends in listening", state().status === "listening", state().status);
FakeWS.all[0].emit({ t: "asr-partial", text: "第一句就该看见" });
check("…and the transcript is rendered while dictating", state().interim.includes("第一句就该看见"), JSON.stringify(state()));
dictation.cancel();
await sleep(200);
(g.window as any).AgentusMic.start = () => "ok";

// ---- 2c) an open socket that never says asr-ready is still caught -----------------------------
FakeWS.mode = "open"; FakeWS.all = [];
await dictation.start(prefs, undefined);
await waitFor(() => state().status === "connecting", 2000);
(g.window as any).__asMic?.(Buffer.alloc(3200).toString("base64"));
const noReady = await waitFor(() => /没有回应/.test(state().error), 9000);
check("an open socket with no asr-ready is named as the recogniser, not the microphone", noReady, state().error);
dictation.cancel();
await sleep(200);

// ---- 3) the error names the relay, not the microphone ----------------------------------------
FakeWS.mode = "flap"; FakeWS.all = [];
await dictation.start(prefs, undefined);
// push one captured frame so the "captured vs sent" numbers are meaningful
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(g.window as any).__asMic?.(Buffer.alloc(3200).toString("base64"));
const errored = await waitFor(() => Boolean(state().error), 12_000);
check("the retry ladder gives up with an error", errored, `status=${state().status} error=${state().error}`);
check("the copy blames the recognition relay (/ws/asr) and reports both frame counts", /识别中继/.test(state().error) && /已采集 \d+ 帧/.test(state().error), state().error);
check("…not the microphone", !/麦克风没有送出任何音频/.test(state().error), state().error);
check("…after several attempts", FakeWS.all.length >= 2, `sockets=${FakeWS.all.length}`);

// ---- 4) stop with no final keeps the interim text --------------------------------------------
FakeWS.mode = "open"; FakeWS.all = [];
await dictation.start(prefs, undefined);
await waitFor(() => state().status === "listening", 2000);
FakeWS.all[FakeWS.all.length - 1].emit({ t: "asr-partial", text: "这句话只识别到一半" });
check("the interim is on screen", state().interim.includes("这句话只识别到一半"), state().interim);
dictation.stop();
check("stop goes to transcribing", await waitFor(() => state().status === "transcribing", 2000), state().status);
const settled = await waitFor(() => state().status === "idle", 10_000);
check("8 s without a final ends the utterance", settled, state().status);
check("…and the interim is kept as text (not cleared)", state().text.includes("这句话只识别到一半"), JSON.stringify(state()));

console.log(`\n${pass} passed, ${fail} failed`);
// hard exit: a deliberately stuck CONNECTING socket (a mutant / a manual probe) must not keep the
// event loop alive and turn a red test into a hung one.
process.exit(fail ? 1 : 0);

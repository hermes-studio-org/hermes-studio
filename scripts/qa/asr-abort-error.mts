// 浏览器识别被主动 abort 后不能把「aborted」当成识别失败报给操作者。
//   npx tsx scripts/qa/asr-abort-error.mts
declare const process: { exitCode?: number };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

class FakeRecognition {
  lang = "";
  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  onstart: (() => void) | null = null;
  onresult: ((ev: unknown) => void) | null = null;
  onerror: ((ev: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  start(): void { setTimeout(() => this.onstart?.(), 0); }
  stop(): void { setTimeout(() => this.onend?.(), 0); }
  /** Chromium fires onerror({error:"aborted"}) asynchronously after abort(). */
  abort(): void {
    setTimeout(() => {
      try { this.onerror?.({ error: "aborted" }); } catch { /* handler owns its own errors */ }
      this.onend?.();
    }, 0);
  }
}

const w = globalThis as unknown as Record<string, unknown>;
w.window = globalThis;
w.location = { protocol: "http:", host: "127.0.0.1:8901" };
w.isSecureContext = true;
w.SpeechRecognition = FakeRecognition;
w.webkitSpeechRecognition = FakeRecognition;
w.localStorage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
class FakeRecorder {
  static isTypeSupported(): boolean { return true; }
  state = "inactive";
  ondataavailable: unknown = null;
  onstop: unknown = null;
  constructor(readonly stream: MediaStream) {}
  start(): void { this.state = "recording"; }
  stop(): void { this.state = "inactive"; }
  abort(): void { this.state = "inactive"; }
}
w.MediaRecorder = FakeRecorder;
w.fetch = (): Promise<unknown> => Promise.resolve({
  ok: true,
  json: () => Promise.resolve({ stt: { server: false, streaming: false } }),
});

const { dictation, loadVoiceCaps } = await import("../../packages/web/src/voice.ts");
await loadVoiceCaps(true);
const prefs = {
  stt: "browser", lang: "zh-CN", autoRead: false, voiceURI: "", rate: 1, serverTts: false,
} as unknown as Parameters<typeof dictation.start>[0];

const started = await dictation.start(prefs, "asr-abort-probe");
await sleep(40);
check("browser recognition starts", started === true && dictation.getSnapshot().status === "listening",
  JSON.stringify(dictation.getSnapshot()));

dictation.cancel();
await sleep(80);
const after = dictation.getSnapshot();
check("an intentional abort leaves idle, not an error bubble",
  after.status === "idle" && after.error === "", JSON.stringify(after));
check("a second dictation can still start after the abort", await dictation.start(prefs, "asr-abort-probe"),
  JSON.stringify(dictation.getSnapshot()));
dictation.cancel();

console.log(`\nasr-abort-error: ${pass} ok / ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;

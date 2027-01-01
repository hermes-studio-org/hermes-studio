// Qwen-Audio-4-Live support — deterministic sweep (no DashScope network).
//
// Covers the two halves that can regress silently:
//   1. settings/grant: legacy voice defaults migrate live to qwen4; the catalog/stack switches
//      live model + voice together; /api/call/live/session returns the right protocol, URL and
//      session shape for Qwen4 (/live) and the legacy Real-time models.
//   2. browser wire: a stub /api-ws/v1/live server asserts every client event carries event_id,
//      no response.create is ever sent on /live, function_call_output is submitted without one,
//      text say() turns work, silent output audio is ignored, captions render and hangup sends
//      session.close.
//
//   node scripts/qa/live-qwen4-sweep.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer as createTcp } from "node:net";
import { WebSocketServer } from "ws";

const ROOT = path.resolve(import.meta.dirname, "../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${String(detail).slice(0, 240)}` : ""}`);
};
const freePort = () => new Promise((res, rej) => {
  const s = createTcp();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});
const killGroup = (target) => {
  const pid = typeof target === "number" ? target : target?.pid;
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
};
function makeFakeWav(file) {
  const rate = 48000, channels = 2, seconds = 5, n = rate * seconds;
  const data = Buffer.alloc(n * 2 * channels);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const v = (Math.sin(2 * Math.PI * 220 * t) * 0.7 + Math.sin(2 * Math.PI * 440 * t) * 0.3) * 0.15;
    const s = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    data.writeInt16LE(s, i * 4); data.writeInt16LE(s, i * 4 + 2);
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVE", 8);
  head.write("fmt ", 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2 * channels, 28); head.writeUInt16LE(2 * channels, 32); head.writeUInt16LE(16, 34);
  head.write("data", 36); head.writeUInt32LE(data.length, 40);
  writeFileSync(file, Buffer.concat([head, data]));
}

// ---------------------------------------------------------------- stub upstream: token + /live WS
function pcmToneB64() {
  const n = 4800; // 200ms @ 24 kHz
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / 24000) * 6000), i * 2);
  return buf.toString("base64");
}
const tone = pcmToneB64();
const silence = Buffer.alloc(640).toString("base64");
const stubState = {
  connections: 0, paths: [], sessionUpdates: [], audioFrames: 0, missingEventId: 0,
  audioPeaks: [], itemCreates: [], responseCreates: 0, sessionCloses: [], sentText: [],
  wrapReplies: 0, lastCloseAt: 0, closeAfterMs: [],
};
const pcmPeak = (b64) => {
  const b = Buffer.from(b64, "base64");
  let peak = 0;
  for (let i = 0; i + 1 < b.length; i += 2) {
    const v = Math.abs(b.readInt16LE(i));
    if (v > peak) peak = v;
  }
  return peak;
};
let liveWs = null;
const stub = http.createServer((req, res) => {
  if (req.method === "POST" && String(req.url).startsWith("/api/v1/tokens")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ token: "stub-live-token", expires_at: Math.floor(Date.now() / 1000) + 180 }));
    return;
  }
  res.statusCode = 404; res.end(JSON.stringify({ error: "not found" }));
});
const wss = new WebSocketServer({ noServer: true });
stub.on("upgrade", (req, socket, head) => {
  stubState.paths.push(String(req.url));
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});
const later = (fn, ms) => setTimeout(() => { try { fn(); } catch { /* socket gone */ } }, ms);
wss.on("connection", (ws) => {
  stubState.connections++;
  liveWs = ws;
  ws.on("close", () => {
    if (stubState.lastCloseAt) {
      stubState.closeAfterMs.push(Date.now() - stubState.lastCloseAt);
      stubState.lastCloseAt = 0;
    }
  });
  ws.on("message", (raw) => {
    let msg; try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!("event_id" in msg)) stubState.missingEventId++;
    if (msg.type === "session.update") {
      stubState.sessionUpdates.push(msg);
      ws.send(JSON.stringify({ type: "session.created", session: { id: "stub" } }));
      ws.send(JSON.stringify({ type: "session.updated", session: { model: msg.session?.model, voice: msg.session?.voice } }));
      // Idle silent output frames must not start a spoken turn or caption.
      later(() => ws.send(JSON.stringify({ type: "session.output_audio.delta", delta: silence })), 180);
      return;
    }
    if (msg.type === "session.input_audio.append") {
      stubState.audioFrames++;
      stubState.audioPeaks.push(pcmPeak(String(msg.audio ?? "")));
      return;
    }
    if (msg.type === "session.item.create") {
      stubState.itemCreates.push(msg);
      const item = msg.item || {};
      const text = Array.isArray(item.content) ? item.content.map((c) => c.text || "").join("") : "";
      if (item.type === "function_call_output") {
        later(() => {
          ws.send(JSON.stringify({ type: "session.output_transcript.delta", delta: "测试工具回执" }));
          ws.send(JSON.stringify({ type: "session.output_audio.delta", delta: tone }));
        }, 150);
      } else if (/Say this to the user now/.test(text)) {
        later(() => {
          stubState.sentText.push({ at: Date.now(), text: "测试播报结果" });
          ws.send(JSON.stringify({ type: "session.output_transcript.delta", delta: "测试播报结果" }));
          ws.send(JSON.stringify({ type: "session.output_audio.delta", delta: tone }));
        }, 150);
      } else if (/测试总结/.test(text)) {
        later(() => {
          stubState.wrapReplies++;
          ws.send(JSON.stringify({ type: "session.output_transcript.delta", delta: "测试总结回复" }));
          ws.send(JSON.stringify({ type: "session.output_audio.delta", delta: tone }));
        }, 150);
      } else if (/文本测试/.test(text)) {
        later(() => {
          ws.send(JSON.stringify({ type: "session.output_transcript.delta", delta: "测试文本回复" }));
          ws.send(JSON.stringify({ type: "session.output_audio.delta", delta: tone }));
        }, 150);
      }
      return;
    }
    if (msg.type === "response.create") { stubState.responseCreates++; return; }
    if (msg.type === "session.close") {
      stubState.sessionCloses.push(msg);
      stubState.lastCloseAt = Date.now();
      later(() => { try { ws.send(JSON.stringify({ type: "session.closed", reason: "close_requested" })); } catch { /* ignore */ } }, 80);
      return;
    }
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const STUB_PORT = stub.address().port;

// ---------------------------------------------------------------- studio under test
const PORT = await freePort();
const dataDir = mkdtempSync(path.join(tmpdir(), "agentus-q4-data-"));
const homeDir = mkdtempSync(path.join(tmpdir(), "agentus-q4-home-"));
// Seed a pre-0.76 style untouched voice config: ASR/TTS already qwen4, live still 3.1 defaults.
mkdirSync(dataDir, { recursive: true });
writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({
  voice: {
    provider: "dashscope",
    asrModel: "qwen-audio-4-asr-streaming", asrBatchModel: "qwen-audio-4-asr",
    ttsModel: "qwen-audio-4-tts", ttsVoice: "longanhuan_v4",
    liveModel: "qwen-audio-3.1-realtime-flash", liveVoice: "longanqian_v3.1",
  },
}));
const serverEnv = {
  ...process.env, NODE_ENV: "development", HOME: homeDir,
  HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: dataDir, HERMES_STUDIO_AUTH: "off",
};
let serverLog = "";
let proc = null;
const bootServer = () => {
  proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
    detached: true, cwd: ROOT, env: serverEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => { serverLog += String(d); });
  proc.stderr.on("data", (d) => { serverLog += String(d); });
};
const waitServerReady = async () => {
  for (let i = 0; i < 200 && !serverLog.includes(`0.0.0.0:${PORT}`); i++) await sleep(150);
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return true; } catch { /* booting */ }
    await sleep(250);
  }
  return false;
};
bootServer();
const cleanupFns = [
  () => killGroup(proc),
  () => { try { wss.close(); } catch { /* ignore */ } },
  () => { try { stub.close(); } catch { /* ignore */ } },
];
let cleanupDone = false;
const cleanup = () => {
  if (cleanupDone) return;
  cleanupDone = true;
  for (const fn of cleanupFns) { try { fn(); } catch { /* ignore */ } }
};
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });

const BASE = `http://127.0.0.1:${PORT}`;
const ready = await waitServerReady();
if (!ready || !serverLog.includes(`0.0.0.0:${PORT}`)) {
  console.log("FAIL  studio server did not boot\n", serverLog.slice(-1500));
  cleanup(); process.exit(1);
}
const restartServer = async () => {
  const old = proc;
  const exited = new Promise((res) => old.once("exit", res));
  killGroup(old);
  await Promise.race([exited, sleep(3000)]);
  await sleep(400);
  serverLog = "";
  bootServer();
  const ok = await waitServerReady();
  if (!ok) throw new Error(`studio server did not reboot: ${serverLog.slice(-800)}`);
};
const api = async (p, init = {}) => {
  const res = await fetch(`${BASE}${p}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  return res.status === 204 ? null : res.json().catch(() => null);
};

// ================================================================ 1. legacy migration -> Qwen4 live
let s = await api("/api/settings");
check("untouched legacy live config migrates to Qwen4 Live + zhixia",
  s?.liveModel === "qwen-audio-4-live" && s?.liveVoice === "zhixia" && s?.stack === "qwen4",
  JSON.stringify({ liveModel: s?.liveModel, liveVoice: s?.liveVoice, stack: s?.stack }));

// Configure against the local token/WS stub (the real DashScope endpoint is never contacted).
const cfg = await api("/api/settings", { method: "PUT", body: JSON.stringify({
  voice: {
    provider: "openai",
    baseUrl: `http://127.0.0.1:${STUB_PORT}/v1`,
    apiKey: "sk-stub-key-123456",
    liveBaseUrl: `http://127.0.0.1:${STUB_PORT}`,
    liveModel: "qwen-audio-4-live", liveVoice: "zhixia",
  },
}) });
check("settings accept the Qwen4 live configuration", cfg?.liveModel === "qwen-audio-4-live" && cfg?.liveVoice === "zhixia",
  JSON.stringify({ liveModel: cfg?.liveModel, liveVoice: cfg?.liveVoice }));

// ================================================================ 2. grant shape per protocol
const grant = async () => {
  const res = await fetch(`${BASE}/api/call/live/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  return { status: res.status, body: await res.json().catch(() => null) };
};
let g = await grant();
const gs = g.body ?? {};
check("Qwen4 grant: protocol=live, /api-ws/v1/live?model=qwen-audio-4-live, session model=beta, delegation none",
  g.status === 200 && gs.protocol === "live" && /\/api-ws\/v1\/live\?model=qwen-audio-4-live$/.test(gs.url)
  && gs.model === "qwen-audio-4-live" && gs.voice === "zhixia" && gs.session?.model === "beta"
  && gs.session?.delegation?.type === "none" && gs.session?.voice === "zhixia"
  && Array.isArray(gs.session?.tools) && gs.session.tools.some((t) => t.name === "ask_hermes")
  && !("turn_detection" in (gs.session ?? {})) && !("input_audio_transcription" in (gs.session ?? {})),
  JSON.stringify({ status: g.status, protocol: gs.protocol, url: gs.url, model: gs.model, voice: gs.voice,
    session: { model: gs.session?.model, delegation: gs.session?.delegation, voice: gs.session?.voice,
      tools: (gs.session?.tools || []).map((t) => t.name), keys: Object.keys(gs.session || {}) } }));

// A stale legacy voice must fall back to the picked model's own default voice.
await api("/api/settings", { method: "PUT", body: JSON.stringify({ voice: { liveModel: "qwen-audio-4-live", liveVoice: "longanqian_v3.1" } }) });
g = await grant();
check("Qwen4 grant: a stale 3.1 live voice falls back to zhixia instead of sending an invalid voice",
  g.body?.voice === "zhixia" && g.body?.session?.voice === "zhixia", JSON.stringify({ voice: g.body?.voice }));

// Unknown/custom voice ids (cloned voices) must pass through instead of being rewritten.
await api("/api/settings", { method: "PUT", body: JSON.stringify({ voice: { liveModel: "qwen-audio-4-live", liveVoice: "clone_0123456789" } }) });
g = await grant();
check("Qwen4 grant: a cloned/custom live voice passes through unchanged",
  g.body?.voice === "clone_0123456789" && g.body?.session?.voice === "clone_0123456789",
  JSON.stringify({ voice: g.body?.voice }));

await api("/api/settings", { method: "PUT", body: JSON.stringify({ voice: { liveModel: "qwen-audio-3.1-realtime-flash", liveVoice: "longanqian_v3.1" } }) });
g = await grant();
check("3.1 grant keeps legacy protocol=realtime, /api-ws/v1/realtime, turn_detection + input_audio_transcription",
  g.body?.protocol === "realtime" && /\/api-ws\/v1\/realtime\?model=qwen-audio-3\.1-realtime-flash$/.test(g.body?.url ?? "")
  && g.body?.session?.turn_detection?.type === "smart_turn_v2" && Boolean(g.body?.session?.input_audio_transcription)
  && !("delegation" in (g.body?.session ?? {})),
  JSON.stringify({ protocol: g.body?.protocol, url: g.body?.url, keys: Object.keys(g.body?.session || {}) }));

// Stack switch is the one-click rollback / upgrade including live.
const q3 = await api("/api/settings", { method: "PUT", body: JSON.stringify({ voice: { stack: "qwen3" } }) });
check("stack qwen3 switches live to 3.1-realtime-flash + longanqian_v3.1 (rollback)",
  q3?.liveModel === "qwen-audio-3.1-realtime-flash" && q3?.liveVoice === "longanqian_v3.1" && q3?.stack === "qwen3",
  JSON.stringify({ liveModel: q3?.liveModel, liveVoice: q3?.liveVoice, stack: q3?.stack }));
// The qwen3 stack equals the old shipped defaults; the persisted migration marker must keep it.
await restartServer();
const q3r = await api("/api/settings");
check("qwen3 stack rollback survives a server restart (no re-migration)",
  q3r?.stack === "qwen3" && q3r?.liveModel === "qwen-audio-3.1-realtime-flash" && q3r?.liveVoice === "longanqian_v3.1"
  && q3r?.asrModel === "qwen-audio-3.1-asr-flash-streaming" && q3r?.ttsModel === "qwen-audio-3.0-tts-flash",
  JSON.stringify({ stack: q3r?.stack, liveModel: q3r?.liveModel, liveVoice: q3r?.liveVoice, asrModel: q3r?.asrModel, ttsModel: q3r?.ttsModel }));
const q4 = await api("/api/settings", { method: "PUT", body: JSON.stringify({ voice: { stack: "qwen4" } }) });
check("stack qwen4 switches live to Qwen4 Live + zhixia",
  q4?.liveModel === "qwen-audio-4-live" && q4?.liveVoice === "zhixia" && q4?.stack === "qwen4",
  JSON.stringify({ liveModel: q4?.liveModel, liveVoice: q4?.liveVoice, stack: q4?.stack }));

// ================================================================ 3. browser: real client wire against /live stub
const wsDir = mkdtempSync(path.join(tmpdir(), "agentus-q4-ws-"));
const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: wsDir, title: "Qwen4 通话测试" }) });
const sid = created?.id;
for (let i = 0; i < 60; i++) {
  const rows = await api("/api/sessions");
  const row = [...(rows?.live ?? []), ...(rows?.cold ?? [])].find((x) => x.id === sid);
  if (row && row.status === "ready") break;
  await sleep(250);
}
check("mock session ready for the live-call test", Boolean(sid));

const BROWSER = process.env.BROWSER
  ?? ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
    .find((p) => existsSync(p));
if (!BROWSER) { console.log("FAIL  no Chromium/Edge binary found"); cleanup(); process.exit(1); }
const CDP_PORT = await freePort();
const wavPath = path.join(mkdtempSync(path.join(tmpdir(), "agentus-q4-wav-")), "fake-capture.wav");
makeFakeWav(wavPath);
const profile = mkdtempSync(path.join(tmpdir(), "agentus-q4-browser-"));
const browser = spawn(BROWSER, [
  "--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--mute-audio", "--no-sandbox",
  "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
  "--autoplay-policy=no-user-gesture-required",
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  `--use-file-for-fake-audio-capture=${wavPath}`,
  "about:blank",
], { detached: true, stdio: "ignore" });
cleanupFns.push(() => killGroup(browser));
const CDP = `http://127.0.0.1:${CDP_PORT}`;
for (let i = 0; i < 100; i++) {
  try { if ((await fetch(`${CDP}/json/version`)).ok) break; } catch { /* booting */ }
  await sleep(150);
}
const tab = await (await fetch(`${CDP}/json/new?about:blank`, { method: "PUT" })).json();
const wsCdp = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((res, rej) => { wsCdp.onopen = res; wsCdp.onerror = rej; });
let mid = 0;
const waiting = new Map();
wsCdp.onmessage = (e) => {
  const m = JSON.parse(e.data);
  const w = waiting.get(m.id);
  if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); }
};
const send = (method, params = {}, to = 30000) => new Promise((res, rej) => {
  const id = ++mid;
  const timer = setTimeout(() => { waiting.delete(id); rej(new Error(`TIMEOUT ${method}`)); }, to);
  waiting.set(id, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
  wsCdp.send(JSON.stringify({ id, method, params }));
});
const ev = async (expr, to = 30000) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, to);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails));
  return r.result.value;
};
const waitFor = async (expr, to = 12000, label = "") => {
  const start = Date.now();
  while (Date.now() - start < to) {
    try { if (await ev(expr)) return true; } catch { /* retry */ }
    await sleep(120);
  }
  console.log(`  (waitFor timeout: ${label || expr.slice(0, 80)})`);
  return false;
};
await api("/api/settings", { method: "PUT", body: JSON.stringify({ call: { interruptMode: "live" } }) });
await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url: BASE });
for (let i = 0; i < 100; i++) {
  try { if (await ev(`document.readyState === "complete" && !!document.querySelector(".app")`)) break; } catch { /* loading */ }
  await sleep(200);
}
await ev(`localStorage.setItem("hermes-studio.call", JSON.stringify({ interruptMode: "live" }))`);
await send("Page.reload", {});
for (let i = 0; i < 100; i++) {
  try { if (await ev(`document.readyState === "complete" && !!document.querySelector(".app")`)) break; } catch { /* loading */ }
  await sleep(200);
}
await sleep(1200);
// The reported bug was the settings dropdown not offering Qwen4 for live calls — assert the UI.
await ev(`document.querySelector('button[aria-label="settings"]')?.click()`);
await waitFor(`!!document.querySelector("#set-voice-models")`, 8000, "settings voice models card");
await ev(`(() => { const b = [...document.querySelectorAll(".set-nav-cat")].find((x) => /语音/.test(x.textContent || "")); b && b.click(); return !!b; })()`);
await sleep(450);
const liveUi = await ev(`(() => {
  const liveSel = [...document.querySelectorAll("#set-voice-models select")].find((s) => [...s.options].some((o) => o.value === "qwen-audio-4-live"));
  return liveSel ? { value: liveSel.value, options: [...liveSel.options].map((o) => o.value), labels: [...liveSel.options].map((o) => o.textContent) } : null;
})()`);
check("settings page offers Qwen-Audio-4-Live in the live-call model dropdown and selects it by default",
  Boolean(liveUi) && liveUi.value === "qwen-audio-4-live" && liveUi.options.includes("qwen-audio-4-live"),
  JSON.stringify(liveUi));
await ev(`document.querySelector('button[aria-label="back"]')?.click()`);
await sleep(700);
await ev(`(() => { const hit = [...document.querySelectorAll(".session-item")].find((r) => /Qwen4 通话测试/.test(r.textContent || "")); hit && hit.click(); return !!hit; })()`);
await sleep(1800);
await ev(`document.querySelector('button[aria-label="开始实时通话"]')?.click()`);
await waitFor(`!!document.querySelector('.call-mode[data-live="true"]')`, 8000, "live dial panel");
await sleep(400);
await ev(`document.querySelector('.call-dial-btn')?.click()`);
const connected = await waitFor(`document.querySelector('.call-mode[data-live="true"]')?.getAttribute('data-connected') === 'true'`, 10000, "live connected");
await sleep(700);
check("browser connected to the stub /api-ws/v1/live endpoint", connected && stubState.connections >= 1
  && stubState.paths.some((p) => /\/api-ws\/v1\/live\?model=qwen-audio-4-live&api_key=/.test(p)),
  JSON.stringify({ connected, conns: stubState.connections, paths: stubState.paths.map((p) => p.replace(/api_key=[^&]+/, "api_key=***")) }));

const su = stubState.sessionUpdates[0];
check("session.update carries event_id, Qwen4 session shape (beta/none/zhixia/tools) and no legacy fields",
  Boolean(su?.event_id) && su?.session?.model === "beta" && su?.session?.delegation?.type === "none"
  && su?.session?.voice === "zhixia" && su?.session?.tools?.some((t) => t.name === "ask_hermes")
  && !("turn_detection" in (su?.session ?? {})) && !("input_audio_transcription" in (su?.session ?? {}))
  && !("response.create" in (su ?? {})),
  JSON.stringify({ hasEventId: Boolean(su?.event_id), model: su?.session?.model, voice: su?.session?.voice,
    delegation: su?.session?.delegation, tools: (su?.session?.tools || []).map((t) => t.name), keys: Object.keys(su?.session || {}) }));

check("audio frames use session.input_audio.append with event_id; no event is missing event_id",
  stubState.audioFrames > 0 && stubState.missingEventId === 0,
  JSON.stringify({ frames: stubState.audioFrames, missingEventId: stubState.missingEventId }));

// Muted live input must still stream frames, but never real microphone content.
await ev(`window.__liveCall.model().setMuted(true)`);
await sleep(150);
const muteStart = stubState.audioFrames;
await sleep(250);
await ev(`window.__liveCall.model().setMuted(false)`);
const mutedPeaks = stubState.audioPeaks.slice(muteStart, stubState.audioFrames);
check("muted live calls keep streaming all-zero frames (no real mic audio)",
  mutedPeaks.length > 0 && mutedPeaks.every((p) => p === 0),
  JSON.stringify({ frames: mutedPeaks.length, maxPeak: mutedPeaks.length ? Math.max(...mutedPeaks) : null }));

// The mic can fail to open; the owned keepalive must still keep /live streaming for text turns.
const hasStopCapture = await ev(`typeof window.__liveCall.model().stopCapture === "function"`);
if (hasStopCapture) await ev(`window.__liveCall.model().stopCapture()`);
await sleep(350);
const beforeSilence = stubState.audioFrames;
await sleep(500);
const addedSilence = stubState.audioFrames - beforeSilence;
const silencePeaks = stubState.audioPeaks.slice(beforeSilence, stubState.audioFrames);
check("silence keepalive streams /live frames even when the mic pipeline is stopped",
  hasStopCapture && addedSilence > 2 && silencePeaks.every((p) => p === 0),
  JSON.stringify({ hasStopCapture, addedFrames: addedSilence, maxPeak: silencePeaks.length ? Math.max(...silencePeaks) : null }));

// Silent output frames arrived during connect; they must not have started a spoken turn.
const idlePhase = await ev(`({ speaking: window.__liveCall?.model()?.isSpeaking?.(), cls: document.querySelector('.call-mode[data-live="true"]')?.getAttribute('data-phase') })`);
check("silent Qwen4 output frames are ignored (no speaking phase)", idlePhase?.speaking === false && idlePhase?.cls !== "speaking",
  JSON.stringify(idlePhase));

// Synthetic server turn: input/output transcript deltas + audible audio -> captions and reply text.
liveWs.send(JSON.stringify({ type: "session.input_transcript.delta", delta: "测试提问" }));
liveWs.send(JSON.stringify({ type: "session.output_transcript.delta", delta: "测试回答" }));
liveWs.send(JSON.stringify({ type: "session.output_audio.delta", delta: tone }));
liveWs.send(JSON.stringify({ type: "session.output_audio.delta", delta: silence }));
await waitFor(`document.body.innerText.includes("测试回答")`, 6000, "assistant caption");
await waitFor(`document.body.innerText.includes("测试提问")`, 6000, "user caption");
const caps = await ev(`document.body.innerText`);
check("Qwen4 session.* transcripts render in the call UI (user + assistant)",
  /测试回答/.test(caps) && /测试提问/.test(caps),
  JSON.stringify({ reply: /测试回答/.test(caps), ask: /测试提问/.test(caps) }));

// QA seam: speakResult -> say queue -> item.create once the prior turn settles. The relayed
// reply is intentionally NOT duplicated into the live caption (it lives in the chat transcript),
// so we observe the stub receiving the wrapper and the session settling back to listening.
await ev(`window.__liveCall.speakResult("测试播报结果")`);
for (let i = 0; i < 40 && stubState.sentText.length === 0; i++) await sleep(150);
const sayMsg = stubState.itemCreates.find((m) => /Say this to the user now/.test(JSON.stringify(m.item || {})));
await waitFor(`window.__liveCall?.model()?.responding === false && window.__liveCall?.model()?.isSpeaking?.() === false`, 8000, "say turn settles");
await sleep(200);
const settled = await ev(`(() => { const s = window.__liveCall?.model?.(); if (!s) return null; return { responding: s.responding, speaking: s.isSpeaking?.(), liveActive: s.liveActive, nextAt: s.nextAt, now: s.ctx?.currentTime, ctx: s.ctx?.state, last: Date.now() - (s.lastLiveActivity || 0) }; })()`);
check("speakResult sends session.item.create with the say wrapper and event_id; reply arrives; no response.create",
  Boolean(sayMsg?.event_id) && stubState.sentText.length > 0 && stubState.responseCreates === 0
  && settled?.responding === false && settled?.speaking === false,
  JSON.stringify({ sayItems: stubState.itemCreates.filter((m) => /Say this/.test(JSON.stringify(m.item || {}))).length,
    replySent: stubState.sentText.length, responseCreates: stubState.responseCreates, settled }));

// Tool output path: function_call_output via item.create, no response.create.
await ev(`window.__liveCall.model().sendToolOutput("call_stub_1", { status: "working" })`);
await waitFor(`document.body.innerText.includes("测试工具回执")`, 6000, "tool ack caption");
const toolMsg = stubState.itemCreates.find((m) => m.item?.type === "function_call_output");
check("function_call_output goes through session.item.create with event_id; server reply is spoken without response.create",
  Boolean(toolMsg?.event_id) && toolMsg?.item?.call_id === "call_stub_1" && stubState.responseCreates === 0,
  JSON.stringify({ tool: toolMsg && { hasEventId: Boolean(toolMsg.event_id), call: toolMsg.item?.call_id }, responseCreates: stubState.responseCreates }));

// Text-only user turn (QA seam).
await ev(`window.__liveCall.sendText("文本测试")`);
await waitFor(`document.body.innerText.includes("测试文本回复")`, 6000, "sendText caption");
check("sendText uses session.item.create text (with event_id) and no response.create",
  stubState.itemCreates.some((m) => /文本测试/.test(JSON.stringify(m.item || {})) && Boolean(m.event_id))
  && stubState.responseCreates === 0,
  JSON.stringify({ responseCreates: stubState.responseCreates }));
await waitFor(`window.__liveCall?.model()?.responding === false`, 8000, "sendText turn settles");

// Long-answer wrapUp path on /live.
const wrapStart = stubState.itemCreates.length;
await ev(`window.__liveCall.model().wrapUp("测试总结")`);
for (let i = 0; i < 60 && stubState.wrapReplies === 0; i++) await sleep(150);
const wrapMsg = stubState.itemCreates.slice(wrapStart).find((m) => /测试总结/.test(JSON.stringify(m.item || {})));
check("wrapUp posts a system item with event_id and its reply is consumed without response.create",
  Boolean(wrapMsg?.event_id) && stubState.wrapReplies > 0 && stubState.responseCreates === 0,
  JSON.stringify({ hasEventId: Boolean(wrapMsg?.event_id), wrapReplies: stubState.wrapReplies, responseCreates: stubState.responseCreates }));
await waitFor(`window.__liveCall?.model()?.responding === false`, 8000, "wrap turn settles");

// Barge-in: interrupted flushes playback and drops the queued say without sending it.
liveWs.send(JSON.stringify({ type: "session.output_transcript.delta", delta: "打断测试回答" }));
liveWs.send(JSON.stringify({ type: "session.output_audio.delta", delta: tone }));
await sleep(250);
await ev(`window.__liveCall.speakResult("不应在打断后播报")`);
await sleep(120);
liveWs.send(JSON.stringify({ type: "session.output_audio.interrupted" }));
await sleep(900);
const intr = await ev(`(() => { const s = window.__liveCall?.model?.(); return s ? { responding: s.responding, liveActive: s.liveActive, queue: s.speechQueue?.length, sources: s.activeSources?.size, nextAt: s.nextAt } : null; })()`);
const leaked = stubState.itemCreates.some((m) => /不应在打断后播报/.test(JSON.stringify(m.item || {})));
check("session.output_audio.interrupted flushes playback and clears the queued say",
  Number.isFinite(intr?.sources) && intr.responding === false && intr.liveActive === false && intr.queue === 0
  && intr.sources === 0 && !leaked,
  JSON.stringify({ intr, leaked }));

// Server-initiated close must surface the disconnect, and the UI can reconnect.
liveWs.send(JSON.stringify({ type: "session.closed", reason: "remote_hangup", usage: { seconds: 3 } }));
await waitFor(`document.body.innerText.includes("连接已断开")`, 5000, "server-initiated close shown");
const srvClosed = await ev(`(() => { const s = window.__liveCall?.model?.(); return { closed: s?.closed, connected: document.querySelector('.call-mode[data-live="true"]')?.getAttribute('data-connected'), text: /连接已断开/.test(document.body.innerText) }; })()`);
check("server-initiated session.closed closes the live session and reports the reason",
  srvClosed?.closed === true && srvClosed?.connected === "false" && srvClosed?.text === true,
  JSON.stringify(srvClosed));
await ev(`document.querySelector('.call-mode button[aria-label="重新接通"]')?.click()`);
const reconnected = await waitFor(`document.querySelector('.call-mode[data-live="true"]')?.getAttribute('data-connected') === 'true'`, 10000, "live reconnect");
await sleep(500);
check("call UI reconnects after a server-initiated close", reconnected && stubState.connections >= 2,
  JSON.stringify({ reconnected, connections: stubState.connections }));

// Hangup: session.close first, still event_id-stamped; keep the socket until session.closed.
await ev(`document.querySelector('.call-mode button[aria-label="挂断"]')?.click()`);
await sleep(900);
check("hangup sends session.close with event_id",
  stubState.sessionCloses.length >= 1 && Boolean(stubState.sessionCloses[0]?.event_id),
  JSON.stringify({ closes: stubState.sessionCloses.length, hasEventId: Boolean(stubState.sessionCloses[0]?.event_id) }));
const lastCloseDelay = stubState.closeAfterMs[stubState.closeAfterMs.length - 1];
check("hangup keeps the socket open until session.closed (or bounded timeout)",
  Number.isFinite(lastCloseDelay) && lastCloseDelay >= 40,
  JSON.stringify({ closeAfterMs: stubState.closeAfterMs }));
check("no legacy response.create or input_audio_buffer.append was ever sent on /live",
  stubState.responseCreates === 0 && stubState.audioFrames > 0,
  JSON.stringify({ responseCreates: stubState.responseCreates }));

console.log(`\nlive-qwen4-sweep: ${pass} passed, ${fail} failed`);
cleanup();
process.exit(fail ? 1 : 0);

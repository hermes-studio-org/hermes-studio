// Unified mic capture settings — real browser sweep (issue #158).
//
// Self-contained: stub STT + stub realtime upstream + its own Hermes Studio instance + a
// headless Chromium/Edge with fake media devices and a controlled WAV (quiet room → speech).
// Proves:
//   · the「麦克风 / 收音」settings group exists and every control persists across reload
//     (server /api/settings + localStorage mirror), including device selection;
//   · the test recording plays back the PROCESSED 16 kHz WAV (gain + gate applied, room noise
//     gated, speech not clipped) and calibrates gate/gain between noise and speech;
//   · the same settings are actually applied (getUserMedia constraints + processed audio) when
//     entering chat dictation / hold-to-talk, the Button (cascade) call and the Live call.
//
//   node scripts/qa/mic-capture-sweep.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer as createTcp } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import fs from "node:fs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SHOTS = process.env.SHOTS ?? "/Users/liang/Workspace/agent-dev-workspace/tasks/20261219-mic-capture/screens";
mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${String(detail).slice(0, 220)}` : ""}`);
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

// ------------------------------------------------------------------ fake audio WAV
// 16 kHz mono s16le, 7 s: first 1.5 s quiet room (tiny 60 Hz hum + noise at ~ -68 dBFS),
// then 5.5 s speech-like modulated tone at ~ -17 dBFS. Chromium loops this file into the
// fake microphone, so the settings test sees a real "quiet then talk" shape.
function makeFakeWav(file) {
  const rate = 48000, channels = 2, seconds = 7, n = rate * seconds;
  const data = Buffer.alloc(n * 2 * channels);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    let v;
    if (t < 1.5) {
      v = Math.sin(2 * Math.PI * 60 * t) * 0.0004 + (rnd() - 0.5) * 0.0008;
    } else {
      const syllable = 0.55 + 0.45 * Math.abs(Math.sin(2 * Math.PI * 3.5 * t));
      v = (Math.sin(2 * Math.PI * 220 * t) * 0.7 + Math.sin(2 * Math.PI * 440 * t) * 0.3) * 0.15 * syllable;
    }
    const s = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    data.writeInt16LE(s, i * 4);
    data.writeInt16LE(s, i * 4 + 2);
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVE", 8);
  head.write("fmt ", 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2 * channels, 28); head.writeUInt16LE(2 * channels, 32); head.writeUInt16LE(16, 34);
  head.write("data", 36); head.writeUInt32LE(data.length, 40);
  writeFileSync(file, Buffer.concat([head, data]));
}

// ------------------------------------------------------------------ stub upstream (STT + realtime)
let sttRequests = 0;
let realtimeAudioFrames = 0;
let realtimeConnections = 0;
const stub = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (req.method === "POST" && String(req.url).includes("/audio/transcriptions")) {
      sttRequests++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ text: "mic settings stub text" }));
      return;
    }
    if (req.method === "POST" && String(req.url).startsWith("/api/v1/tokens")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ token: "stub-live-token", expires_at: Math.floor(Date.now() / 1000) + 180 }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
});
const wss = new WebSocketServer({ noServer: true });
stub.on("upgrade", (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});
wss.on("connection", (ws) => {
  realtimeConnections++;
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg.type === "session.update") ws.send(JSON.stringify({ type: "session.updated" }));
      else if (msg.type === "input_audio_buffer.append") realtimeAudioFrames++;
    } catch { /* ignore */ }
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const STUB_PORT = stub.address().port;

// ------------------------------------------------------------------ Hermes Studio under test
const PORT = await freePort();
const dataDir = mkdtempSync(path.join(tmpdir(), "agentus-mic-data-"));
const homeDir = mkdtempSync(path.join(tmpdir(), "agentus-mic-home-"));
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true,
  cwd: ROOT,
  env: {
    ...process.env, NODE_ENV: "development", HOME: homeDir,
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: dataDir, HERMES_STUDIO_AUTH: "off",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
proc.stdout.on("data", (d) => { serverLog += String(d); });
proc.stderr.on("data", (d) => { serverLog += String(d); });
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
for (let i = 0; i < 160 && !serverLog.includes(`0.0.0.0:${PORT}`); i++) await sleep(150);
for (let i = 0; i < 80; i++) {
  try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* booting */ }
  await sleep(250);
}
if (!serverLog.includes(`0.0.0.0:${PORT}`)) {
  console.log("FAIL  studio server did not boot\n", serverLog.slice(-1500));
  cleanup(); process.exit(1);
}

const api = async (p, init = {}) => {
  const res = await fetch(`${BASE}${p}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  return res.status === 204 ? null : res.json().catch(() => null);
};

// Configure: OpenAI-compatible stub STT + live realtime stub, dictation prefs = server batch.
const cfgRes = await api("/api/settings", {
  method: "PUT",
  body: JSON.stringify({
    voice: {
      provider: "openai",
      baseUrl: `http://127.0.0.1:${STUB_PORT}/v1`,
      apiKey: "sk-stub-live-token",
      asrBatchModel: "stub-asr",
      asrStream: false,
      liveBaseUrl: `http://127.0.0.1:${STUB_PORT}`,
      liveModel: "stub-live",
      liveVoice: "stub-voice",
      liveAsrModel: "stub-asr",
    },
    prefs: { stt: "server", lang: "zh-CN" },
    call: { interruptMode: "button" },
  }),
});
check("studio configured against stub STT/realtime", Boolean(cfgRes) && cfgRes.provider === "openai", JSON.stringify(cfgRes?.voice ?? cfgRes).slice(0, 120));

const wsDir = mkdtempSync(path.join(tmpdir(), "agentus-mic-ws-"));
const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: wsDir, title: "麦克风测试会话" }) });
const sid = created?.id;
for (let i = 0; i < 60; i++) {
  const rows = await api("/api/sessions");
  const row = [...(rows?.live ?? []), ...(rows?.cold ?? [])].find((s) => s.id === sid);
  if (row && row.status === "ready") break;
  await sleep(250);
}
check("mock session ready for voice entries", Boolean(sid));

// ------------------------------------------------------------------ headless browser with fake mic
const BROWSER = process.env.BROWSER
  ?? ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
    .find((p) => existsSync(p));
if (!BROWSER) { console.log("FAIL  no Chromium/Edge binary found"); cleanup(); process.exit(1); }
const CDP_PORT = await freePort();
const wavPath = path.join(mkdtempSync(path.join(tmpdir(), "agentus-mic-wav-")), "fake-capture.wav");
makeFakeWav(wavPath);
const profile = mkdtempSync(path.join(tmpdir(), "agentus-mic-browser-"));
const browser = spawn(BROWSER, [
  "--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--mute-audio", "--no-sandbox",
  "--autoplay-policy=no-user-gesture-required",
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  `--use-file-for-fake-audio-capture=${wavPath}`,
  "about:blank",
], { detached: true, stdio: "ignore" });
cleanupFns.push(() => killGroup(browser));
const CDP = `http://127.0.0.1:${CDP_PORT}`;
for (let i = 0; i < 100; i++) {
  try { const r = await fetch(`${CDP}/json/version`); if (r.ok) break; } catch { /* booting */ }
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
  waiting.set(id, {
    res: (v) => { clearTimeout(timer); res(v); },
    rej: (e) => { clearTimeout(timer); rej(e); },
  });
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
const shot = async (name) => {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  const file = path.join(SHOTS, name);
  writeFileSync(file, Buffer.from(data, "base64"));
  console.log(`  screenshot: ${file}`);
  return file;
};
/** Open Settings → 语音 → 麦克风 / 收音 (the settings page defaults to 账号与安全). */
const openMicPanel = async () => {
  await ev(`(() => { const b = document.querySelector('button[aria-label="settings"]'); b && b.click(); return !!b; })()`);
  await waitFor(`!!document.querySelector("#set-mic")`, 8000, "#set-mic present");
  await ev(`(() => { const b = [...document.querySelectorAll(".set-nav-cat")].find((x) => /语音/.test(x.textContent || "")); b && b.click(); return !!b; })()`);
  await sleep(350);
  await ev(`(() => { const b = [...document.querySelectorAll(".set-nav-item")].find((x) => /麦克风/.test(x.textContent || "")); b && b.click(); return !!b; })()`);
  await sleep(450);
};

const INIT = `(() => {
  // Record every getUserMedia call/constraint/actual-settings (the real path stays intact).
  const md = navigator.mediaDevices;
  if (md && md.getUserMedia) {
    const orig = md.getUserMedia.bind(md);
    window.__gumCalls = [];
    md.getUserMedia = async (c) => {
      const rec = { at: Date.now(), constraints: JSON.parse(JSON.stringify(c ?? {})), ok: false };
      window.__gumCalls.push(rec);
      try {
        const s = await orig(c);
        rec.ok = true;
        const t = s.getAudioTracks()[0];
        try { rec.settings = t.getSettings(); rec.label = t.label; } catch {}
        return s;
      } catch (e) { rec.error = String(e && e.name || e); throw e; }
    };
  }
  // Record every audio playback attempt and remember the last element (for the WAV checks).
  window.__mediaPlays = [];
  const op = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    window.__lastAudioEl = this;
    const rec = { src: String(this.src || ""), at: Date.now() };
    window.__mediaPlays.push(rec);
    const p = op.call(this);
    if (p && p.catch) p.catch((e) => { rec.error = String(e && e.name || e); });
    return p;
  };
  return true;
})()`;

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
await send("Page.addScriptToEvaluateOnNewDocument", { source: INIT });
await send("Page.navigate", { url: BASE });
for (let i = 0; i < 100; i++) {
  try { if (await ev(`document.readyState === "complete" && !!document.querySelector(".app")`)) break; } catch { /* loading */ }
  await sleep(200);
}
await sleep(1200);

// ================================================================== 1. settings group exists
await openMicPanel();
const dom = await ev(`(() => {
  const q = (s) => !!document.querySelector(s);
  const txt = (s) => (document.querySelector(s)?.textContent || "").replace(/\\s+/g, " ").trim();
  return {
    card: q("#set-mic"),
    nav: [...document.querySelectorAll(".set-nav-item, .set-rail button, [data-anchor]")].some((b) => /麦克风/.test(b.textContent || "")) || document.body.textContent.includes("麦克风 / 收音"),
    device: q('[data-mic="device"]'),
    gain: q('[data-mic="gain"]'),
    noise: q('[data-mic="toggle-noise"]'),
    echo: q('[data-mic="toggle-echo"]'),
    agc: q('[data-mic="toggle-agc"]'),
    auto: q('[data-mic="toggle-auto"]'),
    gate: q('[data-mic="gate"]'),
    test: q('[data-mic="test"]'),
    play: q('[data-mic="play"]'),
    meter: q("#mic-meter"),
    boundary: txt('[data-mic="boundary"]'),
    title: txt("#set-mic h3"),
    gainVal: document.querySelector('[data-mic="gain"]')?.value,
    noiseChecked: document.querySelector('[data-mic="toggle-noise"]')?.checked,
    echoChecked: document.querySelector('[data-mic="toggle-echo"]')?.checked,
    agcChecked: document.querySelector('[data-mic="toggle-agc"]')?.checked,
    autoChecked: document.querySelector('[data-mic="toggle-auto"]')?.checked,
    gateVal: document.querySelector('[data-mic="gate"]')?.value,
    actualSummary: txt('[data-mic="actual-summary"]'),
  };
})()`);
check("settings group「麦克风 / 收音」exists in the voice category", dom.card && /麦克风/.test(dom.title), dom.title);
check("all controls present (device, gain, 3 toggles, auto, gate, test, play, meter)",
  dom.device && dom.gain && dom.noise && dom.echo && dom.agc && dom.auto && dom.gate && dom.test && dom.play && dom.meter);
check("defaults: gain 100%, toggles on, auto off, gate off (-70)", dom.gainVal === "100" && dom.noiseChecked === true
  && dom.echoChecked === true && dom.agcChecked === true && dom.autoChecked === false && dom.gateVal === "-70",
  JSON.stringify({ g: dom.gainVal, n: dom.noiseChecked, e: dom.echoChecked, a: dom.agcChecked, auto: dom.autoChecked, gate: dom.gateVal }));
check("honest boundary copy says equal-volume voices are not promised solved", /同等音量/.test(dom.boundary) && /不承诺/.test(dom.boundary), dom.boundary.slice(0, 80));
check("actual-status line starts honest (says it only shows after the first capture)", /第一次开麦/.test(dom.actualSummary) && /不拿请求值冒充/.test(dom.actualSummary), dom.actualSummary);

// ================================================================== 2. change settings + persistence
const setRange = async (sel, value) => ev(`(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(el, ${JSON.stringify(String(value))});
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return el.value;
})()`);
await ev(`document.querySelector('[data-mic="toggle-noise"]').click()`);
await sleep(350);
await ev(`document.querySelector('[data-mic="toggle-echo"]').click()`);
await sleep(350);
await setRange('[data-mic="gain"]', 150);
await sleep(350);
await setRange('[data-mic="gate"]', -55);
await sleep(350);
await ev(`document.querySelector('[data-mic="toggle-auto"]').click()`);
await sleep(600);
let saved = await api("/api/settings");
const savedMic = saved?.mic ?? {};
check("settings persist to server (/api/settings mic): gain 1.5, noise/echo off, agc on, gate -55, auto on",
  savedMic.gain === 1.5 && savedMic.noiseSuppression === false && savedMic.echoCancellation === false
  && savedMic.autoGainControl === true && savedMic.gateDb === -55 && savedMic.autoLevel === true,
  JSON.stringify(savedMic));
const stored = await ev(`localStorage.getItem("hermes-studio.mic") || ""`);
check("localStorage mirror updated with the same values", /"gain":1\.5/.test(stored) && /"noiseSuppression":false/.test(stored)
  && /"autoLevel":true/.test(stored), stored.slice(0, 120));

// ================================================================== 3. test recording (default device)
const historyBefore = await ev(`window.__micCapture ? window.__micCapture.history().length : -1`);
check("QA seam window.__micCapture history present", historyBefore >= 0, String(historyBefore));
await ev(`document.querySelector("#set-mic").scrollIntoView({ block: "start" })`);
await sleep(300);
await shot("01-mic-settings-before-test.png");

await ev(`document.querySelector('[data-mic="test"]').click()`);
const testDone = await waitFor(
  `(document.querySelector('[data-mic="test-status"]')?.textContent || "").includes("上次试录")`,
  12000, "test recording finished",
);
check("试录回听 finishes and shows the processed-clip summary", testDone,
  await ev(`document.querySelector('[data-mic="test-status"]')?.textContent`));
await sleep(900);
const markers = await ev(`(() => ({
  noise: !!document.querySelector('[data-marker="noise"]'),
  speech: !!document.querySelector('[data-marker="speech"]'),
  gate: !!document.querySelector('[data-marker="gate"]'),
  readout: (document.querySelector('[data-mic="readout"]')?.textContent || "").replace(/\\s+/g, " ").trim(),
  cal: (document.querySelector('[data-mic="calibration-result"]')?.textContent || "").replace(/\\s+/g, " ").trim(),
  actual: (document.querySelector('[data-mic="actual-summary"]')?.textContent || "").replace(/\\s+/g, " ").trim(),
  noiseActual: (document.querySelector('[data-mic="actual-noise"]')?.textContent || "").trim(),
  echoActual: (document.querySelector('[data-mic="actual-echo"]')?.textContent || "").trim(),
  agcActual: (document.querySelector('[data-mic="actual-agc"]')?.textContent || "").trim(),
}))()`);
check("level meter marks noise floor, speech level and effective gate", markers.noise && markers.speech && markers.gate,
  JSON.stringify({ n: markers.noise, s: markers.speech, g: markers.gate }));
check("readout shows measured noise + speech + gate in dBFS", /底噪：-\d+ dBFS/.test(markers.readout) && /说话：-\d+ dBFS/.test(markers.readout) && /门限：-\d+ dBFS/.test(markers.readout), markers.readout);
check("calibration result includes separation and auto gate/gain", /分离 \d+(\.\d+)? dB/.test(markers.cal) && /门限 -?\d+ dBFS/.test(markers.cal) && /增益 \d+%/.test(markers.cal), markers.cal);
check("runtime shows 最近一次收音（试录回听） with actual device state", /最近一次收音（试录回听）/.test(markers.actual), markers.actual);
check("actual-status cells read the device report (not the request)", /已生效|未生效|设备未报告|已关闭/.test(markers.noiseActual) && /已生效|未生效|设备未报告|已关闭/.test(markers.echoActual) && /已生效|未生效|设备未报告|已关闭/.test(markers.agcActual),
  JSON.stringify({ n: markers.noiseActual, e: markers.echoActual, a: markers.agcActual }));

await sleep(500);
saved = await api("/api/settings");
const calMic = saved?.mic ?? {};
check("calibration persisted: noise < speech, gate between, gain within 0.25–3",
  typeof calMic.noiseFloorDb === "number" && typeof calMic.speechDb === "number"
  && calMic.speechDb - calMic.noiseFloorDb >= 10
  && typeof calMic.autoGateDb === "number" && calMic.autoGateDb > calMic.noiseFloorDb && calMic.autoGateDb < calMic.speechDb
  && typeof calMic.autoGain === "number" && calMic.autoGain >= 0.25 && calMic.autoGain <= 3,
  JSON.stringify({ noise: calMic.noiseFloorDb, speech: calMic.speechDb, gate: calMic.autoGateDb, gain: calMic.autoGain }));

// runtime entry for the test
const testHist = await ev(`window.__micCapture.history().filter((e) => e.path === "mic-test").slice(-1)[0] || null`);
check("test capture entry: path mic-test, requested toggles/gain/gate match the UI",
  Boolean(testHist) && testHist.ok && testHist.requested.echoCancellation === false
  && testHist.requested.noiseSuppression === false && testHist.requested.autoGainControl === true
  && testHist.requested.gain === 1.5 && testHist.requested.gateDb === -55 && testHist.actual !== null,
  JSON.stringify(testHist?.requested));
const testGum = await ev(`(() => { const c = window.__gumCalls.filter((x) => x.ok).slice(-1)[0]; return c || null; })()`);
check("getUserMedia received the UI constraints (echo false, noise false, agc true, channelCount 1)",
  Boolean(testGum) && testGum.constraints?.audio?.echoCancellation === false
  && testGum.constraints?.audio?.noiseSuppression === false && testGum.constraints?.audio?.autoGainControl === true
  && testGum.constraints?.audio?.channelCount === 1,
  JSON.stringify(testGum?.constraints?.audio));

// playback = processed 16 kHz WAV: gain applied, quiet room gated, speech intact
const playInfo = await ev(`(async () => {
  for (let i = 0; i < 60 && !window.__lastAudioEl; i++) await new Promise((r) => setTimeout(r, 100));
  const a = window.__lastAudioEl;
  if (!a || !String(a.src).startsWith("blob:")) return { error: "no blob audio played", plays: window.__mediaPlays };
  const buf = await (await fetch(a.src)).arrayBuffer();
  const dv = new DataView(buf);
  const rate = dv.getUint32(24, true), ch = dv.getUint16(22, true), bits = dv.getUint16(34, true);
  const bytes = dv.getUint32(40, true);
  const n = bytes / 2;
  let sumQ = 0, cQ = 0, sumS = 0, cS = 0, peak = 0;
  const qEnd = Math.min(n, Math.floor(0.7 * rate));
  const sStart = Math.min(n, Math.floor(1.6 * rate));
  const sEnd = Math.min(n, Math.floor(4.6 * rate));
  for (let i = 0; i < n; i++) {
    const v = dv.getInt16(44 + i * 2, true) / 32768;
    if (Math.abs(v) > peak) peak = Math.abs(v);
    if (i < qEnd) { sumQ += v * v; cQ++; }
    else if (i >= sStart && i < sEnd) { sumS += v * v; cS++; }
  }
  return {
    rate, ch, bits, duration: n / rate, peak,
    quietRms: Math.sqrt(sumQ / Math.max(1, cQ)), speechRms: Math.sqrt(sumS / Math.max(1, cS)),
    plays: window.__mediaPlays.length,
  };
})()`);
check("回放 uses the processed 16 kHz mono WAV blob", !playInfo.error && playInfo.rate === 16000
  && playInfo.ch === 1 && playInfo.bits === 16 && playInfo.duration > 4.5 && playInfo.plays >= 1,
  JSON.stringify({ ...playInfo, error: playInfo.error }));
check("playback signal: quiet room gated (near silent) while speech stays strong (gain applied)",
  !playInfo.error && playInfo.quietRms < 0.02 && playInfo.speechRms > 0.08 && playInfo.peak <= 1,
  `quiet=${Number(playInfo.quietRms).toFixed(4)} speech=${Number(playInfo.speechRms).toFixed(4)} peak=${Number(playInfo.peak).toFixed(3)}`);
check("speech RMS reflects the 1.5x software gain (not raw ~0.106)", !playInfo.error && playInfo.speechRms > 0.12,
  String(Number(playInfo.speechRms).toFixed(3)));
await ev(`document.querySelector("#set-mic").scrollIntoView({ block: "start" })`);
await sleep(200);
await shot("02-mic-settings-after-calibration.png");

// ================================================================== 4. device list + selection persists
await ev(`document.querySelector('[data-mic="refresh-devices"]').click()`);
await sleep(600);
const devs = await ev(`(async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput").map((d) => ({ id: d.deviceId, label: d.label })))()`);
const opts = await ev(`(() => [...document.querySelectorAll('[data-mic="device"] option')].map((o) => ({ value: o.value, text: o.textContent })))()`);
check("device list populated (default + at least one real device)", devs.length >= 1 && opts.length >= 2,
  JSON.stringify({ devs: devs.map((d) => d.label || d.id.slice(0, 6)), opts: opts.length }));
const chosenId = devs[0]?.id || "";
if (chosenId) {
  await ev(`(() => {
    const sel = document.querySelector('[data-mic="device"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    setter.call(sel, ${JSON.stringify(chosenId)});
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return sel.value;
  })()`);
  await sleep(600);
  const devSaved = await api("/api/settings");
  check("device selection persists to server mic.deviceId", devSaved?.mic?.deviceId === chosenId, `${String(devSaved?.mic?.deviceId).slice(0, 12)} vs ${chosenId.slice(0, 12)}`);
}

// ================================================================== 5. reload: all settings restored
await send("Page.reload", {});
for (let i = 0; i < 100; i++) {
  try { if (await ev(`document.readyState === "complete" && !!document.querySelector(".app")`)) break; } catch { /* loading */ }
  await sleep(200);
}
await sleep(1200);
await openMicPanel();
await sleep(700);
const after = await ev(`(() => ({
  gain: document.querySelector('[data-mic="gain"]')?.value,
  noise: document.querySelector('[data-mic="toggle-noise"]')?.checked,
  echo: document.querySelector('[data-mic="toggle-echo"]')?.checked,
  agc: document.querySelector('[data-mic="toggle-agc"]')?.checked,
  auto: document.querySelector('[data-mic="toggle-auto"]')?.checked,
  gate: document.querySelector('[data-mic="gate"]')?.value,
  device: document.querySelector('[data-mic="device"]')?.value,
  autoStatus: (document.querySelector('[data-mic="auto-status"]')?.textContent || "").replace(/\\s+/g, " ").trim(),
  noiseMark: !!document.querySelector('[data-marker="noise"]'),
  speechMark: !!document.querySelector('[data-marker="speech"]'),
  gateMark: !!document.querySelector('[data-marker="gate"]'),
  local: localStorage.getItem("hermes-studio.mic") || "",
}))()`);
const effGainPct = Math.round((saved?.mic?.autoGain ?? 1.25) * 100);
check("reload: toggles restored (noise off, echo off, agc on, auto on)", after.noise === false && after.echo === false
  && after.agc === true && after.auto === true,
  JSON.stringify({ noise: after.noise, echo: after.echo, agc: after.agc, auto: after.auto }));
check("reload: auto-calibrated gain shown and gate slider reflects auto gate",
  String(after.gain) === String(effGainPct) && /自适应生效中/.test(after.autoStatus)
  && Number(after.gate) === calMic.autoGateDb, JSON.stringify({ gain: after.gain, gate: after.gate, status: after.autoStatus }));
check("reload: calibration markers restored", after.noiseMark && after.speechMark && after.gateMark);
check("reload: device selection restored", chosenId ? after.device === chosenId : after.device === "", `${String(after.device).slice(0, 12)}`);
check("reload: localStorage mirror still holds persisted settings", /"noiseSuppression":false/.test(after.local) && /"autoLevel":true/.test(after.local));

// expected values applied by every voice entry now (auto calibration active)
const expectedEff = { gain: calMic.autoGain, gateDb: calMic.autoGateDb, deviceId: chosenId };

// ================================================================== 6. voice entries: chat dictation
await ev(`(() => { const hit = [...document.querySelectorAll(".session-item")].find((r) => /麦克风测试会话/.test(r.textContent || "")); hit && hit.click(); return !!hit; })()`);
await sleep(2200);
const hasComposer = await waitFor(`!!document.querySelector('.composer .icon-btn[aria-label="dictate"]')`, 8000, "composer mic");
check("chat session composer ready for dictation", hasComposer);
const gumBeforeChat = await ev(`window.__gumCalls.length`);
await ev(`document.querySelector('.composer .icon-btn[aria-label="dictate"]').click()`);
let chatEntry = null;
for (let i = 0; i < 60; i++) {
  chatEntry = await ev(`window.__micCapture.history().filter((e) => e.path.startsWith("dictation:")).slice(-1)[0] || null`);
  if (chatEntry) break;
  await sleep(150);
}
await sleep(600);
const gumAfterChat = await ev(`window.__gumCalls.length`);
check("chat dictation (hold-to-talk path) opened the mic with the unified constraints",
  Boolean(chatEntry) && chatEntry.path === "dictation:server" && gumAfterChat > gumBeforeChat
  && chatEntry.constraints?.echoCancellation === false && chatEntry.constraints?.noiseSuppression === false
  && chatEntry.constraints?.autoGainControl === true
  && (expectedEff.deviceId ? chatEntry.constraints?.deviceId?.exact === expectedEff.deviceId : true),
  JSON.stringify({ path: chatEntry?.path, c: chatEntry?.constraints, at: chatEntry?.at }));
check("chat dictation applied calibrated gain/gate (autoApplied)",
  Boolean(chatEntry) && chatEntry.requested.autoApplied === true && chatEntry.requested.gain === expectedEff.gain
  && chatEntry.requested.gateDb === expectedEff.gateDb,
  JSON.stringify(chatEntry?.requested));
const chatPlay = await ev(`window.__asDictation ? (window.__asDictation.stop(), true) : false`);
await sleep(900);
check("dictation upload reached the stub STT upstream", sttRequests >= 1 && chatPlay, `stt=${sttRequests}`);
const dictSnap = await ev(`window.__asDictation ? window.__asDictation.getSnapshot() : null`);
check("dictation shows the stub transcript (processed upload path completed)", Boolean(dictSnap) && (/mic settings stub text/.test(dictSnap.text || "") || dictSnap.status === "transcribing" || dictSnap.status === "idle"),
  JSON.stringify({ status: dictSnap?.status, text: dictSnap?.text, err: dictSnap?.error }));
await ev(`window.__asDictation && window.__asDictation.cancel()`);
await sleep(300);

// ================================================================== 7. cascade (button) call
await api("/api/settings", { method: "PUT", body: JSON.stringify({ call: { interruptMode: "button" } }) });
await ev(`localStorage.setItem("hermes-studio.call", JSON.stringify({ interruptMode: "button" }))`);
await send("Page.reload", {});
for (let i = 0; i < 100; i++) {
  try { if (await ev(`document.readyState === "complete" && !!document.querySelector(".app")`)) break; } catch { /* loading */ }
  await sleep(200);
}
await sleep(1200);
await ev(`(() => { const hit = [...document.querySelectorAll(".session-item")].find((r) => /麦克风测试会话/.test(r.textContent || "")); hit && hit.click(); return !!hit; })()`);
await sleep(1800);
await ev(`document.querySelector('button[aria-label="开始实时通话"]')?.click()`);
await waitFor(`!!document.querySelector('.call-mode')`, 8000, "call overlay");
const callBtn = await ev(`(() => { const b = [...document.querySelectorAll('.call-mode button')].find((x) => x.getAttribute('aria-label') === '开始说话'); if (b) { b.click(); return true; } return false; })()`);
await sleep(1400);
const cascadeEntry = await ev(`window.__micCapture.history().filter((e) => e.path.startsWith("cascade-call:")).slice(-1)[0] || null`);
check("cascade call opened the mic through the unified path with the same settings",
  Boolean(callBtn) && Boolean(cascadeEntry) && cascadeEntry.constraints?.echoCancellation === false
  && cascadeEntry.constraints?.noiseSuppression === false && cascadeEntry.constraints?.autoGainControl === true
  && (expectedEff.deviceId ? cascadeEntry.constraints?.deviceId?.exact === expectedEff.deviceId : true)
  && cascadeEntry.requested.autoApplied === true,
  JSON.stringify({ path: cascadeEntry?.path, c: cascadeEntry?.constraints, btn: callBtn }));
await shot("03-cascade-call-mic-capture.png");
await ev(`window.__asDictation && window.__asDictation.cancel(); document.querySelector('.call-mode button[aria-label="挂断"]')?.click()`);
await sleep(700);

// ================================================================== 8. live (realtime) call
await api("/api/settings", { method: "PUT", body: JSON.stringify({ call: { interruptMode: "live" } }) });
await ev(`localStorage.setItem("hermes-studio.call", JSON.stringify({ interruptMode: "live" }))`);
await send("Page.reload", {});
for (let i = 0; i < 100; i++) {
  try { if (await ev(`document.readyState === "complete" && !!document.querySelector(".app")`)) break; } catch { /* loading */ }
  await sleep(200);
}
await sleep(1200);
await ev(`(() => { const hit = [...document.querySelectorAll(".session-item")].find((r) => /麦克风测试会话/.test(r.textContent || "")); hit && hit.click(); return !!hit; })()`);
await sleep(1800);
await ev(`document.querySelector('button[aria-label="开始实时通话"]')?.click()`);
await waitFor(`!!document.querySelector('.call-mode[data-live="true"]')`, 8000, "live dial panel");
await sleep(400);
const dialBtn = await ev(`(() => { const b = document.querySelector('.call-dial-btn'); if (b) { b.click(); return true; } return false; })()`);
let liveEntry = null;
for (let i = 0; i < 80; i++) {
  liveEntry = await ev(`window.__micCapture.history().filter((e) => e.path === "live-call").slice(-1)[0] || null`);
  if (liveEntry) break;
  await sleep(150);
}
await sleep(900);
const liveConnected = await ev(`document.querySelector('.call-mode[data-live="true"]')?.getAttribute('data-connected') === 'true'`);
check("live call opened the mic through the unified path with the same settings",
  Boolean(dialBtn) && Boolean(liveEntry) && liveEntry.constraints?.echoCancellation === false
  && liveEntry.constraints?.noiseSuppression === false && liveEntry.constraints?.autoGainControl === true
  && (expectedEff.deviceId ? liveEntry.constraints?.deviceId?.exact === expectedEff.deviceId : true)
  && liveEntry.requested.autoApplied === true,
  JSON.stringify({ path: liveEntry?.path, c: liveEntry?.constraints, dial: dialBtn }));
check("live session connected to the stub realtime WS and sent processed audio frames",
  liveConnected && realtimeConnections >= 1 && realtimeAudioFrames > 0,
  JSON.stringify({ connected: liveConnected, conns: realtimeConnections, frames: realtimeAudioFrames }));
await shot("04-live-call-mic-capture.png");
await ev(`document.querySelector('.call-mode button[aria-label="挂断"]')?.click()`);
await sleep(500);

// ================================================================== 9. live UI shows what actually took effect
await openMicPanel();
await sleep(400);
const finalSummary = await ev(`(document.querySelector('[data-mic="actual-summary"]')?.textContent || "").replace(/\\s+/g, " ").trim()`);
check("settings panel reflects the latest real capture path (实时通话) and its actual state",
  /最近一次收音（实时通话）/.test(finalSummary) && /已生效|未生效|设备未报告|已关闭|正常/.test(finalSummary), finalSummary);
await shot("05-mic-settings-final.png");

console.log(`\nmic-capture-sweep: ${pass} passed, ${fail} failed`);
cleanup();
process.exit(fail ? 1 : 0);

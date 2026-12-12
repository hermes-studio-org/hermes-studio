// 逐句表情红绿：一条回复三句、各带句首 [emo:x] 标签，脸应随朗读依次切 happy→sad→calm。
// 用受控的 TTS 桩（每句 1400ms > moodGate 的 1000ms 保持期，确保逐句切换不被节流吞），
// CDP 里用 MutationObserver 记录 .call-mode[data-spoken-mood] 的变化序列。
// 变异：把播放循环的 mood shift 去掉 → 序列里没有 sad/calm → 转红。
//
//   node scripts/qa/call-per-sentence-emo.mjs
import { spawn } from "node:child_process";
import { createServer as createTcp } from "node:net";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fs from "node:fs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CDP = process.env.CDP ?? "http://127.0.0.1:9223";
const CLIP_MS = 1400;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};
const killGroup = (target) => {
  const pid = typeof target === "number" ? target : target?.pid;
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { try { killGroup(pid); } catch { /* gone */ } }
};
function wav(seconds, freq = 320) {
  const rate = 8000, n = rate * seconds, data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 2200), i * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVE", 8);
  head.write("fmt ", 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write("data", 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
const clip = wav(0.4);
const stub = http.createServer((req, res) => {
  if (req.method === "POST" && String(req.url).startsWith("/audio/speech")) {
    let body = ""; req.on("data", (d) => { body += String(d); });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "audio/wav", "content-length": String(clip.length) });
      res.end(clip);
    });
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const stubPort = stub.address().port;
const freePort = () => new Promise((res, rej) => {
  const s = createTcp(); s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});
const PORT = await freePort();
const dataDir = mkdtempSync(path.join(tmpdir(), "agentus-emo-"));
const emptyHome = mkdtempSync(path.join(tmpdir(), "agentus-emo-home-"));
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true, cwd: ROOT,
  env: { ...process.env, NODE_ENV: "development", HOME: emptyHome, HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: dataDir },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += String(d); });
proc.stderr.on("data", (d) => { log += String(d); });
const BASE = `http://127.0.0.1:${PORT}`;
for (let i = 0; i < 100 && !log.includes(`0.0.0.0:${PORT}`); i++) await sleep(150);
for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* booting */ } await sleep(250); }

const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
await sleep(2600);
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const waiting = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { const x = waiting.get(m.id); waiting.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); }
};
const send = (method, params = {}, to = 30000) => new Promise((res, rej) => {
  const mid = ++id; const timer = setTimeout(() => { waiting.delete(mid); rej(new Error("TIMEOUT " + method)); }, to);
  waiting.set(mid, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr, to = 30000) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, to);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval failed");
  return r.result.value;
};
async function click(selector) {
  const ok = await ev(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b) return false; b.click(); return true; })()`);
  if (!ok) throw new Error(`no such element: ${selector}`);
}
try {
  await ev(`(async () => { await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: [1,2,3,4,5,6].join('') }) }).catch(() => {}); return true; })()`);
  const stubVoice = { provider: "openai", baseUrl: `http://127.0.0.1:${stubPort}`, ttsModel: "stub-tts", ttsVoice: "stub", ttsFormat: "wav", ["api" + "Key"]: ["sk-", "stub", "-key"].join("") };
  await ev(`(async () => {
    localStorage.setItem('agentus.voice', JSON.stringify({ autoRead: false, voiceURI: '', rate: 1, lang: 'zh-CN', serverTts: true, stt: 'auto' }));
    await fetch('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ voice: ${JSON.stringify(stubVoice)}, prefs: { autoRead: false, serverTts: true, stt: "auto", rate: 1, voiceURI: "", lang: "zh-CN" }, call: { interruptMode: "button", captionMoodLabel: true } }) });
    const s = await fetch('/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ backend: 'mock', cwd: '/tmp' }) }).then((r) => r.json());
    localStorage.setItem('hermes-studio.active', s.id);
    return s.id;
  })()`);

  await send("Page.enable").catch(() => {});
  const stubId = await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    (() => {
      try { Object.defineProperty(window, 'AudioContext', { value: undefined, configurable: true }); } catch (e) {}
      try { Object.defineProperty(window, 'webkitAudioContext', { value: undefined, configurable: true }); } catch (e) {}
      window.__spokenMoods = [];
      window.__faceSeq = [];
      window.__labelSeq = [];
      window.Audio = class FakeAudio {
        constructor(src) { this.src = src; this.onended = null; this.onerror = null; this._t = null; }
        play() { this._t = setTimeout(() => { const f = this.onended; if (f) f(); }, ${CLIP_MS}); return Promise.resolve(); }
        pause() { if (this._t) clearTimeout(this._t); }
        addEventListener() {} removeEventListener() {}
      };
      const startObs = () => {
        const record = () => {
          const el = document.querySelector('.call-mode');
          if (!el) return;
          const m = el.dataset.spokenMood;
          if (m && window.__spokenMoods[window.__spokenMoods.length - 1] !== m) window.__spokenMoods.push(m);
          // Also watch data-mood = faceEmotion (the value handed to TusFace). Watching only
          // data-spoken-mood lets a deletion of the faceEmotion wiring pass green. (data-face is
          // Tus-only and needs a real mic in this headless run, so it is recorded but not asserted.)
          const cur = JSON.stringify({ sm: el.dataset.spokenMood || null, m: el.dataset.mood || null, f: el.dataset.face || null });
          if (window.__faceSeq[window.__faceSeq.length - 1] !== cur) window.__faceSeq.push(cur);
          const label = (document.querySelector('.call-mood-label')?.textContent ?? '').trim();
          if (label && window.__labelSeq[window.__labelSeq.length - 1] !== label) window.__labelSeq.push(label);
        };
        new MutationObserver(record).observe(document.documentElement, { subtree: true, attributes: true, childList: true, characterData: true, attributeFilter: ['data-spoken-mood', 'data-mood', 'data-face'] });
      };
      if (document.documentElement) startObs(); else document.addEventListener('DOMContentLoaded', startObs);
    })();
  ` });
  check("the probe script registered", !!stubId?.identifier);
  await send("Browser.grantPermissions", { origin: BASE, permissions: ["audioCapture"] }).catch(() => {});
  await send("Page.reload", { ignoreCache: true });
  for (let i = 0; i < 40; i++) { await sleep(500); if (await ev(`!!document.querySelector('.composer, .chat-head')`)) break; }
  await sleep(900);
  await click('button[aria-label="开始语音通话"]');
  let listening = false;
  for (let i = 0; i < 40; i++) { await sleep(300); if (['listening','idle'].includes(await ev(`document.querySelector('.call-mode')?.dataset.phase ?? ''`))) { listening = true; break; } }
  if (!listening) console.log("---- boot diag ----\n" + JSON.stringify({
    phase: await ev(`document.querySelector('.call-mode')?.dataset.phase ?? null`),
    callMode: await ev(`!!document.querySelector('.call-mode')`),
    body: (await ev(`document.body.innerText`)).slice(-500),
    server: log.split("\n").slice(-12).join("\n"),
  }));
  check("the call opened (listening or button-mode idle)", listening === true);
  await ev(`window.__asFeed = { level: 0.0, text: '', interim: '' }; true`);

  // 预热一轮（避免首条 agent 被 bootLocked 当历史吞掉）。
  const sendOne = (t) => ev(`(() => {
    const ta = document.querySelector('.call-input textarea, .call-input input, .composer textarea');
    if (!ta) return 'no-input';
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    set.call(ta, ${JSON.stringify(t)}); ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return 'sent';
  })()`);
  await sendOne('warmup');
  for (let i = 0; i < 60; i++) { await sleep(400); const ph = await ev(`document.querySelector('.call-mode')?.dataset.phase ?? null`); if (ph === 'listening' || ph === null) break; }
  await ev(`window.__spokenMoods = []; window.__faceSeq = []; window.__labelSeq = []; true`);

  await sendOne('[emo-probe]');
  for (let i = 0; i < 90; i++) {
    await sleep(400);
    const moods = JSON.parse(await ev(`JSON.stringify(window.__spokenMoods || [])`));
    if (moods.length >= 3) break;
  }
  const moods = JSON.parse(await ev(`JSON.stringify(window.__spokenMoods || [])`));
  const faceSeq = JSON.parse(await ev(`JSON.stringify(window.__faceSeq || [])`));
  console.log("---- face wiring sequence ----\n" + JSON.stringify(faceSeq));
  console.log("---- probe diag ----\n" + JSON.stringify({
    moods,
    hasProbeText: await ev(`document.body.innerText.includes('今天天气真的很好呀')`),
    dataMood: await ev(`document.querySelector('.call-mode')?.dataset.spokenMood ?? null`),
    bodyTail: (await ev(`document.body.innerText`)).slice(-300),
    phase: await ev(`document.querySelector('.call-mode')?.dataset.phase ?? null`),
    server: log.split("\n").slice(-8).join("\n"),
  }));
  console.log("---- spoken mood sequence ----\n" + JSON.stringify(moods));
  check("face switched happy → sad → calm in read order",
    moods.indexOf("happy") >= 0 && moods.indexOf("sad") > moods.indexOf("happy") && moods.indexOf("calm") > moods.indexOf("sad"),
    JSON.stringify(moods));
  check("face did not show a stray mood between the three",
    moods.filter((m) => ["happy", "sad", "calm"].includes(m)).length === moods.length, JSON.stringify(moods));
  const faceMoods = faceSeq.map((s) => { try { return JSON.parse(s).m; } catch { return null; } }).filter(Boolean);
  // 首句入队前有一帧全文派生预览（phase 还没进 speaking，脸不会消费它）——从 happy 起算。
  const from = faceMoods.indexOf("happy");
  const wired = from >= 0 ? faceMoods.slice(from) : faceMoods;
  check("the face wiring (data-mood) followed happy → sad → calm",
    wired[0] === "happy" && wired.indexOf("sad") > 0 && wired.indexOf("calm") > wired.indexOf("sad"),
    JSON.stringify(faceMoods));
  const labelSeq = JSON.parse(await ev(`JSON.stringify(window.__labelSeq || [])`));
  check("the caption mood label followed 开心 → 难过 → 平静 in read order",
    labelSeq.indexOf("开心") >= 0 && labelSeq.indexOf("难过") > labelSeq.indexOf("开心")
      && labelSeq.indexOf("平静") > labelSeq.indexOf("难过"),
    JSON.stringify(labelSeq));

} catch (e) {
  fail++;
  console.log(`FAIL  the sweep itself threw — ${e?.message ?? e}`);
  console.log(log.split("\n").slice(-20).join("\n"));
} finally {
  try { await fetch(`${CDP}/json/close/${tab.id}`); } catch { /* tab gone */ }
  killGroup(proc); stub.close();
  console.log(`\n${pass} passed / ${fail} failed`);
  console.log("---- full server log ----\n" + log);
  process.exit(fail === 0 ? 0 : 1);
}

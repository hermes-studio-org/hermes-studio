// v0.62.4 header Activity watch-pulse real-browser evidence.
// Spawns a temp Studio (mock ACP backend, auth on with throwaway creds, watch runtime OFF
// so watch states stay exactly where the test puts them) and a headless Edge over CDP.
// Checks: active watch → green breathing class + CSS animation; attention badge preserved;
// no watch / paused / stopped / done → static; prefers-reduced-motion → class stays, motion
// stops; desktop 1440×980 dark+light and mobile 390×844 dark+light screenshots.
// Run: node scripts/qa/watch-pulse.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ""}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ""}`); }
};
const PORT = 18720 + Math.floor(Math.random() * 400);
const CDP_PORT = 19720 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP = `http://127.0.0.1:${CDP_PORT}`;
const EDGE = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "watch-pulse-"));
const data = path.join(root, "data");
const home = path.join(root, "home");
const shots = process.env.WATCH_PULSE_SHOT_DIR || path.resolve(REPO, "../../tasks/20261220-watch-pulse/screens");
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(path.join(home, ".hermes", "cron"), { recursive: true });
fs.mkdirSync(shots, { recursive: true });
fs.writeFileSync(path.join(home, ".hermes", "cron", "jobs.json"), JSON.stringify({ updated_at: "2026-12-19T00:00:00+08:00", jobs: [] }));

const serverEnv = () => {
  const env = {
    ...process.env, HOME: home, HERMES_HOME: path.join(home, ".hermes"),
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: data, HERMES_STUDIO_DEV: "1",
    HERMES_STUDIO_USERNAME: "uiqa", HERMES_STUDIO_PASSWORD: "uiqa-pass",
    // Runtime must exist for executable watches, but a 10-minute tick means no scheduled
    // patrol fires during this short test: every watch stays exactly in the state seeded.
    HERMES_STUDIO_WATCH_RUNTIME: "1", HERMES_STUDIO_WATCH_RUNTIME_MS: "600000", HERMES_STUDIO_WATCH_TICK_MS: "600000",
    HERMES_STUDIO_WATCH_OBSERVER: "0",
    HERMES_STUDIO_CRON_BRIDGE_MS: "100000",
  };
  for (const k of ["HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_AUTH", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION"]) delete env[k];
  return env;
};
let server;
let serverLog = "";
const startServer = async () => {
  server = spawn(process.execPath, ["--import", "tsx", "packages/server/src/index.ts"], { cwd: REPO, env: serverEnv(), stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (b) => { serverLog += String(b); });
  server.stderr.on("data", (b) => { serverLog += String(b); });
  await sleep(250);
  for (let i = 0; i < 200; i++) {
    if (server.exitCode !== null) throw new Error(`server exited: ${serverLog.slice(-1200)}`);
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* wait */ }
    await sleep(100);
  }
  throw new Error(`server did not start: ${serverLog.slice(-1200)}`);
};
let edge;
const startEdge = async () => {
  edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--no-sandbox",
    `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(root, "edge")}`, "about:blank"], { stdio: "ignore" });
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`${CDP}/json/version`); if (r.ok) return; } catch { /* wait */ }
    await sleep(150);
  }
  throw new Error("Edge CDP did not come up");
};

const token = () => fs.readFileSync(path.join(data, "auth.token"), "utf8").trim();
const api = async (p, init = {}) => {
  const r = await fetch(`${BASE}${p}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) } });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
};
const waitFor = async (fn, ms = 7000, step = 120) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(step);
  }
  return null;
};
const watchOf = async (id) => (await api(`/api/watches/${id}`)).body;
const mkSession = async (title) => {
  const r = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title }) });
  if (!r.body?.id) throw new Error(`session create failed ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.id;
  await waitFor(async () => ((await api("/api/sessions")).body?.live ?? []).some((s) => s.id === id && s.status === "ready"));
  return id;
};
const mkWatch = async (body) => {
  const r = await api("/api/watches", { method: "POST", body: JSON.stringify(body) });
  if (r.status !== 201 && r.status !== 200) throw new Error(`watch create failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.watch;
};
const watchBody = (sessionId, title) => ({
  title, mode: "patrol", targets: [{ id: sessionId, kind: "session" }], ownerSessionId: sessionId,
  goal: "盯住发布进度", patrol: { enabled: true, intervalMs: 600_000, idleBackoffMs: 1_800_000 },
  wakePolicy: { mode: "both", cooldownMs: 120_000, mergeWindowMs: 30_000, maxPerHour: 7, maxPerDay: 70 },
});

// ---- CDP page wrapper ----
const openTab = async () => {
  const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent("about:blank")}`, { method: "PUT" })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const waiting = new Map(); const exceptions = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "Runtime.exceptionThrown") exceptions.push(m.params.exceptionDetails?.text ?? "exception");
    if (m.id && waiting.has(m.id)) { const x = waiting.get(m.id); waiting.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const mid = ++id; waiting.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method, params })); });
  const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result?.value;
  await send("Page.enable"); await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 980, deviceScaleFactor: 1, mobile: false });
  const goto = async (url) => { await send("Page.navigate", { url }); await sleep(1600); };
  const setViewport = (width, height, mobile = false) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const file = path.join(shots, name);
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    return file;
  };
  const close = async () => { try { await fetch(`${CDP}/json/close/${tab.id}`); } catch { /* ignore */ } try { ws.close(); } catch { /* ignore */ } };
  return { send, ev, goto, shot, close, exceptions, setViewport };
};
const loginPage = async (page) => {
  await page.goto(BASE);
  return page.ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'uiqa',password:'uiqa-pass'})}).then(r=>r.status)`);
};
const probe = (page) => page.ev(`(() => {
  const b = document.querySelector('[data-session-watch-toggle]'); if (!b) return null;
  const svg = b.querySelector('svg'); const cs = svg ? getComputedStyle(svg) : null; const bcs = getComputedStyle(b);
  const badge = b.querySelector('[data-watch-count]'); const br = badge?.getBoundingClientRect();
  const r = b.getBoundingClientRect();
  const probeEl = document.createElement('span'); probeEl.style.color = 'var(--ok)'; probeEl.style.display = 'none';
  document.body.appendChild(probeEl); const okColor = getComputedStyle(probeEl).color; probeEl.remove();
  const kf = [];
  for (const sheet of document.styleSheets) {
    try { for (const rule of sheet.cssRules) if (rule.type === CSSRule.KEYFRAMES_RULE && rule.name === 'watch-live-breathe') {
      kf.push([...rule.cssRules].map((k) => ({ key: k.keyText, opacity: k.style.opacity, transform: k.style.transform })));
    } } catch { /* cross-origin */ }
  }
  return {
    btnClass: b.className, liveAttr: b.getAttribute('data-watch-live'), label: b.getAttribute('aria-label') || '', title: b.getAttribute('title') || '',
    svgClass: svg?.getAttribute('class') || '', animName: cs?.animationName || '', animDur: cs?.animationDuration || '',
    animTiming: cs?.animationTimingFunction || '', animIter: cs?.animationIterationCount || '', animState: cs?.animationPlayState || '',
    iconColor: cs?.color || '', iconTransform: cs?.transform || '', iconOpacity: cs?.opacity || '',
    btnColor: bcs.color, okColor,
    badge: badge?.textContent?.trim() || '', badgeW: br?.width ?? 0, badgeH: br?.height ?? 0, badgeBg: badge ? getComputedStyle(badge).backgroundColor : '',
    hasAttn: b.classList.contains('has-attn'),
    reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
    keyframes: kf,
    bodyBg: getComputedStyle(document.body).backgroundColor,
    rect: { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }, vw: innerWidth, vh: innerHeight,
    overflowX: document.documentElement.scrollWidth - innerWidth,
  };
})()`);
const rgb = (s) => { const m = String(s).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/); return m ? { r: +m[1], g: +m[2], b: +m[3] } : null; };
const isGreen = (s) => { const c = rgb(s); return Boolean(c) && c.g > c.r + 20 && c.g > c.b; };
const isLive = (p) => Boolean(p) && p.liveAttr === "true" && /\bis-live\b/.test(p.btnClass) && /\bwatch-live-icon\b/.test(p.svgClass)
  && p.animName === "watch-live-breathe" && p.animState === "running" && p.animDur === "2.4s" && p.animIter === "infinite";
const isStatic = (p) => Boolean(p) && p.liveAttr == null && !/\bis-live\b/.test(p.btnClass) && !/\bwatch-live-icon\b/.test(p.svgClass)
  && p.animName === "none" && p.badge === "";

let tabs = [];
try {
  await startServer();
  await startEdge();

  // ---- seed: one session with an active watch + attention, one with no watches, one with only ended states ----
  const sActive = await mkSession("Pulse active");
  const sIdle = await mkSession("Pulse idle");
  const sEnded = await mkSession("Pulse ended");

  const wActive = await mkWatch(watchBody(sActive, "活跃巡检"));
  const attn = await api(`/api/watches/${wActive.id}/events`, { method: "POST", body: JSON.stringify({ kind: "attention", fingerprint: "pulse-attn", summary: "需要确认方案" }) });
  check("setup: active watch created + attention event accepted", wActive.state === "active" && attn.status === 200, JSON.stringify({ wState: wActive.state, attn: attn.status }));
  await waitFor(async () => ((await watchOf(wActive.id)).attentions?.length ?? 0) > 0);

  const wPaused = await mkWatch(watchBody(sEnded, "暂停巡检"));
  const pausedR = await api(`/api/watches/${wPaused.id}/pause`, { method: "POST", body: "{}" });
  const wStopped = await mkWatch(watchBody(sEnded, "已停巡检"));
  const stoppedR = await api(`/api/watches/${wStopped.id}/stop`, { method: "POST", body: "{}" });
  const wDone = await mkWatch(watchBody(sEnded, "已结束巡检"));
  const doneR = await api(`/api/watches/${wDone.id}/finish`, { method: "POST", body: JSON.stringify({ outcome: "done", summary: "收工" }) });
  const endedStates = { paused: (await watchOf(wPaused.id)).state, stopped: (await watchOf(wStopped.id)).state, done: (await watchOf(wDone.id)).state };
  check("setup: ended session has paused + stopped + done watches (no active)",
    endedStates.paused === "paused" && endedStates.stopped === "stopped" && endedStates.done === "done",
    JSON.stringify({ endedStates, statuses: [pausedR.status, stoppedR.status, doneR.status] }));

  // ---- desktop dark: active session breathes green + red attention badge stays ----
  const p1 = await openTab(); tabs.push(p1);
  const login1 = await loginPage(p1);
  await p1.goto(`${BASE}/?session=${sActive}`);
  const liveDark = await waitFor(async () => { const x = await probe(p1); return x && x.liveAttr === "true" ? x : null; }, 8000);
  check("desktop dark: operator login + session header opens", login1 === 200 && Boolean(liveDark), `login=${login1}`);
  check("desktop dark: active watch adds is-live + watch-live-icon class and runs the CSS animation",
    isLive(liveDark), JSON.stringify({ btnClass: liveDark?.btnClass, svgClass: liveDark?.svgClass, anim: liveDark?.animName, dur: liveDark?.animDur, state: liveDark?.animState }));
  const darkFrames = (liveDark?.keyframes || []).flat();
  check("desktop dark: icon is green (--ok), restrained keyframes (opacity .62→1, scale .94→1.08)",
    isGreen(liveDark?.iconColor) && liveDark?.iconColor === liveDark?.okColor
    && darkFrames.length > 0 && darkFrames.some((k) => k.opacity === "0.62" && /scale\(0\.94\)/.test(k.transform))
    && darkFrames.some((k) => k.opacity === "1" && /scale\(1\.08\)/.test(k.transform)),
    JSON.stringify({ color: liveDark?.iconColor, ok: liveDark?.okColor, kf: liveDark?.keyframes }));
  check("desktop dark: red attention badge stays while pulsing (count 1, has-attn, opaque badge)",
    liveDark?.badge === "1" && liveDark?.hasAttn === true && liveDark?.badgeW > 0 && liveDark?.badgeH > 0
    && liveDark?.badgeBg !== "rgba(0, 0, 0, 0)" && liveDark?.badgeBg !== "transparent",
    JSON.stringify({ badge: liveDark?.badge, bg: liveDark?.badgeBg, hasAttn: liveDark?.hasAttn }));
  check("desktop dark: header button stays compact and inside the viewport (no overflow)",
    liveDark?.rect?.w >= 20 && liveDark?.rect?.h >= 20 && liveDark?.rect?.h <= 28 && liveDark?.rect?.l >= 0 && liveDark?.rect?.r <= liveDark?.vw && liveDark?.overflowX <= 1,
    JSON.stringify({ rect: liveDark?.rect, overflowX: liveDark?.overflowX }));
  check("desktop dark: title names the active watch (盯守中) while keeping the accessible 关注 label",
    /盯守中/.test(liveDark?.title || "") && /关注/.test(liveDark?.label || ""), JSON.stringify({ title: liveDark?.title, label: liveDark?.label }));
  const shotDark = await p1.shot("01-desktop-dark-active.png");
  console.log(`SHOT ${shotDark}`);

  // ---- desktop dark: no-watch session and ended-only session are static ----
  await p1.goto(`${BASE}/?session=${sIdle}`);
  const idle = await waitFor(async () => probe(p1), 8000);
  check("desktop dark: session with no watch has no pulse class / no animation / no badge", isStatic(idle) && !/盯守中/.test(idle?.title || ""), JSON.stringify({ btnClass: idle?.btnClass, svgClass: idle?.svgClass, anim: idle?.animName, badge: idle?.badge }));
  const shotIdle = await p1.shot("02-desktop-dark-idle.png");
  console.log(`SHOT ${shotIdle}`);

  await p1.goto(`${BASE}/?session=${sEnded}`);
  const ended = await waitFor(async () => { const x = await probe(p1); return x && !/盯守中/.test(x.title || "") ? x : null; }, 8000);
  check("desktop dark: all watches paused/stopped/done → static (no pulse class, animation none, no badge)", isStatic(ended), JSON.stringify({ btnClass: ended?.btnClass, svgClass: ended?.svgClass, anim: ended?.animName, badge: ended?.badge, title: ended?.title }));

  // ---- mobile 390×844 dark: active session breathes, stays inside viewport ----
  const pM = await openTab(); tabs.push(pM);
  await pM.setViewport(390, 844, true);
  const mlogin = await loginPage(pM);
  await pM.goto(`${BASE}/?session=${sActive}`);
  const liveMobileDark = await waitFor(async () => { const x = await probe(pM); return x && x.liveAttr === "true" ? x : null; }, 8000);
  check("mobile 390×844 dark: active watch class + CSS animation running with green icon",
    mlogin === 200 && isLive(liveMobileDark) && isGreen(liveMobileDark.iconColor) && liveMobileDark.badge === "1",
    JSON.stringify({ login: mlogin, anim: liveMobileDark?.animName, color: liveMobileDark?.iconColor, badge: liveMobileDark?.badge }));
  check("mobile 390×844 dark: header pulse stays inside viewport with no horizontal overflow",
    liveMobileDark?.rect?.l >= 0 && liveMobileDark?.rect?.r <= liveMobileDark?.vw && liveMobileDark?.rect?.h >= 20 && liveMobileDark?.rect?.h <= 28 && liveMobileDark?.overflowX <= 1,
    JSON.stringify({ rect: liveMobileDark?.rect, vw: liveMobileDark?.vw, overflowX: liveMobileDark?.overflowX }));
  const shotMobileDark = await pM.shot("03-mobile-dark-active.png");
  console.log(`SHOT ${shotMobileDark}`);
  await pM.goto(`${BASE}/?session=${sIdle}`);
  const mobileIdle = await waitFor(async () => probe(pM), 8000);
  check("mobile 390×844 dark: no-watch session is static", isStatic(mobileIdle), JSON.stringify({ btnClass: mobileIdle?.btnClass, svgClass: mobileIdle?.svgClass, anim: mobileIdle?.animName }));

  // ---- reduced motion: class stays, CSS animation is off, green remains ----
  await p1.goto(`${BASE}/?session=${sActive}`);
  await waitFor(async () => { const x = await probe(p1); return x && x.liveAttr === "true" ? x : null; }, 8000);
  await p1.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await sleep(250);
  const reduced = await probe(p1);
  check("prefers-reduced-motion: reduce → live class + green stay, animation-name is none",
    reduced?.reduced === true && /\bis-live\b/.test(reduced.btnClass) && /\bwatch-live-icon\b/.test(reduced.svgClass)
    && reduced.animName === "none" && isGreen(reduced.iconColor),
    JSON.stringify({ reduced: reduced?.reduced, svgClass: reduced?.svgClass, anim: reduced?.animName, color: reduced?.iconColor }));
  const shotReduced = await p1.shot("04-desktop-dark-reduced-motion.png");
  console.log(`SHOT ${shotReduced}`);
  await p1.send("Emulation.setEmulatedMedia", { features: [] });
  await sleep(250);
  const restored = await probe(p1);
  check("prefers-reduced-motion reset → animation resumes (watch-live-breathe running)",
    restored?.reduced === false && restored.animName === "watch-live-breathe" && restored.animState === "running",
    JSON.stringify({ reduced: restored?.reduced, anim: restored?.animName, state: restored?.animState }));

  // ---- light theme: green token swaps, pulse + badge still good on desktop and mobile ----
  const st = await api("/api/settings", { method: "PUT", body: JSON.stringify({ theme: { mode: "light", accent: "" } }) });
  await p1.ev(`localStorage.setItem('hermes-studio.theme', JSON.stringify({ mode: 'light', accent: '' }))`);
  await p1.goto(`${BASE}/?session=${sActive}`);
  const liveLight = await waitFor(async () => { const x = await probe(p1); return x && x.liveAttr === "true" ? x : null; }, 8000);
  check("desktop light: light theme applied + pulse still runs in theme green (--ok)",
    st.status === 200 && isLive(liveLight) && isGreen(liveLight.iconColor) && liveLight.iconColor === liveLight.okColor
    && liveLight.bodyBg !== liveDark?.bodyBg && liveLight.badge === "1",
    JSON.stringify({ status: st.status, anim: liveLight?.animName, color: liveLight?.iconColor, ok: liveLight?.okColor, bodyBg: liveLight?.bodyBg, darkBg: liveDark?.bodyBg }));
  const shotLight = await p1.shot("05-desktop-light-active.png");
  console.log(`SHOT ${shotLight}`);
  await pM.ev(`localStorage.setItem('hermes-studio.theme', JSON.stringify({ mode: 'light', accent: '' }))`);
  await pM.goto(`${BASE}/?session=${sActive}`);
  const mobileLight = await waitFor(async () => { const x = await probe(pM); return x && x.liveAttr === "true" ? x : null; }, 8000);
  check("mobile 390×844 light: pulse runs, green icon, inside viewport, no overflow",
    isLive(mobileLight) && isGreen(mobileLight.iconColor) && mobileLight.rect.r <= mobileLight.vw && mobileLight.rect.h <= 28 && mobileLight.overflowX <= 1,
    JSON.stringify({ color: mobileLight?.iconColor, rect: mobileLight?.rect, overflowX: mobileLight?.overflowX }));
  const shotMobileLight = await pM.shot("06-mobile-light-active.png");
  console.log(`SHOT ${shotMobileLight}`);

  const ex = [...p1.exceptions, ...pM.exceptions];
  check("no uncaught page exceptions", ex.length === 0, ex.join(" | "));
} catch (err) {
  fail++;
  console.log(`FAIL  harness error: ${err?.stack || err}`);
  if (serverLog) console.log("server log tail:", serverLog.slice(-1200));
} finally {
  for (const t of tabs) await t.close().catch(() => {});
  try { edge?.kill(); } catch { /* ignore */ }
  try { server?.kill(); } catch { /* ignore */ }
  await sleep(300);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(`\nwatch-pulse: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// v0.61.0 Proactive Watch v2 real-browser DOM evidence.
// Spawns a temp Studio (mock ACP backend, auth on with throwaway creds, short runtime timers)
// and a headless Edge over CDP, then drives the real UI: session watch panel create/pause/
// resume/patrol/stop/edit/detail, BackgroundRow, ActivityPanel v2 fields/detail receipts,
// CronPanel bound-watch entry, and the read-only role (write controls disabled).
// Run: node scripts/qa/proactivity-v2-ui.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ""}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ""}`); }
};
const PORT = 18170 + Math.floor(Math.random() * 500);
const CDP_PORT = 19200 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP = `http://127.0.0.1:${CDP_PORT}`;
const EDGE = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "proactivity-v2-ui-"));
const data = path.join(root, "data");
const home = path.join(root, "home");
const shots = process.env.PROACTIVITY_SHOT_DIR || path.resolve(REPO, "../../tasks/20261219-proactivity/screenshots");
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(path.join(home, ".hermes", "cron"), { recursive: true });
fs.mkdirSync(shots, { recursive: true });
fs.writeFileSync(path.join(home, ".hermes", "cron", "jobs.json"), JSON.stringify({
  updated_at: "2026-12-19T00:00:00+08:00",
  jobs: [{ id: "job-qa", name: "QA 每日巡检", schedule: { kind: "cron", expr: "0 9 * * *", display: "0 9 * * *" }, state: "scheduled", enabled: true }],
}));
{
  const db = new DatabaseSync(path.join(home, ".hermes", "cron", "executions.db"));
  db.exec("create table executions (id text, job_id text, source text, status text, started_at text, finished_at text, scheduled_instant text, error text, delivery_outcome text); create table cron_incidents (id text, job_id text, state text, failure_type text, first_seen_at text, last_seen_at text, acked_at text, closed_at text, error text);");
  db.close();
}

const serverEnv = () => {
  const env = {
    ...process.env, HOME: home, HERMES_HOME: path.join(home, ".hermes"),
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: data, HERMES_STUDIO_DEV: "1",
    HERMES_STUDIO_USERNAME: "uiqa", HERMES_STUDIO_PASSWORD: "uiqa-pass",
    HERMES_STUDIO_WATCH_RUNTIME: "1", HERMES_STUDIO_WATCH_RUNTIME_MS: "80", HERMES_STUDIO_WATCH_TICK_MS: "50",
    HERMES_STUDIO_WATCH_OBSERVER: "1", HERMES_STUDIO_WATCH_OBSERVER_BACKEND: "mock",
    HERMES_STUDIO_CRON_BRIDGE_MS: "150",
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
    try { if ((await fetch(`${BASE}/healthz`)).ok) { if (server.exitCode !== null) throw new Error(`server exited after healthz: ${serverLog.slice(-1200)}`); return; } } catch (err) { if (String(err).includes("server exited")) throw err; }
    await sleep(100);
  }
  throw new Error(`server did not start: ${serverLog.slice(-1200)}`);
};
let edge;
const startEdge = async () => {
  edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(root, "edge")}`, "about:blank"], { stdio: "ignore" });
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`${CDP}/json/version`); if (r.ok) return; } catch { /* wait */ }
    await sleep(150);
  }
  throw new Error("Edge CDP did not come up");
};

const token = () => fs.readFileSync(path.join(data, "auth.token"), "utf8").trim();
const readonlyToken = () => fs.readFileSync(path.join(data, "readonly.token"), "utf8").trim();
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

const setVal = (page, sel, val) => page.ev(`(() => {
  const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false;
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  setter.call(el, ${JSON.stringify(val)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
const click = (page, sel) => page.ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);

let p1;
try {
  await startServer();
  await startEdge();

  // ---- seed through API (machine bearer) ----
  const be = await api("/api/backends", { method: "POST", body: JSON.stringify({ id: "hermes-ui-qa", kind: "hermes", label: "Hermes UI QA", home: path.join(home, ".hermes"), cmd: "hermes" }) });
  if (be.status !== 201) throw new Error(`backend create failed: ${be.status} ${JSON.stringify(be.body)}`);
  const owner = await mkSession("UI owner");
  const other = await mkSession("UI other");
  const wp = await mkWatch({ title: "主会话巡检", mode: "patrol", targets: [{ id: owner, kind: "session" }], ownerSessionId: owner, goal: "盯住开发进度",
    patrol: { enabled: true, intervalMs: 600_000, idleBackoffMs: 1_800_000 },
    wakePolicy: { mode: "both", cooldownMs: 120_000, mergeWindowMs: 30_000, maxPerHour: 7, maxPerDay: 70 } });
  const wsched = await mkWatch({ title: "三点查 Release", mode: "scheduled", targets: [{ id: owner, kind: "session" }], ownerSessionId: owner,
    schedule: { intervalMs: 86_400_000 }, instruction: "检查上游 Release",
    wakePolicy: { mode: "never", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 3, maxPerDay: 30 } });
  const wother = await mkWatch({ title: "别人的关注", mode: "supervise", targets: [{ id: other, kind: "session" }], ownerSessionId: other,
    patrol: { enabled: true, intervalMs: 600_000, idleBackoffMs: 1_800_000 }, wakePolicy: { mode: "never" } });
  const wcron = await mkWatch({ title: "cron 关联关注", mode: "patrol", targets: [{ id: "job-qa", kind: "cron" }], ownerSessionId: owner,
    patrol: { enabled: false }, wakePolicy: { mode: "never" } });
  const wakeNow = await api(`/api/watches/${wp.id}/wake-now`, { method: "POST", body: JSON.stringify({ summary: "UI 回执测试" }) });
  check("UI setup: seeded sessions/watches + wake receipt", wakeNow.status === 200 && Boolean(await waitFor(async () => ((await watchOf(wp.id)).wakeAttempts ?? []).some((a) => a.delivered), 6000)), JSON.stringify(wakeNow.body));

  // ---- operator tab ----
  p1 = await openTab();
  await p1.goto(BASE);
  const login = await p1.ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'uiqa',password:'uiqa-pass'})}).then(r=>r.status)`);
  check("UI: operator login works in real browser", login === 200, `status=${login}`);
  await p1.goto(`${BASE}/?session=${owner}`);
  const headerEntry = await waitFor(async () => p1.ev(`(() => {
    const b = document.querySelector('[data-session-watch-toggle]'); if (!b) return null;
    const r = b.getBoundingClientRect(); const cs = getComputedStyle(b);
    return { tag: b.tagName, label: b.getAttribute('aria-label') || '', text: b.textContent.trim(),
      count: b.querySelector('[data-watch-count]')?.textContent?.trim() ?? '', hasSvg: !!b.querySelector('svg'),
      iconD: b.querySelector('svg path')?.getAttribute('d') ?? '',
      border: parseFloat(cs.borderTopWidth) || 0, bg: cs.backgroundColor,
      rect: { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height } };
  })()`));
  check("UI 1: owner session header has compact Activity-icon watch entry with accessible name (no capsule/count at rest)",
    headerEntry?.tag === "BUTTON" && headerEntry.hasSvg && headerEntry.iconD.includes("M3 12h4l2.5-7 4 14 2.5-7H21") &&
    /关注/.test(headerEntry.label) && headerEntry.count === "" && headerEntry.border === 0 &&
    (headerEntry.bg === "rgba(0, 0, 0, 0)" || headerEntry.bg === "transparent") &&
    headerEntry.rect.w >= 20 && headerEntry.rect.h >= 20 && headerEntry.rect.h <= 26,
    JSON.stringify(headerEntry));
  await click(p1, "[data-session-watch-toggle]");
  await sleep(300);
  const desktopBounds = await p1.ev(`(() => {
    const p = document.querySelector('[data-session-watch-panel]'); if (!p) return null;
    const r = p.getBoundingClientRect();
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, vw: innerWidth, vh: innerHeight,
      overflowX: document.documentElement.scrollWidth - innerWidth, panelOverflowX: p.scrollWidth - p.clientWidth };
  })()`);
  check("UI 1: desktop watch panel stays within viewport with no horizontal overflow",
    Boolean(desktopBounds) && desktopBounds.l >= 0 && desktopBounds.t >= 0 && desktopBounds.r <= desktopBounds.vw && desktopBounds.b <= desktopBounds.vh && Math.abs(desktopBounds.overflowX) <= 1,
    JSON.stringify(desktopBounds));
  const panelShape = await p1.ev(`(() => {
    const p = document.querySelector('[data-session-watch-panel]'); if (!p) return null;
    const rows = [...p.querySelectorAll('[data-session-watch]')];
    return { ids: rows.map(r => r.getAttribute('data-session-watch')), titles: rows.map(r => r.textContent),
      runtime: p.querySelector('[data-watch-runtime-state]')?.getAttribute('data-watch-runtime-state'),
      nextRun: rows.map(r => r.querySelector('[data-watch-next-run]')?.getAttribute('data-watch-next-kind')),
      wakePolicy: rows.map(r => r.querySelector('[data-watch-wake-policy]')?.textContent),
      phases: rows.map(r => r.getAttribute('data-watch-phase')),
      newBtn: !!p.querySelector('[data-watch-new-toggle]') };
  })()`);
  check("UI 1: session panel lists only current-session watches (not another session's)",
    Boolean(panelShape) && panelShape.ids.includes(wp.id) && panelShape.ids.includes(wsched.id) && !panelShape.ids.includes(wother.id) && !panelShape.titles.some((t) => t.includes("别人的关注")),
    JSON.stringify({ ids: panelShape?.ids, other: wother.id }));
  check("UI 1: row shows v2 next-run kind + phase + wakePolicy budget",
    panelShape?.nextRun.includes("patrol") && panelShape?.nextRun.includes("wake") &&
    panelShape?.phases.every((x) => typeof x === "string" && x.length > 0) &&
    panelShape?.wakePolicy.some((t) => /预算 7\/时 70\/日/.test(String(t))) && panelShape?.wakePolicy.some((t) => /唤醒=never/.test(String(t))),
    JSON.stringify({ nextRun: panelShape?.nextRun, phases: panelShape?.phases, wakePolicy: panelShape?.wakePolicy }));
  const shotPanel0 = await p1.shot("01-session-watch-panel.png");

  // ---- create via panel form ----
  await click(p1, "[data-watch-new-toggle]");
  await sleep(150);
  await setVal(p1, "[data-watch-title]", "UI 新建监督");
  await setVal(p1, "[data-watch-mode]", "patrol");
  await setVal(p1, "[data-watch-goal]", "UI 目标");
  await setVal(p1, "[data-watch-instruction]", "UI 指令");
  await setVal(p1, "[data-watch-patrol-min]", "10");
  await setVal(p1, "[data-watch-wake-mode]", "attention");
  await click(p1, "[data-watch-create]");
  const created = await waitFor(async () => {
    const list = (await api("/api/watches")).body?.watches ?? [];
    const w = list.find((x) => x.title === "UI 新建监督" && x.ownerSessionId === owner);
    return w && w.nextRunAt ? w : null;
  }, 6000);
  check("UI 2: panel form creates patrol watch → API row with nextRunAt", Boolean(created),
    JSON.stringify({ created: created && { id: created.id, mode: created.mode, next: created.nextRunAt },
      panelErr: await p1.ev(`document.querySelector('[data-watch-panel-error]')?.textContent ?? ''`),
      form: await p1.ev(`(() => { const q = (s) => document.querySelector(s); return { t: q('[data-watch-title]')?.value, m: q('[data-watch-mode]')?.value, pm: q('[data-watch-patrol-min]')?.value, wm: q('[data-watch-wake-mode]')?.value, btn: q('[data-watch-create]')?.disabled }; })()`),
      titles: ((await api("/api/watches")).body?.watches ?? []).map((x) => `${x.title}:${x.ownerSessionId}:${x.state}`) }));
  const domCreated = await waitFor(async () => p1.ev(`(() => { const el = document.querySelector('[data-session-watch="${created?.id}"]'); return el ? el.textContent : ''; })()`), 5000);
  check("UI 2: new watch row appears in panel without ghost rows", String(domCreated).includes("UI 新建监督") && !String(domCreated).includes("别人的关注"));
  check("UI 2: runtime available state + no ghost when runtime present", panelShape?.runtime === "ok" || panelShape?.runtime === "degraded", String(panelShape?.runtime));

  // ---- pause / resume / patrol now / edit / detail / stop ----
  await click(p1, `[data-session-watch="${created.id}"] [data-watch-pause]`);
  const paused = await waitFor(async () => { const w = await watchOf(created.id); return w.state === "paused" && w.nextRunAt == null ? w : null; }, 5000);
  check("UI 3a: panel pause → server paused + nextRunAt cleared", Boolean(paused));
  const resumedBtn = await waitFor(async () => p1.ev(`!!document.querySelector('[data-session-watch="${created.id}"] [data-watch-resume]')`), 4000);
  check("UI 3a: paused row shows 继续 button", resumedBtn === true);
  await click(p1, `[data-session-watch="${created.id}"] [data-watch-resume]`);
  await sleep(700);
  const resumedWatch = await watchOf(created.id);
  const panelErr = await p1.ev(`document.querySelector('[data-watch-panel-error]')?.textContent ?? ''`);
  const resumed = resumedWatch.state === "active" ? resumedWatch : await waitFor(async () => { const w = await watchOf(created.id); return w.state === "active" ? w : null; }, 3000);
  check("UI 3b: panel resume → server active", Boolean(resumed), JSON.stringify({ state: resumedWatch.state, summary: resumedWatch.summary, panelErr }));
  await click(p1, `[data-session-watch="${created.id}"] [data-watch-patrol-now]`);
  const patrolled = await waitFor(async () => { const w = await watchOf(created.id); return (w.runs ?? []).some((r) => r.kind === "patrol") ? w : null; }, 6000);
  check("UI 3c: panel 立即巡检 → new patrol run recorded", Boolean(patrolled), JSON.stringify((patrolled?.runs ?? []).map((r) => `${r.kind}:${r.verdict}`)));
  await click(p1, `[data-session-watch="${created.id}"] [data-watch-edit]`);
  await sleep(150);
  await setVal(p1, `[data-watch-edit-form="${created.id}"] [data-watch-edit-title]`, "UI 改名监督");
  await click(p1, `[data-watch-edit-form="${created.id}"] [data-watch-edit-save]`);
  const edited = await waitFor(async () => { const w = await watchOf(created.id); return w.title === "UI 改名监督" ? w : null; }, 5000);
  check("UI 3d: panel edit saves title through API", Boolean(edited));
  await click(p1, `[data-session-watch="${created.id}"] [data-watch-detail]`);
  const detailShape = await waitFor(async () => p1.ev(`(() => {
    const d = document.querySelector('[data-session-watch-detail="${created.id}"]'); if (!d) return null;
    return { text: d.textContent, runs: d.querySelectorAll('[data-watch-runs] [data-watch-run-kind]').length };
  })()`), 5000);
  check("UI 3e: panel detail shows timeline + phase + wakePolicy budget",
    Boolean(detailShape) && detailShape.runs >= 1 && /phase active/.test(detailShape.text) && /预算 20\/时 100\/日/.test(detailShape.text),
    JSON.stringify(detailShape && { runs: detailShape.runs, text: detailShape.text.slice(0, 220), hasPhase: /phase active/.test(detailShape.text) }));
  const shotPanel = await p1.shot("02-session-watch-panel-actions-detail.png");
  await click(p1, `[data-session-watch="${created.id}"] [data-watch-stop]`);
  const stopped = await waitFor(async () => { const w = await watchOf(created.id); return w.state === "stopped" ? w : null; }, 5000);
  check("UI 3f: panel stop → server stopped", Boolean(stopped));

  // ---- BackgroundRow -> same scoped panel ----
  const bgShape = await waitFor(async () => p1.ev(`(() => {
    const b = document.querySelector('[data-bg-watches]'); if (!b) return null;
    const btns = [...b.querySelectorAll('button')].filter(x => x.getBoundingClientRect().width > 0);
    return { text: b.textContent, buttons: btns.length, labels: btns.map(x => x.textContent.trim()),
      hasOldPanelBtn: !!document.querySelector('[data-bg-watches-panel]') };
  })()`), 4000);
  check("UI 1: BackgroundRow watch summary is a single clean entry (no second 关注面板 button)",
    Boolean(bgShape) && /关注事项/.test(String(bgShape.text)) && bgShape?.buttons === 1 && !bgShape?.hasOldPanelBtn && !String(bgShape?.text).includes("→ Activity") && !bgShape?.labels.some((t) => t === "关注面板"),
    JSON.stringify(bgShape && { buttons: bgShape.buttons, labels: bgShape.labels, hasOld: bgShape.hasOldPanelBtn, text: bgShape.text.slice(0, 120) }));
  // close panel, then open via the single BackgroundRow entry
  await click(p1, "[data-watch-panel-close]");
  await sleep(150);
  await click(p1, "[data-bg-watches-open]");
  const bgOpened = await waitFor(async () => p1.ev(`(() => { const p = document.querySelector('[data-session-watch-panel]'); return p ? [...p.querySelectorAll('[data-session-watch]')].map(r => r.getAttribute('data-session-watch')) : null; })()`), 4000);
  check("UI 1: single BackgroundRow entry opens the session-scoped panel",
    Array.isArray(bgOpened) && bgOpened.includes(wp.id) && !bgOpened.includes(wother.id), JSON.stringify(bgOpened));
  await p1.shot("03-background-row-panel.png");

  // ---- ActivityPanel global + detail v2 fields + wake receipts ----
  await click(p1, '[data-nav="activity"]');
  await sleep(600);
  const actShape = await waitFor(async () => p1.ev(`(() => {
    const p = document.querySelector('[data-activity-panel]'); if (!p) return null;
    const rows = [...p.querySelectorAll('[data-act-watch]')];
    return { ids: rows.map(r => r.getAttribute('data-act-watch')),
      phases: rows.map(r => r.getAttribute('data-act-phase')),
      nextKinds: rows.map(r => r.querySelector('[data-act-next-run]')?.getAttribute('data-act-next-kind') ?? null),
      policies: rows.map(r => r.querySelector('[data-act-wake-policy]')?.textContent ?? null),
      stats: [...p.querySelectorAll('[data-act-stat]')].map(x => x.getAttribute('data-act-stat') + ':' + x.textContent) };
  })()`), 5000);
  check("UI Activity: global panel lists watches with phase + next-run kind + wakePolicy budget",
    Boolean(actShape) && actShape.ids.includes(wp.id) && actShape.ids.includes(wother.id) && actShape.nextKinds.includes("patrol") && actShape.nextKinds.includes("wake") &&
    actShape.policies.some((t) => /预算 7\/时 70\/日/.test(String(t))) && actShape.phases.every((x) => typeof x === "string" && x.length > 0),
    JSON.stringify(actShape));
  await click(p1, `[data-act-detail="${wp.id}"]`);
  const actDetail = await waitFor(async () => p1.ev(`(() => {
    const d = document.querySelector('[data-act-detail-drawer]'); if (!d) return null;
    return { text: d.textContent, receipts: d.querySelector('[data-act-wake-receipts]')?.textContent ?? '',
      runs: d.querySelectorAll('[data-act-runs] [data-act-run-kind]').length,
      meta: d.querySelector('[data-act-detail-meta]')?.textContent ?? '' };
  })()`), 5000);
  check("UI Activity: detail shows phase, wakePolicy budget, run timeline and wake receipt",
    Boolean(actDetail) && /phase：active/.test(actDetail.meta) && /预算 7\/时 70\/日/.test(actDetail.meta) &&
    /唤醒回执：/.test(actDetail.receipts) && /已送达/.test(actDetail.receipts) && actDetail.runs >= 1,
    JSON.stringify(actDetail && { meta: actDetail.meta.slice(0, 160), receipts: actDetail.receipts, runs: actDetail.runs }));
  await p1.ev(`(() => { const d = document.querySelector('[data-act-detail-drawer]'); if (d) d.scrollIntoView({ block: 'center' }); return true; })()`);
  await sleep(250);
  await p1.shot("04-activity-panel-detail.png");

  // ---- CronPanel bound-watch entry ----
  await click(p1, '[data-nav="cron"]');
  const cronShape = await waitFor(async () => p1.ev(`(() => {
    const b = document.querySelector('[data-cron-watches="job-qa"] [data-cron-watch="${wcron.id}"]');
    return b ? { text: b.textContent, panel: !!document.querySelector('[data-cron-panel]') } : null;
  })()`), 7000);
  check("UI 10: CronPanel shows bound watch chip for job-qa", Boolean(cronShape) && cronShape.panel && /关注：cron 关联关注/.test(cronShape.text), JSON.stringify(cronShape));
  await p1.shot("05-cron-panel-bound-watch.png");
  await click(p1, `[data-cron-watches="job-qa"] [data-cron-watch="${wcron.id}"]`);
  await sleep(400);
  const jumped = await waitFor(async () => p1.ev(`!!document.querySelector('[data-activity-panel]')`), 3000);
  check("UI 10: clicking cron bound watch jumps to Activity view", jumped === true);

  // ---- read-only role: header auth with readonly token, write buttons disabled ----
  const p2 = await openTab();
  await p2.send("Network.enable");
  await p2.send("Network.clearBrowserCookies");
  await p2.send("Network.setExtraHTTPHeaders", { headers: { Authorization: `Bearer ${readonlyToken()}` } });
  // Browser WS handshakes cannot carry an Authorization header; the server accepts ?token= for scripts.
  await p2.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const Native = window.WebSocket; const t = ${JSON.stringify(readonlyToken())}; window.WebSocket = class extends Native { constructor(url, protocols) { const u = String(url); super(u + (u.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(t), protocols); } }; })();` });
  await p2.goto(`${BASE}/?session=${owner}`);
  const roAuth = await waitFor(async () => p2.ev(`Promise.all([fetch('/api/auth/me').then(r=>r.json()), fetch('/api/watches',{method:'POST',headers:{'content-type':'application/json'},body:'{"title":"x"}'}).then(r=>r.status)]).then(([me,status])=>({me,status}))`), 5000);
  await p2.goto(`${BASE}/?session=${owner}`);
  await sleep(800);
  await waitFor(async () => p2.ev(`!!document.querySelector('[data-session-watch-toggle]')`), 6000);
  await click(p2, "[data-session-watch-toggle]");
  const roShape = await waitFor(async () => p2.ev(`(() => {
    const p = document.querySelector('[data-session-watch-panel]'); if (!p) return null;
    const sel = ['[data-watch-new-toggle]','[data-watch-pause]','[data-watch-resume]','[data-watch-patrol-now]','[data-watch-edit]','[data-watch-stop]','[data-watch-finish]'];
    const btns = sel.flatMap(s => [...p.querySelectorAll(s)].map(b => ({ s, disabled: b.disabled })));
    return { btns, ro: document.body.textContent.includes('只读'), rows: p.querySelectorAll('[data-session-watch]').length, body: document.body.innerText.slice(0, 200) };
  })()`), 5000);
  check("UI 5: readonly role renders write controls all disabled in session panel",
    Boolean(roAuth?.me?.readOnly) && roAuth?.status === 403 && Boolean(roShape) && roShape.btns.length >= 3 && roShape.btns.every((b) => b.disabled),
    JSON.stringify({ me: roAuth?.me, fetch: roAuth?.status, btns: roShape?.btns, ro: roShape?.ro, rows: roShape?.rows, body: roShape?.body }));
  await p2.shot("06-readonly-session-panel.png");
  // open form toggle if enabled? create form inputs should be disabled too; ensure no creation possible
  const roForm = await p2.ev(`(() => { const t = document.querySelector('[data-watch-new-toggle]'); if (t && !t.disabled) t.click(); return true; })()`);
  await sleep(250);
  const roInputs = await p2.ev(`(() => [...document.querySelectorAll('[data-session-watch-panel] [data-watch-title],[data-session-watch-panel] [data-watch-edit-title],[data-session-watch-panel] [data-watch-goal]')].map(i => i.disabled))()`);
  check("UI 5: readonly form inputs disabled (no ghost writes)", Array.isArray(roInputs) && roInputs.every(Boolean), JSON.stringify({ roForm, roInputs }));
  await p2.close();

  // ---- mobile 390x844: header entry, bottom-sheet panel inside viewport, buttons clickable ----
  const p3 = await openTab();
  await p3.setViewport(390, 844, true);
  await p3.send("Network.clearBrowserCookies");
  await p3.goto(BASE);
  const mlogin = await p3.ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'uiqa',password:'uiqa-pass'})}).then(r=>r.status)`);
  await p3.goto(`${BASE}/?session=${owner}`);
  const mHeader = await waitFor(async () => p3.ev(`(() => {
    const b = document.querySelector('[data-session-watch-toggle]'); if (!b) return null;
    const r = b.getBoundingClientRect(); const cs = getComputedStyle(b);
    return { label: b.getAttribute('aria-label') || '', count: b.querySelector('[data-watch-count]')?.textContent?.trim() ?? '',
      hasSvg: !!b.querySelector('svg'), iconD: b.querySelector('svg path')?.getAttribute('d') ?? '',
      border: parseFloat(cs.borderTopWidth) || 0, bg: cs.backgroundColor,
      l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height, vw: innerWidth };
  })()`), 6000);
  check("UI mobile: header watch entry is compact inline Activity icon (text-height, no capsule/count at rest)",
    Boolean(mHeader) && mlogin === 200 && mHeader.hasSvg && mHeader.iconD.includes("M3 12h4l2.5-7 4 14 2.5-7H21") &&
    /关注/.test(mHeader.label) && mHeader.count === "" && mHeader.border === 0 &&
    (mHeader.bg === "rgba(0, 0, 0, 0)" || mHeader.bg === "transparent") &&
    mHeader.l >= 0 && mHeader.r <= mHeader.vw && mHeader.w >= 20 && mHeader.h >= 20 && mHeader.h <= 28,
    JSON.stringify({ login: mlogin, header: mHeader }));
  await click(p3, "[data-session-watch-toggle]");
  const mobileShape = await waitFor(async () => p3.ev(`(() => {
    const p = document.querySelector('[data-session-watch-panel]'); if (!p) return null;
    const r = p.getBoundingClientRect(); const cs = getComputedStyle(p);
    const visible = (el) => { const s = getComputedStyle(el); const b = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
    const badButtons = [...p.querySelectorAll('button')].filter(visible).filter((el) => {
      const b = el.getBoundingClientRect();
      return b.left < Math.max(0, r.left) - 1 || b.right > Math.min(innerWidth, r.right) + 1;
    }).map((el) => ({ t: el.textContent.trim().slice(0, 24), l: el.getBoundingClientRect().left, r: el.getBoundingClientRect().right }));
    const hit = (sel) => {
      const el = p.querySelector(sel); if (!el) return null;
      const b = el.getBoundingClientRect(); const x = b.left + b.width / 2, y = b.top + b.height / 2;
      if (x < 0 || x > innerWidth || y < 0 || y > innerHeight) return { in: false, w: b.width, h: b.height };
      const at = document.elementFromPoint(x, y);
      return { in: true, w: b.width, h: b.height, clickable: !!at && (el === at || el.contains(at) || at.contains(el)) };
    };
    const body = p.querySelector('.watch-panel-body');
    return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight,
      position: cs.position, overflowX: document.documentElement.scrollWidth - innerWidth,
      panelOverflowX: body ? body.scrollWidth - body.clientWidth : p.scrollWidth - p.clientWidth,
      rows: p.querySelectorAll('[data-session-watch]').length, badButtons,
      hitNew: hit('[data-watch-new-toggle]'), hitDetail: hit('[data-watch-detail]'), hitClose: hit('[data-watch-panel-close]'),
      buttonMinH: Math.min(...[...p.querySelectorAll('button')].filter(visible).map((b) => b.getBoundingClientRect().height)) };
  })()`), 5000);
  check("UI mobile: panel is fixed and completely inside 390x844 viewport with no horizontal overflow",
    Boolean(mobileShape) && mobileShape.position === "fixed" && mobileShape.l >= 0 && mobileShape.t >= 0 &&
    mobileShape.r <= mobileShape.vw + 0.5 && mobileShape.b <= mobileShape.vh + 0.5 && mobileShape.w >= 300 && mobileShape.h >= 200 &&
    Math.abs(mobileShape.overflowX) <= 1 && mobileShape.panelOverflowX <= 1 && mobileShape.badButtons.length === 0,
    JSON.stringify(mobileShape && { box: [mobileShape.l, mobileShape.t, mobileShape.r, mobileShape.b], pos: mobileShape.position,
      overflowX: mobileShape.overflowX, panelOverflowX: mobileShape.panelOverflowX, bad: mobileShape.badButtons }));
  check("UI mobile: key panel buttons fit, are hit-testable and thumb-sized",
    Boolean(mobileShape) && ["hitNew", "hitDetail", "hitClose"].every((k) => mobileShape[k]?.in && mobileShape[k]?.clickable) &&
    mobileShape.hitNew.w >= 32 && mobileShape.hitNew.h >= 32 && mobileShape.hitDetail.w >= 32 && mobileShape.hitDetail.h >= 32 &&
    mobileShape.hitClose.w >= 32 && mobileShape.hitClose.h >= 32,
    JSON.stringify(mobileShape && { new: mobileShape.hitNew, detail: mobileShape.hitDetail, close: mobileShape.hitClose, minH: mobileShape.buttonMinH }));
  await p3.shot("07-mobile-session-panel.png");
  await click(p3, "[data-watch-new-toggle]");
  await sleep(250);
  const mobileForm = await p3.ev(`(() => {
    const p = document.querySelector('[data-session-watch-panel]'); const f = p?.querySelector('[data-watch-form]'); if (!p || !f) return null;
    const r = p.getBoundingClientRect();
    const inputs = [...f.querySelectorAll('input,select,button')].filter((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; });
    const bad = inputs.filter((el) => {
      if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) return false;
      const b = el.getBoundingClientRect(); return b.left < r.left - 1 || b.right > r.right + 1 || b.height < 28;
    }).map((el) => el.getAttribute('data-watch-title') !== null ? 'title' : el.tagName);
    const checkbox = f.querySelector('[data-watch-patrol-enabled]');
    return { inputs: inputs.length, bad, checkboxH: checkbox ? checkbox.closest('label')?.getBoundingClientRect().height ?? 0 : 0,
      fontSizes: [...f.querySelectorAll('input:not([type=checkbox]),select')].map((el) => parseFloat(getComputedStyle(el).fontSize)),
      bodyOverflowX: p.querySelector('.watch-panel-body')?.scrollWidth - p.querySelector('.watch-panel-body')?.clientWidth };
  })()`);
  check("UI mobile: create form layouts fit panel width with readable controls",
    Boolean(mobileForm) && mobileForm.inputs >= 4 && mobileForm.bad.length === 0 && mobileForm.bodyOverflowX <= 1 &&
    mobileForm.checkboxH >= 32 && mobileForm.fontSizes.every((n) => n >= 12),
    JSON.stringify(mobileForm));
  await p3.shot("08-mobile-session-form.png");
  await p3.close();

  // ---- attention indicator: tiny red number badge only when an attention exists, never grows the trigger ----
  await api(`/api/watches/${wp.id}/events`, { method: "POST", body: JSON.stringify({ kind: "attention", fingerprint: "ui-header-attn", summary: "需要确认方案" }) });
  const p4 = await openTab();
  await p4.setViewport(390, 844, true);
  await p4.send("Network.clearBrowserCookies");
  await p4.goto(BASE);
  await p4.ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'uiqa',password:'uiqa-pass'})}).then(r=>r.status)`);
  await p4.goto(`${BASE}/?session=${owner}`);
  const mAttn = await waitFor(async () => p4.ev(`(() => {
    const b = document.querySelector('[data-session-watch-toggle]'); if (!b) return null;
    const badge = b.querySelector('[data-watch-count]'); if (!badge) return null;
    const r = b.getBoundingClientRect(), br = badge.getBoundingClientRect(), bs = getComputedStyle(badge);
    return { trigger: { w: r.width, h: r.height, l: r.left, r: r.right }, count: badge.textContent.trim(),
      badge: { w: br.width, h: br.height, bg: bs.backgroundColor, font: parseFloat(bs.fontSize) }, vw: innerWidth };
  })()`), 6000);
  check("UI mobile: attention shows only a tiny red number badge and does not grow the compact trigger",
    Boolean(mAttn) && /^[0-9]+$/.test(mAttn.count) && mAttn.trigger.w >= 20 && mAttn.trigger.h >= 20 && mAttn.trigger.h <= 28 &&
    mAttn.trigger.l >= 0 && mAttn.trigger.r <= mAttn.vw && mAttn.badge.w <= 22 && mAttn.badge.h <= 16 &&
    /rgb\(/.test(mAttn.badge.bg) && mAttn.badge.bg !== "rgba(0, 0, 0, 0)",
    JSON.stringify(mAttn));
  await p4.shot("09-mobile-header-attention.png");
  await p4.close();

  await p1.goto(`${BASE}/?session=${owner}`);
  const dAttn = await waitFor(async () => p1.ev(`(() => {
    const b = document.querySelector('[data-session-watch-toggle]'); const badge = b?.querySelector('[data-watch-count]');
    if (!b || !badge) return null;
    const r = b.getBoundingClientRect(), br = badge.getBoundingClientRect();
    return { trigger: { w: r.width, h: r.height }, count: badge.textContent.trim(), badge: { w: br.width, h: br.height } };
  })()`), 6000);
  check("UI desktop: attention badge is small and does not enlarge the header trigger",
    Boolean(dAttn) && /^[0-9]+$/.test(dAttn.count) && dAttn.trigger.w >= 20 && dAttn.trigger.h >= 20 && dAttn.trigger.h <= 26 &&
    dAttn.badge.w <= 22 && dAttn.badge.h <= 16,
    JSON.stringify(dAttn));
  await p1.shot("10-desktop-header-attention.png");

  console.log(`screenshots: ${[shotPanel0, shotPanel].join(", ")} (+ 04/05/06 in ${shots})`);
} catch (e) {
  console.error(`FATAL: ${String(e?.stack ?? e)}`);
  console.error(`--- server log tail ---\n${serverLog.slice(-2000)}`);
  fail++;
}
try { if (p1) await p1.close(); } catch { /* ignore */ }
try { if (server && server.exitCode === null) { server.kill("SIGTERM"); await sleep(400); if (server.exitCode === null) server.kill("SIGKILL"); } } catch { /* ignore */ }
try { if (edge && edge.exitCode === null) edge.kill("SIGTERM"); } catch { /* ignore */ }
console.log(`\nproactivity-v2-ui: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

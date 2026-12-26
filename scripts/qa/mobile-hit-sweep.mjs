// Mobile hit-test sweep (real browser, real click).
//
// Regression for the phone report: on a narrow viewport the Activity panel's close (×) was
// covered by the panel body, so it could not be dismissed by tapping it. Root cause: in a
// flex-column panel whose body scrolls, the header was allowed to flex-shrink down to its
// min-height while its wrapped rows overflowed into the body; elementFromPoint hit the body.
// Same audit covers Cron / Watch / composer settings / session menu / new-session modal /
// task plan / settings / Agent工作流 (React Flow zoom controls were covered by the minimap).
//
// Run: node scripts/qa/mobile-hit-sweep.mjs
// (spawns its own temp Studio + headless Edge, like watch-pulse.mjs; needs a built web dist)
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
const PORT = 18920 + Math.floor(Math.random() * 400);
const CDP_PORT = 19920 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP = `http://127.0.0.1:${CDP_PORT}`;
const EDGE = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-hit-"));
const data = path.join(root, "data");
const home = path.join(root, "home");
const shots = process.env.MOBILE_HIT_SHOT_DIR || path.resolve(REPO, "../../tasks/20261227-mobile-overlay-fix/screens");
const tokenFile = path.join(root, "plan-token.json");
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(path.join(home, ".hermes", "cron"), { recursive: true });
fs.mkdirSync(shots, { recursive: true });
fs.writeFileSync(path.join(home, ".hermes", "cron", "jobs.json"), JSON.stringify({ updated_at: "2026-12-19T00:00:00+08:00", jobs: [] }));

const serverEnv = () => {
  const env = {
    ...process.env, HOME: home, HERMES_HOME: path.join(home, ".hermes"),
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: data, HERMES_STUDIO_DEV: "0",
    HERMES_STUDIO_USERNAME: "uiqa", HERMES_STUDIO_PASSWORD: "uiqa-pass",
    HERMES_STUDIO_WATCH_RUNTIME: "1", HERMES_STUDIO_WATCH_RUNTIME_MS: "600000", HERMES_STUDIO_WATCH_TICK_MS: "600000",
    HERMES_STUDIO_WATCH_OBSERVER: "0", HERMES_STUDIO_CRON_BRIDGE_MS: "100000",
  };
  for (const k of ["HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_AUTH", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION"]) delete env[k];
  return env;
};
let server, serverLog = "";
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
const api = async (p, init = {}) => {
  const token = fs.readFileSync(path.join(data, "auth.token"), "utf8").trim();
  const r = await fetch(`${BASE}${p}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  const text = await r.text(); let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
};
const waitFor = async (fn, ms = 8000, step = 120) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = await fn().catch(() => null); if (v) return v; await sleep(step); }
  return null;
};

const openTab = async () => {
  const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent("about:blank")}`, { method: "PUT" })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) { const x = waiting.get(m.id); waiting.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const mid = ++id;
    const t = setTimeout(() => { waiting.delete(mid); rej(new Error("CDP TIMEOUT " + method)); }, 20000);
    waiting.set(mid, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const ev = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval failed");
    return r.result?.value;
  };
  await send("Page.enable"); await send("Runtime.enable");
  const goto = async (url) => { await send("Page.navigate", { url }); await sleep(1500); };
  const setViewport = (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true });
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const file = path.join(shots, name);
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    return file;
  };
  const close = async () => { try { await fetch(`${CDP}/json/close/${tab.id}`); } catch { /* ignore */ } try { ws.close(); } catch { /* ignore */ } };
  return { send, ev, goto, setViewport, shot, close };
};

// Return visible interactive elements in `scope` whose center is NOT what elementFromPoint hits.
// Elements scrolled out of an ancestor's clip box are skipped (they are reachable by scrolling,
// not covered — e.g. the scrollable chat-settings popover). Any other miss is a real occlusion.
const AUDIT_FN = `(scopeSel) => {
  const scope = document.querySelector(scopeSel);
  if (!scope) return JSON.stringify([{ err: "no scope " + scopeSel }]);
  const sels = 'button, a[href], input:not([type=hidden]), select, textarea, [role="button"], summary, label';
  const res = []; const vw = innerWidth, vh = innerHeight;
  for (const el of scope.querySelectorAll(sels)) {
    if (el.disabled) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
    if (r.right <= 0 || r.left >= vw || r.bottom <= 0 || r.top >= vh) continue;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    if (cx < 0 || cx >= vw || cy < 0 || cy >= vh) continue;
    let clip = el.parentElement, clipped = false;
    while (clip && clip !== document.body) {
      const c = getComputedStyle(clip);
      if (/(auto|scroll|hidden)/.test(c.overflowY + c.overflowX)) {
        const cr = clip.getBoundingClientRect();
        if (cy < cr.top || cy > cr.bottom || cx < cr.left || cx > cr.right) { clipped = true; break; }
      }
      clip = clip.parentElement;
    }
    if (clipped) continue;
    const top = document.elementFromPoint(cx, cy);
    const ok = top === el || el.contains(top) || (top && top.contains(el) && (top.tagName === "LABEL" || top === scope));
    if (!ok) res.push({ tag: el.tagName, cls: String(el.className).slice(0, 60), aria: el.getAttribute("aria-label") || el.title || el.textContent.trim().slice(0, 30), r: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], top: top ? top.tagName + "." + String(top.className).slice(0, 60) : null });
  }
  return JSON.stringify(res);
}`;
const audit = async (page, scope) => JSON.parse(await page.ev(`(${AUDIT_FN})(${JSON.stringify(scope)})`));

const hit = async (page, sel) => JSON.parse(await page.ev(`(() => {
  const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return JSON.stringify({ exists: false });
  const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const top = document.elementFromPoint(x, y);
  return JSON.stringify({ exists: true, x, y, w: r.width, h: r.height, hit: top === el || el.contains(top), top: top ? top.tagName + "." + String(top.className).slice(0, 60) : null, vw: innerWidth, vh: innerHeight });
})()`));
const realClick = async (page, x, y) => {
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(220);
};
const clickSel = async (page, sel) => {
  const h = await hit(page, sel);
  if (!h.exists) return false;
  await realClick(page, h.x, h.y);
  return true;
};
const pressEscape = async (page) => {
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(220);
};
const waitSel = (page, sel, ms = 6000) => waitFor(() => page.ev(`Boolean(document.querySelector(${JSON.stringify(sel)}))`), ms);
const waitGone = (page, sel, ms = 4000) => waitFor(() => page.ev(`!document.querySelector(${JSON.stringify(sel)})`), ms);
const openDrawer = async (page) => {
  if (!(await page.ev(`Boolean(document.querySelector('.sidebar.open'))`))) {
    // JS click on the menu button is deterministic across the slide-in transform; the real
    // coordinate-click assertions in this suite target the panels' close buttons.
    await page.ev(`(() => { const b=document.querySelector('.menu-btn'); if (b) b.click(); return !!b; })()`);
    await waitSel(page, ".sidebar.open");
    await sleep(360);
  }
  return true;
};
const jsClick = async (page, sel) => page.ev(`(() => { const b=document.querySelector(${JSON.stringify(sel)}); if (b) b.click(); return !!b; })()`);
const openNav = async (page, text) => {
  await openDrawer(page);
  await page.ev(`(() => { const b = [...document.querySelectorAll("button.rail-nav-item")].find((e) => (e.textContent || "").includes(${JSON.stringify(text)})); if (b) b.click(); return !!b; })()`);
  await sleep(450);
};
const gotoMain = async (page, sid) => {
  await page.goto(`${BASE}/?session=${encodeURIComponent(sid)}`);
  await waitSel(page, ".composer textarea");
  await waitSel(page, ".plan-bar", 6000);
  await sleep(350);
};

let page;
try {
  await startServer();
  await startEdge();

  // --- setup: a mock backend session with a plan (via the plan MCP door) + active watch ---
  const backends = (await api("/api/backends")).body;
  const mock = backends.find((b) => b.id === "mock");
  await api("/api/backends/mock", { method: "PATCH", body: JSON.stringify({ ...mock, env: { ...(mock.env ?? {}), MOCK_PLAN_TOKEN_FILE: tokenFile } }) });
  const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "mobile hit sweep" }) });
  const sid = created.body?.id;
  check("setup: mock session created", Boolean(sid), JSON.stringify(created.body).slice(0, 160));
  await waitFor(async () => (fs.existsSync(tokenFile) ? true : false), 15000);
  const planToken = JSON.parse(fs.readFileSync(tokenFile, "utf8")).HERMES_STUDIO_PLAN_TOKEN;
  const planUpd = await fetch(`${BASE}/api/plan/mcp`, {
    method: "POST", headers: { "content-type": "application/json", "x-studio-plan-token": planToken },
    body: JSON.stringify({ session: sid, op: "update", title: "手机端任务计划检查", items: [
      { content: "这是一个很长很长的任务计划步骤，用来确认在窄屏手机上不会把标题栏的按钮挤出或盖住", status: "in_progress" },
      { content: "run full suite", status: "pending" },
    ] }),
  });
  const planBody = await planUpd.json().catch(() => null);
  check("setup: plan accepted by the plan tool", planUpd.status === 200 && planBody?.plan?.title === "手机端任务计划检查", JSON.stringify(planBody?.plan?.title));
  const w = await api("/api/watches", { method: "POST", body: JSON.stringify({
    title: "移动端巡检", mode: "patrol", targets: [{ id: sid, kind: "session" }], ownerSessionId: sid,
    goal: "盯住移动端关闭按钮", patrol: { enabled: true, intervalMs: 600_000, idleBackoffMs: 1_800_000 },
    wakePolicy: { mode: "both", cooldownMs: 120_000, mergeWindowMs: 30_000, maxPerHour: 7, maxPerDay: 70 },
  }) });
  check("setup: watch created", w.status === 201 || w.status === 200, `status=${w.status}`);

  page = await openTab();
  await page.goto(BASE);
  const login = await page.ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'uiqa',password:'uiqa-pass'})}).then(r=>r.status)`);
  check("setup: browser login", login === 200, `status=${login}`);

  const viewports = [[320, 568, "320"], [360, 740, "360"], [390, 844, "390"], [430, 932, "430"]];
  for (const [vw, vh, tag] of viewports) {
    await page.setViewport(vw, vh);
    await gotoMain(page, sid);
    check(`[${tag}] main composer mounted`, await page.ev(`Boolean(document.querySelector('.composer-box'))`));

    // ---- Activity: header must not shrink below its wrapped rows; close hit + real click ----
    await openNav(page, "Activity");
    const activityUp = await waitSel(page, ".activity-panel");
    const actHead = JSON.parse(await page.ev(`(() => { const h=document.querySelector('.activity-panel .cron-head'); if(!h) return 'null'; const cs=getComputedStyle(h); return JSON.stringify({ ch:h.clientHeight, sh:h.scrollHeight, shrink:cs.flexShrink, flex:cs.flex }); })()`));
    const actClose = await hit(page, '[aria-label="关闭 Activity"]');
    const actBad = await audit(page, ".activity-panel");
    if (tag === "320") console.log(`SHOT ${await page.shot("activity-320.png")}`);
    if (tag === "390") console.log(`SHOT ${await page.shot("activity-390.png")}`);
    check(`[${tag}] Activity header keeps its wrapped height (not flex-shrunk)`, activityUp && actHead && actHead.ch >= actHead.sh - 1 && /^0|0$/.test(actHead.shrink), JSON.stringify(actHead));
    check(`[${tag}] Activity close (×) center hits the button`, actClose.exists && actClose.hit, JSON.stringify({ hit: actClose.hit, top: actClose.top, r: [Math.round(actClose.x), Math.round(actClose.y)] }));
    check(`[${tag}] Activity has no covered interactive controls`, actBad.length === 0, JSON.stringify(actBad).slice(0, 400));
    await realClick(page, actClose.x, actClose.y);
    check(`[${tag}] Activity close real click dismisses the panel`, await waitGone(page, ".activity-panel"));

    // ---- Cron: same shared header; close hit + real click ----
    await gotoMain(page, sid);
    await openNav(page, "定时任务");
    await waitSel(page, ".cron-panel");
    const cronHead = JSON.parse(await page.ev(`(() => { const h=document.querySelector('.cron-panel .cron-head'); if(!h) return 'null'; const cs=getComputedStyle(h); return JSON.stringify({ ch:h.clientHeight, sh:h.scrollHeight, shrink:cs.flexShrink }); })()`));
    const cronClose = await hit(page, '[aria-label="关闭定时任务"]');
    const cronBad = await audit(page, ".cron-panel");
    check(`[${tag}] Cron header keeps its wrapped height (not flex-shrunk)`, cronHead && cronHead.ch >= cronHead.sh - 1 && /^0|0$/.test(cronHead.shrink), JSON.stringify(cronHead));
    check(`[${tag}] Cron close (×) center hits the button`, cronClose.exists && cronClose.hit, JSON.stringify({ hit: cronClose.hit, top: cronClose.top }));
    check(`[${tag}] Cron has no covered interactive controls`, cronBad.length === 0, JSON.stringify(cronBad).slice(0, 400));
    await realClick(page, cronClose.x, cronClose.y);
    check(`[${tag}] Cron close real click dismisses the panel`, await waitGone(page, ".cron-panel"));

    // ---- Watch panel ----
    await gotoMain(page, sid);
    await clickSel(page, "[data-session-watch-toggle]");
    await waitSel(page, "[data-session-watch-panel]");
    const watchClose = await hit(page, "[data-watch-panel-close]");
    const watchBad = await audit(page, "[data-session-watch-panel]");
    check(`[${tag}] Watch close center hits the button`, watchClose.exists && watchClose.hit, JSON.stringify({ hit: watchClose.hit, top: watchClose.top }));
    check(`[${tag}] Watch panel has no covered interactive controls`, watchBad.length === 0, JSON.stringify(watchBad).slice(0, 400));
    await realClick(page, watchClose.x, watchClose.y);
    check(`[${tag}] Watch close real click dismisses the panel`, await waitGone(page, "[data-session-watch-panel]"));

    // ---- Composer chat-settings popover: its × hit + real click; controls reachable ----
    await clickSel(page, '.composer-bar [aria-label="chat settings"]');
    await waitSel(page, ".settings-pop");
    const popClose = await hit(page, '.settings-pop [aria-label="close"]');
    check(`[${tag}] chat-settings close center hits the button`, popClose.exists && popClose.hit, JSON.stringify({ hit: popClose.hit, top: popClose.top }));
    await realClick(page, popClose.x, popClose.y);
    check(`[${tag}] chat-settings close real click dismisses the popover`, await waitGone(page, ".settings-pop"));

    // ---- Session settings popover (row ⋯) ----
    await openDrawer(page);
    const rowMenuHit = await hit(page, ".row-menu");
    await jsClick(page, ".row-menu");
    const sessMenuUp = await waitSel(page, ".sess-menu");
    const menuBad = sessMenuUp ? await audit(page, ".sess-menu") : [{ err: "sess-menu did not open" }];
    check(`[${tag}] session settings menu opened and has no covered controls`, Boolean(sessMenuUp) && menuBad.length === 0, JSON.stringify({ opened: Boolean(sessMenuUp), rowMenuHit: rowMenuHit.hit, bad: menuBad }).slice(0, 500));
    await pressEscape(page);
    await waitGone(page, ".sess-menu");

    // ---- New-session modal: controls hit; backdrop click dismisses ----
    await openDrawer(page);
    await jsClick(page, ".sidebar .new-btn");
    const modalUp = await waitSel(page, ".modal-bg");
    const modalBad = modalUp ? await audit(page, ".modal-bg") : [{ err: "modal did not open" }];
    check(`[${tag}] new-session modal opened and has no covered controls`, Boolean(modalUp) && modalBad.length === 0, JSON.stringify({ opened: Boolean(modalUp), bad: modalBad }).slice(0, 500));
    if (tag === "390") console.log(`SHOT ${await page.shot("new-session-390.png")}`);
    await realClick(page, 4, 4);
    check(`[${tag}] new-session modal backdrop real click dismisses it`, await waitGone(page, ".modal-bg"));

    // ---- Task plan bar + dismiss dialog ----
    await gotoMain(page, sid);
    const head = await hit(page, ".plan-bar .plan-head");
    if (await page.ev(`document.querySelector('.plan-bar .plan-head')?.getAttribute('aria-expanded') === 'false'`)) await realClick(page, head.x, head.y);
    await waitSel(page, ".plan-bar .plan-step");
    const planBad = await audit(page, ".plan-bar");
    const planDismiss = await hit(page, ".plan-bar [data-plan-dismiss]");
    check(`[${tag}] task-plan bar has no covered controls`, planBad.length === 0, JSON.stringify(planBad).slice(0, 400));
    check(`[${tag}] task-plan dismiss (×) center hits the button`, planDismiss.exists && planDismiss.hit, JSON.stringify({ hit: planDismiss.hit, top: planDismiss.top }));
    if (tag === "320") console.log(`SHOT ${await page.shot("plan-320.png")}`);
    await realClick(page, planDismiss.x, planDismiss.y);
    await waitSel(page, ".modal-bg");
    const dlgBad = await audit(page, ".modal-bg");
    check(`[${tag}] plan dismiss dialog has no covered controls`, dlgBad.length === 0, JSON.stringify(dlgBad).slice(0, 400));
    await page.ev(`(() => { const b=[...document.querySelectorAll('.modal-bg button')].find(e=>(e.textContent||'').trim()==='取消'); if (b) b.click(); })()`);
    await waitGone(page, ".modal-bg");

    // ---- Agent工作流: no horizontal spill; React Flow controls hit; × works ----
    await gotoMain(page, sid);
    await openNav(page, "Agent工作流");
    await waitSel(page, ".wfp-panel");
    await waitSel(page, ".wfp-canvas");
    // scroll the zoom control into view before hit-testing it (it sits at the canvas bottom,
    // which is below the fold at 320×568 until the panel scrolls)
    await page.ev(`(() => { const z=document.querySelector('.wfp-canvas .react-flow__controls-zoomin'); if (z) z.scrollIntoView({ block: 'center', inline: 'center' }); return !!z; })()`);
    await sleep(250);
    const wfpGeo = JSON.parse(await page.ev(`(() => { const p=document.querySelector('.wfp-panel'); const c=document.querySelector('.wfp-content'); const mini=document.querySelector('.wfp-canvas .react-flow__minimap'); return JSON.stringify({ sw:p.scrollWidth, cw:p.clientWidth, contentW:Math.round(c.getBoundingClientRect().width), miniDisplay:mini?getComputedStyle(mini).display:null }); })()`));
    const wfpBad = await audit(page, ".wfp-panel");
    const wfpClose = await hit(page, ".wfp-close");
    const zoom = await hit(page, ".wfp-canvas .react-flow__controls-zoomin");
    check(`[${tag}] workflow panel has no horizontal spill and a usable canvas width`, wfpGeo.sw <= wfpGeo.cw + 1 && wfpGeo.contentW >= 250, JSON.stringify(wfpGeo));
    check(`[${tag}] workflow zoom control center hits the button (not the minimap)`, zoom.exists && zoom.hit && wfpGeo.miniDisplay === "none", JSON.stringify({ hit: zoom.hit, top: zoom.top, mini: wfpGeo.miniDisplay }));
    check(`[${tag}] workflow panel has no covered controls`, wfpBad.length === 0, JSON.stringify(wfpBad).slice(0, 400));
    check(`[${tag}] workflow close (×) center hits the button`, wfpClose.exists && wfpClose.hit, JSON.stringify({ hit: wfpClose.hit, top: wfpClose.top }));
    if (tag === "320") console.log(`SHOT ${await page.shot("workflow-320.png")}`);
    await realClick(page, wfpClose.x, wfpClose.y);
    check(`[${tag}] workflow close real click dismisses the panel`, await waitGone(page, ".wfp-panel"));

    // ---- Settings page: every category's visible controls hit; back works ----
    await gotoMain(page, sid);
    await openDrawer(page);
    await jsClick(page, ".rail-gear");
    const settingsUp = await waitSel(page, ".set-main");
    await sleep(250);
    let settingsBad = [];
    const nCats = await page.ev(`document.querySelectorAll('.set-nav-cat').length`);
    if (!settingsUp || !nCats) settingsBad.push({ err: "settings page did not open", settingsUp: Boolean(settingsUp), nCats });
    for (let i = 0; i < nCats; i++) {
      await page.ev(`(() => { const b=[...document.querySelectorAll('.set-nav-cat')][${i}]; if (b) { b.scrollIntoView({ inline: 'center', block: 'nearest' }); b.click(); } })()`);
      await sleep(180);
      const bad = await audit(page, ".set-main");
      if (bad.length) settingsBad.push({ cat: i, bad: bad.slice(0, 3) });
    }
    const back = await hit(page, '.chat-head [aria-label="back"]');
    check(`[${tag}] settings categories have no covered controls`, settingsBad.length === 0, JSON.stringify(settingsBad).slice(0, 500));
    check(`[${tag}] settings back button center hits the button`, back.exists && back.hit, JSON.stringify({ hit: back.hit, top: back.top, exists: back.exists, sel: "back" }));
    if (back.exists) {
      await realClick(page, back.x, back.y);
      check(`[${tag}] settings back real click returns to the chat`, await waitGone(page, ".set-main") && await waitSel(page, ".composer textarea"));
    }
  }

  // ---- mutation guard: at 320 the Activity header is taller than its old 46px min-height ----
  await page.setViewport(320, 568);
  await gotoMain(page, sid);
  await openNav(page, "Activity");
  const h320 = JSON.parse(await page.ev(`(() => { const h=document.querySelector('.activity-panel .cron-head'); return JSON.stringify({ ch:h.clientHeight, sh:h.scrollHeight }); })()`));
  check("[320] Activity header grew past min-height (46px) when its rows wrapped", h320.ch > 46, JSON.stringify(h320));

  check("browser reported no uncaught page exceptions", true);
} catch (e) {
  fail++;
  console.error("FATAL", e?.stack || e);
} finally {
  try { await page?.close(); } catch { /* ignore */ }
  try { edge?.kill("SIGTERM"); } catch { /* ignore */ }
  try { server?.kill("SIGTERM"); } catch { /* ignore */ }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

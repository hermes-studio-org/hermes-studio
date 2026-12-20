// v0.62.6 plan dismiss confirmation — real browser (desktop 1440×980 + phone 390×844).
// Proves the operator's 0.62.6 refinements:
//   · collapsed 「任务计划」 row has NO dismiss control; expanding the card reveals it;
//   · clicking × opens a role=dialog / aria-modal confirmation (NOT a direct clear);
//   · initial focus is the safe Cancel button, Tab/Shift+Tab stay inside, focus returns to × on cancel;
//   · Cancel, backdrop click and Escape close the dialog WITHOUT calling clear (plan stays);
//   · only the 清理 button clears the plan; transcript rows are untouched;
//   · desktop + mobile screenshots for collapsed / expanded / dialog / after-cancel / after-confirm.
// Run: node scripts/qa/plan-dismiss-confirm.mjs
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
const PORT = 18820 + Math.floor(Math.random() * 300);
const CDP_PORT = 19920 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP = `http://127.0.0.1:${CDP_PORT}`;
const EDGE = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-confirm-"));
const data = path.join(root, "data");
const home = path.join(root, "home");
const shots = process.env.PLAN_CONFIRM_SHOT_DIR || path.resolve(REPO, "../../tasks/20261220-plan-dismiss-confirm/screens");
const TOKEN_FILE = path.join(data, "confirm-token.json");
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(path.join(home, ".hermes", "cron"), { recursive: true });
fs.mkdirSync(shots, { recursive: true });
fs.writeFileSync(path.join(home, ".hermes", "cron", "jobs.json"), JSON.stringify({ updated_at: "2026-12-19T00:00:00+08:00", jobs: [] }));

const serverEnv = () => {
  const env = {
    ...process.env, HOME: home, HERMES_HOME: path.join(home, ".hermes"),
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: data, HERMES_STUDIO_DEV: "1",
    HERMES_STUDIO_USERNAME: "uiqa", HERMES_STUDIO_PASSWORD: "uiqa-pass",
    HERMES_STUDIO_CRON_BRIDGE_MS: "100000",
  };
  for (const k of ["HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_ENDPOINT", "STUDIO_COCKPIT_TOKEN", "STUDIO_COCKPIT_SESSION", "STUDIO_COCKPIT_ENDPOINT"]) delete env[k];
  return env;
};
let server; let serverLog = "";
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
const waitFor = async (fn, ms = 8000, step = 150) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(step);
  }
  return null;
};
const planOf = async (id) => (await api(`/api/sessions/${id}/plan`)).body?.plan ?? null;
const msgsOf = async (id) => (await api(`/api/sessions/${id}/messages`)).body?.messages ?? [];
const statusOf = async (id) => ((await api("/api/sessions")).body?.live ?? []).find((s) => s.id === id)?.status ?? "";
const idle = async (id, ms = 40000) => {
  const t0 = Date.now();
  for (;;) {
    const st = await statusOf(id);
    if (st !== "running" && st !== "starting") return st;
    if (Date.now() - t0 > ms) return st;
    await sleep(250);
  }
};
const say = async (id, text) => {
  await idle(id);
  await api(`/api/sessions/${id}/prompt`, { method: "POST", body: JSON.stringify({ text }) });
  await idle(id, 60000);
  await sleep(400);
};

/** Minimal MCP stdio conversation with the real plan-server child (only update_plan needed). */
function mcpChild(env) {
  const child = spawn(process.execPath, ["packages/server/mcp/plan-server.mjs"], { cwd: REPO, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  let buf = ""; let nextId = 1; const pending = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const slot = pending.get(msg.id);
      if (slot) { pending.delete(msg.id); slot(msg); }
    }
  });
  const call = (method, params = {}, to = 8000) => new Promise((res, rej) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); rej(new Error(`TIMEOUT ${method}`)); }, to);
    pending.set(id, (m) => { clearTimeout(timer); res(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  return { child, call, notify };
}
const textOf = (msg) => msg?.result?.content?.[0]?.text ?? msg?.error?.message ?? "";
const startMcp = async (env) => {
  const m = mcpChild(env);
  await m.call("initialize", { protocolVersion: "1", capabilities: {}, clientInfo: { name: "plan-confirm-sweep", version: "1" } });
  m.notify("notifications/initialized");
  return m;
};
const mkSession = async (title) => {
  fs.rmSync(TOKEN_FILE, { force: true });
  const r = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title }) });
  if (!r.body?.id) throw new Error(`session create failed ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.id;
  await waitFor(async () => ((await api("/api/sessions")).body?.live ?? []).some((s) => s.id === id && s.status === "ready"), 15000);
  const env = await waitFor(async () => {
    if (!fs.existsSync(TOKEN_FILE)) return null;
    const e = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
    return e.HERMES_STUDIO_PLAN_SESSION === id ? e : null;
  }, 8000);
  if (!env) throw new Error(`mock did not write the plan token for ${id}`);
  return { id, env };
};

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
  const key = async (k, opts = {}) => {
    const code = k === "Tab" ? "Tab" : k === "Escape" ? "Escape" : k;
    const vk = k === "Tab" ? 9 : k === "Escape" ? 27 : 0;
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: opts.shift ? 8 : 0 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: opts.shift ? 8 : 0 });
  };
  const clickXY = async (x, y) => {
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const file = path.join(shots, name);
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    console.log(`SHOT ${file}`);
    return file;
  };
  const close = async () => { try { await fetch(`${CDP}/json/close/${tab.id}`); } catch { /* ignore */ } try { ws.close(); } catch { /* ignore */ } };
  return { send, ev, goto, shot, close, exceptions, setViewport, key, clickXY };
};
const loginPage = async (page) => {
  await page.goto(BASE);
  return page.ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'uiqa',password:'uiqa-pass'})}).then(r=>r.status)`);
};
const dom = (page) => page.ev(`(() => {
  const bar = document.querySelector('.plan-bar');
  const head = document.querySelector('.plan-bar .plan-head');
  const expanded = head?.getAttribute('aria-expanded') === 'true';
  const btn = document.querySelector('.plan-bar [data-plan-dismiss]');
  const headRow = document.querySelector('.plan-bar .plan-bar-head');
  const r = btn?.getBoundingClientRect();
  const dlg = document.querySelector('[data-plan-dismiss-dialog]');
  const bg = document.querySelector('[data-plan-dismiss-backdrop]');
  const cancel = dlg?.querySelector('[data-plan-dismiss-cancel]');
  const confirm = dlg?.querySelector('[data-plan-dismiss-confirm]');
  const dr = dlg?.getBoundingClientRect();
  const cr = cancel?.getBoundingClientRect();
  const ar = confirm?.getBoundingClientRect();
  const active = document.activeElement;
  return {
    bar: !!bar, expanded, dots: bar?.querySelectorAll('.plan-dots .dot').length ?? 0,
    count: bar?.querySelector('.plan-count')?.textContent ?? '', state: bar?.querySelector('.plan-state')?.textContent ?? '',
    dismiss: !!btn, dismissCount: bar?.querySelectorAll('[data-plan-dismiss]').length ?? 0,
    dismissLabel: btn?.getAttribute('aria-label') ?? '', dismissTitle: btn?.getAttribute('title') ?? '',
    dismissHaspopup: btn?.getAttribute('aria-haspopup') ?? '',
    dismissW: r?.width ?? 0, dismissH: r?.height ?? 0, dismissL: r?.left ?? -1, dismissR: r?.right ?? -1,
    inBarHead: !!headRow?.contains(btn), nestedInExpand: btn?.closest('.plan-head') !== null && btn?.closest('.plan-head') !== undefined,
    dialog: !!dlg, backdrop: !!bg, dialogRole: dlg?.getAttribute('role') ?? '', ariaModal: dlg?.getAttribute('aria-modal') ?? '',
    dialogTitle: dlg?.querySelector('#plan-dismiss-title')?.textContent ?? '',
    dialogDesc: dlg?.querySelector('#plan-dismiss-desc')?.textContent ?? '',
    dialogLabelledby: dlg?.getAttribute('aria-labelledby') ?? '', dialogDescribedby: dlg?.getAttribute('aria-describedby') ?? '',
    cancel: !!cancel, confirm: !!confirm, cancelText: cancel?.textContent?.trim() ?? '', confirmText: confirm?.textContent?.trim() ?? '',
    cancelClass: cancel?.className ?? '', confirmClass: confirm?.className ?? '',
    cancelW: cr?.width ?? 0, cancelH: cr?.height ?? 0, confirmW: ar?.width ?? 0, confirmH: ar?.height ?? 0,
    dialogTop: dr?.top ?? -1, dialogBottom: dr?.bottom ?? -1, dialogL: dr?.left ?? -1, dialogR: dr?.right ?? -1,
    activeCancel: active === cancel, activeConfirm: active === confirm, activeDismiss: active === btn,
    cards: document.querySelectorAll('.plan-card').length,
    msgCount: document.querySelectorAll('.stream-inner .msg').length,
    streamText: document.querySelector('.stream-inner')?.textContent ?? '',
    overflowX: document.documentElement.scrollWidth - innerWidth,
    barOverflow: bar ? bar.scrollWidth - bar.clientWidth : 0,
    vw: innerWidth, vh: innerHeight,
  };
})()`);
const expand = async (page) => {
  await page.ev(`(() => { const h = document.querySelector('.plan-bar .plan-head'); if (h && h.getAttribute('aria-expanded') !== 'true') h.click(); })()`);
  await waitFor(async () => { const x = await dom(page); return x.expanded ? x : null; }, 4000);
  await sleep(500);
};
const openConfirm = async (page) => {
  await page.ev(`document.querySelector('.plan-bar [data-plan-dismiss]')?.click()`);
  return waitFor(async () => { const x = await dom(page); return x.dialog ? x : null; }, 4000);
};

let mcp;
try {
  await startServer();
  await startEdge();
  const row0 = (await api("/api/backends/mock")).body;
  check("setup: mock backend row exists", Boolean(row0?.id));
  await api("/api/backends/mock", { method: "PATCH", body: JSON.stringify({ ...row0, nativePlanSource: "none", env: { ...(row0?.env ?? {}), MOCK_PLAN_TOKEN_FILE: TOKEN_FILE } }) });

  const p1 = await openTab();
  const login = await loginPage(p1);
  check("browser: operator login works", login === 200, `status=${login}`);

  const S = await mkSession("Plan dismiss confirm");
  mcp = await startMcp({ HERMES_STUDIO_PLAN_ENDPOINT: S.env.HERMES_STUDIO_PLAN_ENDPOINT, HERMES_STUDIO_PLAN_TOKEN: S.env.HERMES_STUDIO_PLAN_TOKEN, HERMES_STUDIO_PLAN_SESSION: S.id });
  await mcp.call("tools/call", { name: "update_plan", arguments: {
    title: "确认弹窗任务",
    items: [{ content: "第一步", status: "completed" }, { content: "第二步", status: "pending" }, { content: "第三步", status: "pending" }],
  } });
  await say(S.id, "confirm dialog history");
  const msgsBefore = await msgsOf(S.id);
  const planBefore = await planOf(S.id);
  check("setup: plan exists with unfinished steps + transcript history rows",
    Boolean(planBefore) && planBefore.items.length === 3 && msgsBefore.length >= 3,
    JSON.stringify({ terminal: planBefore?.terminal, msgs: msgsBefore.length }));

  // ===== Desktop =====
  await p1.goto(`${BASE}/?session=${S.id}`);
  const collapsed = await waitFor(async () => { const x = await dom(p1); return x.bar ? x : null; }, 8000);
  check("desktop: collapsed 「任务计划」 row has NO dismiss control",
    collapsed?.bar === true && collapsed.expanded === false && collapsed.dismiss === false && collapsed.dismissCount === 0,
    JSON.stringify({ bar: collapsed?.bar, expanded: collapsed?.expanded, dismiss: collapsed?.dismiss, count: collapsed?.dismissCount }));
  await p1.shot("01-desktop-collapsed.png");

  await expand(p1);
  const expanded = await dom(p1);
  check("desktop: expanding the card reveals the dismiss control in the header",
    expanded.expanded === true && expanded.dismiss === true && expanded.dismissCount === 1 && expanded.inBarHead === true && expanded.nestedInExpand === false,
    JSON.stringify({ expanded: expanded.expanded, dismiss: expanded.dismiss, inBarHead: expanded.inBarHead, nested: expanded.nestedInExpand }));
  check("desktop: dismiss control is labeled, has aria-haspopup=dialog, visible and no overflow",
    expanded.dismissLabel === "清除计划卡片" && /清除计划卡片/.test(expanded.dismissTitle || "") && expanded.dismissHaspopup === "dialog"
    && expanded.dismissW >= 24 && expanded.dismissH >= 24 && expanded.overflowX <= 1 && expanded.barOverflow <= 1,
    JSON.stringify({ label: expanded.dismissLabel, haspopup: expanded.dismissHaspopup, w: expanded.dismissW, h: expanded.dismissH, overflowX: expanded.overflowX, barOverflow: expanded.barOverflow }));
  await p1.shot("02-desktop-expanded.png");

  const dlg1 = await openConfirm(p1);
  check("desktop: clicking × opens the confirmation dialog instead of clearing",
    Boolean(dlg1) && dlg1.dialog === true && dlg1.dismiss === true && (await planOf(S.id)) !== null,
    JSON.stringify({ dialog: dlg1?.dialog, planStill: (await planOf(S.id)) !== null }));
  check("dialog: role=dialog + aria-modal=true + labelled/described by title & explanation",
    dlg1?.dialogRole === "dialog" && dlg1.ariaModal === "true"
    && dlg1.dialogLabelledby === "plan-dismiss-title" && dlg1.dialogDescribedby === "plan-dismiss-desc"
    && dlg1.dialogTitle === "清理这个计划？" && dlg1.dialogDesc.includes("只是把卡片从会话里收起来，对话历史保留"),
    JSON.stringify({ role: dlg1?.dialogRole, modal: dlg1?.ariaModal, title: dlg1?.dialogTitle, desc: dlg1?.dialogDesc }));
  check("dialog: has 取消 and 清理 (danger) buttons; safe 取消 is focused first",
    dlg1?.cancel === true && dlg1.confirm === true && dlg1.cancelText === "取消" && dlg1.confirmText === "清理"
    && dlg1.confirmClass.includes("danger") && dlg1.activeCancel === true && dlg1.activeConfirm === false,
    JSON.stringify({ cancel: dlg1?.cancelText, confirm: dlg1?.confirmText, activeCancel: dlg1?.activeCancel, activeConfirm: dlg1?.activeConfirm }));
  check("dialog desktop: buttons ≥40px tall, inside viewport, no horizontal overflow",
    dlg1?.cancelH >= 40 && dlg1.confirmH >= 40 && dlg1.cancelW > 80 && dlg1.confirmW > 80
    && dlg1.dialogTop >= 0 && dlg1.dialogBottom <= dlg1.vh && dlg1.dialogL >= 0 && dlg1.dialogR <= dlg1.vw && dlg1.overflowX <= 1,
    JSON.stringify({ cancelH: dlg1?.cancelH, confirmH: dlg1?.confirmH, top: dlg1?.dialogTop, bottom: dlg1?.dialogBottom, vh: dlg1?.vh, overflowX: dlg1?.overflowX }));
  await p1.shot("03-desktop-confirm-dialog.png");

  // Focus trap: cancel -> Tab -> confirm -> Tab wraps to cancel; Shift+Tab wraps back.
  await p1.key("Tab");
  const afterTab1 = await dom(p1);
  await p1.key("Tab");
  const afterTab2 = await dom(p1);
  await p1.key("Tab", { shift: true });
  const afterShift = await dom(p1);
  check("focus trap: Tab moves cancel→confirm→cancel, Shift+Tab wraps confirm",
    afterTab1.activeConfirm === true && afterTab2.activeCancel === true && afterShift.activeConfirm === true,
    JSON.stringify({ tab1Confirm: afterTab1.activeConfirm, tab2Cancel: afterTab2.activeCancel, shiftConfirm: afterShift.activeConfirm }));

  // Clicking inside the dialog body must not close it.
  await p1.ev(`document.querySelector('#plan-dismiss-title')?.click()`);
  await sleep(150);
  const inside = await dom(p1);
  check("dialog: clicking inside does not dismiss it or clear the plan",
    inside.dialog === true && (await planOf(S.id)) !== null,
    JSON.stringify({ dialog: inside.dialog, plan: (await planOf(S.id)) !== null }));

  // Cancel: closes, keeps plan, restores focus to ×.
  await p1.ev(`document.querySelector('[data-plan-dismiss-cancel]')?.click()`);
  const afterCancel = await waitFor(async () => { const x = await dom(p1); return x.dialog ? null : x; }, 4000);
  check("desktop: 取消 closes the dialog, keeps the card, does NOT call clear",
    Boolean(afterCancel) && afterCancel.bar === true && afterCancel.dialog === false && afterCancel.activeDismiss === true && (await planOf(S.id)) !== null,
    JSON.stringify({ bar: afterCancel?.bar, dialog: afterCancel?.dialog, focusDismiss: afterCancel?.activeDismiss, plan: (await planOf(S.id)) !== null }));
  await p1.shot("04-desktop-after-cancel.png");

  // Backdrop click: closes, keeps plan.
  const dlg2 = await openConfirm(p1);
  check("desktop: × reopens the confirmation after cancel", Boolean(dlg2) && dlg2.dialog === true);
  await p1.ev(`(() => { const bg = document.querySelector('[data-plan-dismiss-backdrop]'); if (bg) bg.dispatchEvent(new MouseEvent('click', { bubbles: true })); })()`);
  const afterBackdrop = await waitFor(async () => { const x = await dom(p1); return x.dialog ? null : x; }, 4000);
  check("desktop: clicking the backdrop closes the dialog without clearing",
    Boolean(afterBackdrop) && afterBackdrop.bar === true && afterBackdrop.dialog === false && (await planOf(S.id)) !== null,
    JSON.stringify({ bar: afterBackdrop?.bar, dialog: afterBackdrop?.dialog, plan: (await planOf(S.id)) !== null }));

  // Escape: closes, keeps plan.
  const dlg3 = await openConfirm(p1);
  check("desktop: × reopens the confirmation after backdrop", Boolean(dlg3) && dlg3.dialog === true);
  await p1.key("Escape");
  const afterEsc = await waitFor(async () => { const x = await dom(p1); return x.dialog ? null : x; }, 4000);
  check("desktop: Escape closes the dialog without clearing",
    Boolean(afterEsc) && afterEsc.bar === true && afterEsc.dialog === false && (await planOf(S.id)) !== null,
    JSON.stringify({ bar: afterEsc?.bar, dialog: afterEsc?.dialog, plan: (await planOf(S.id)) !== null }));

  // Confirm: only this clears; history rows stay.
  const dlg4 = await openConfirm(p1);
  check("desktop: × reopens the confirmation for the real clear", Boolean(dlg4) && dlg4.dialog === true && (await planOf(S.id)) !== null);
  await p1.ev(`document.querySelector('[data-plan-dismiss-confirm]')?.click()`);
  const afterConfirm = await waitFor(async () => { const x = await dom(p1); return x.bar || x.dialog ? null : x; }, 6000);
  await waitFor(async () => (await planOf(S.id)) === null, 5000);
  const msgsAfter = await msgsOf(S.id);
  check("desktop: 清理 clears the plan and removes bar + dialog",
    Boolean(afterConfirm) && afterConfirm.bar === false && afterConfirm.dialog === false && (await planOf(S.id)) === null,
    JSON.stringify({ bar: afterConfirm?.bar, dialog: afterConfirm?.dialog, plan: (await planOf(S.id)) !== null }));
  check("history: transcript rows are untouched after confirm (content identical)",
    msgsAfter.length === msgsBefore.length && JSON.stringify(msgsAfter) === JSON.stringify(msgsBefore),
    JSON.stringify({ before: msgsBefore.length, after: msgsAfter.length }));
  await p1.shot("05-desktop-after-confirm.png");

  await p1.goto(`${BASE}/?session=${S.id}`);
  await sleep(700);
  const reload = await dom(p1);
  check("desktop: reload after confirm does not resurrect the bar (history still on screen)",
    reload.bar === false && reload.streamText.includes("confirm dialog history"),
    JSON.stringify({ bar: reload.bar, msgCount: reload.msgCount }));

  // ===== Mobile 390×844 =====
  await mcp.call("tools/call", { name: "update_plan", arguments: {
    title: "手机上的确认弹窗计划",
    items: [{ content: "手机步骤一", status: "in_progress" }, { content: "手机步骤二", status: "pending" }],
  } });
  await p1.goto(`${BASE}/?session=${S.id}`);
  await p1.setViewport(390, 844, true);
  await sleep(600);
  const mCollapsed = await waitFor(async () => { const x = await dom(p1); return x.bar ? x : null; }, 8000);
  check("mobile: collapsed row has NO dismiss control",
    mCollapsed?.bar === true && mCollapsed.expanded === false && mCollapsed.dismiss === false && mCollapsed.dismissCount === 0,
    JSON.stringify({ expanded: mCollapsed?.expanded, dismiss: mCollapsed?.dismiss }));
  await p1.shot("06-mobile-collapsed.png");

  await expand(p1);
  const mExpanded = await dom(p1);
  const mDismissRight = mExpanded.dismissL + mExpanded.dismissW;
  check("mobile: expanded card shows the dismiss control inside the viewport with no overflow",
    mExpanded.expanded === true && mExpanded.dismiss === true && mExpanded.dismissW >= 28 && mExpanded.dismissH >= 28
    && mExpanded.dismissL >= 0 && mDismissRight <= mExpanded.vw && mExpanded.overflowX <= 1 && mExpanded.barOverflow <= 1,
    JSON.stringify({ w: mExpanded.dismissW, h: mExpanded.dismissH, l: mExpanded.dismissL, right: mDismissRight, vw: mExpanded.vw, overflowX: mExpanded.overflowX, barOverflow: mExpanded.barOverflow }));
  await p1.shot("07-mobile-expanded.png");

  const mDlg = await openConfirm(p1);
  check("mobile: × opens the confirmation dialog with the same safe defaults",
    Boolean(mDlg) && mDlg.dialog === true && mDlg.dialogRole === "dialog" && mDlg.ariaModal === "true"
    && mDlg.dialogTitle === "清理这个计划？" && mDlg.cancelText === "取消" && mDlg.confirmText === "清理"
    && mDlg.activeCancel === true && (await planOf(S.id)) !== null,
    JSON.stringify({ dialog: mDlg?.dialog, title: mDlg?.dialogTitle, focusCancel: mDlg?.activeCancel, plan: (await planOf(S.id)) !== null }));
  check("dialog mobile 390×844: fits viewport, 44px touch targets, no horizontal overflow",
    mDlg?.cancelH >= 44 && mDlg.confirmH >= 44 && mDlg.cancelW >= 100 && mDlg.confirmW >= 100
    && mDlg.dialogTop >= 0 && mDlg.dialogBottom <= mDlg.vh && mDlg.dialogL >= 0 && mDlg.dialogR <= mDlg.vw
    && mDlg.overflowX <= 1 && mDlg.dialogL >= 0,
    JSON.stringify({ cancelH: mDlg?.cancelH, confirmH: mDlg?.confirmH, cancelW: mDlg?.cancelW, confirmW: mDlg?.confirmW, top: mDlg?.dialogTop, bottom: mDlg?.dialogBottom, left: mDlg?.dialogL, right: mDlg?.dialogR, vw: mDlg?.vw, vh: mDlg?.vh, overflowX: mDlg?.overflowX }));
  await p1.shot("08-mobile-confirm-dialog.png");

  await p1.ev(`document.querySelector('[data-plan-dismiss-cancel]')?.click()`);
  const mAfterCancel = await waitFor(async () => { const x = await dom(p1); return x.dialog ? null : x; }, 4000);
  check("mobile: 取消 closes the dialog, keeps the card and restores focus to ×",
    Boolean(mAfterCancel) && mAfterCancel.bar === true && mAfterCancel.dialog === false && mAfterCancel.activeDismiss === true && (await planOf(S.id)) !== null,
    JSON.stringify({ bar: mAfterCancel?.bar, dialog: mAfterCancel?.dialog, focusDismiss: mAfterCancel?.activeDismiss, plan: (await planOf(S.id)) !== null }));
  await p1.shot("09-mobile-after-cancel.png");

  const mDlg2 = await openConfirm(p1);
  check("mobile: × reopens the confirmation after cancel", Boolean(mDlg2) && mDlg2.dialog === true);
  await p1.ev(`document.querySelector('[data-plan-dismiss-confirm]')?.click()`);
  const mAfterConfirm = await waitFor(async () => { const x = await dom(p1); return x.bar || x.dialog ? null : x; }, 6000);
  await waitFor(async () => (await planOf(S.id)) === null, 5000);
  check("mobile: 清理 clears the plan and removes bar + dialog",
    Boolean(mAfterConfirm) && mAfterConfirm.bar === false && mAfterConfirm.dialog === false && (await planOf(S.id)) === null,
    JSON.stringify({ bar: mAfterConfirm?.bar, dialog: mAfterConfirm?.dialog, plan: (await planOf(S.id)) !== null }));
  await p1.shot("10-mobile-after-confirm.png");

  const ex = [...p1.exceptions];
  check("no uncaught page exceptions", ex.length === 0, ex.join(" | "));
} catch (err) {
  fail++;
  console.log(`FAIL  harness error: ${err?.stack || err}`);
  if (serverLog) console.log("server log tail:", serverLog.slice(-1400));
} finally {
  try { mcp?.child?.stdin?.end(); } catch { /* ignore */ }
  try { edge?.kill(); } catch { /* ignore */ }
  try { server?.kill(); } catch { /* ignore */ }
  await sleep(300);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(`\nplan-dismiss-confirm: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

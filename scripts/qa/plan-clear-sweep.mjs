// v0.62.5 explicit plan retire (issue #162) — server + real-browser evidence.
// Spawns a temp Studio (mock ACP backend, auth uiqa/uiqa-pass), a real `plan-server.mjs` MCP
// child, and a headless Edge over CDP. Proves:
//   · update_plan empty list is STILL refused, plan unchanged;
//   · studio_plan clear_plan retires the live object, UI pinned bar disappears, does not come
//     back after reload, and a later update_plan renders a fresh card;
//   · operator dismiss control on the live card removes the bar; transcript/messages stay
//     intact (row counts/content unchanged) and reload does not resurrect the card;
//   · native ACP-frame backend keeps ownership: both MCP clear_plan and operator DELETE are
//     refused (409 plan_frames_owned) and the card stays (UI surfaces the refusal);
//   · operator CLI `session plan <id> --clear` works with auth.token.
// Run: node scripts/qa/plan-clear-sweep.mjs
import { spawn, spawnSync } from "node:child_process";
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-clear-"));
const data = path.join(root, "data");
const home = path.join(root, "home");
const shots = process.env.PLAN_CLEAR_SHOT_DIR || path.resolve(REPO, "../../tasks/20261220-plan-clear/screens");
const TOKEN_FILE = path.join(data, "plan-clear-token.json");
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
  for (const k of ["HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_AUTH", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_DATA"]) {
    if (k !== "HERMES_STUDIO_DATA") delete env[k];
  }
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

/** One MCP conversation over stdio with the real plan-server.mjs child. */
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
  let stderr = "";
  child.stderr.on("data", (b) => { stderr += String(b); });
  const call = (method, params = {}, to = 8000) => new Promise((res, rej) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); rej(new Error(`TIMEOUT ${method}: ${stderr.slice(-300)}`)); }, to);
    pending.set(id, (m) => { clearTimeout(timer); res(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  return { child, call, notify };
}
const textOf = (msg) => msg?.result?.content?.[0]?.text ?? msg?.error?.message ?? "";
const startMcp = async (env) => {
  const m = mcpChild(env);
  const init = await m.call("initialize", { protocolVersion: "1", capabilities: {}, clientInfo: { name: "plan-clear-sweep", version: "1" } });
  m.notify("notifications/initialized");
  if (init?.result?.serverInfo?.name !== "studio-plan") throw new Error(`MCP initialize failed: ${JSON.stringify(init)}`);
  const listed = await m.call("tools/list");
  return { ...m, tools: (listed?.result?.tools ?? []).map((t) => t.name), toolsRaw: listed?.result?.tools ?? [] };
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

// ---- CDP page wrapper (same shape as watch-pulse) ----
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
    console.log(`SHOT ${file}`);
    return file;
  };
  const close = async () => { try { await fetch(`${CDP}/json/close/${tab.id}`); } catch { /* ignore */ } try { ws.close(); } catch { /* ignore */ } };
  return { send, ev, goto, shot, close, exceptions, setViewport };
};
const loginPage = async (page) => {
  await page.goto(BASE);
  return page.ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'uiqa',password:'uiqa-pass'})}).then(r=>r.status)`);
};
const planDom = (page) => page.ev(`(() => {
  const bar = document.querySelector('.plan-bar');
  const head = document.querySelector('.plan-bar .plan-head');
  const expanded = head?.getAttribute('aria-expanded') === 'true';
  const btn = document.querySelector('.plan-bar [data-plan-dismiss]');
  const headRow = document.querySelector('.plan-bar .plan-bar-head');
  const r = btn?.getBoundingClientRect();
  const dlg = document.querySelector('[data-plan-dismiss-dialog]');
  const cancel = dlg?.querySelector('[data-plan-dismiss-cancel]');
  const confirm = dlg?.querySelector('[data-plan-dismiss-confirm]');
  const dr = dlg?.getBoundingClientRect();
  const cr = cancel?.getBoundingClientRect();
  const ar = confirm?.getBoundingClientRect();
  const active = document.activeElement;
  return {
    bar: !!bar, expanded, dots: bar?.querySelectorAll('.plan-dots .dot').length ?? 0,
    count: bar?.querySelector('.plan-count')?.textContent ?? '',
    state: bar?.querySelector('.plan-state')?.textContent ?? '',
    dismiss: !!btn, dismissLabel: btn?.getAttribute('aria-label') ?? '',
    dismissTitle: btn?.getAttribute('title') ?? '',
    dismissW: r?.width ?? 0, dismissH: r?.height ?? 0, dismissL: r?.left ?? -1, dismissR: r?.right ?? -1,
    inBarHead: !!headRow?.contains(btn), nestedInExpand: btn?.closest('.plan-head') !== null && btn?.closest('.plan-head') !== undefined,
    dismissCount: bar?.querySelectorAll('[data-plan-dismiss]').length ?? 0,
    dialog: !!dlg, dialogRole: dlg?.getAttribute('role') ?? '', ariaModal: dlg?.getAttribute('aria-modal') ?? '',
    dialogTitle: dlg?.querySelector('#plan-dismiss-title')?.textContent ?? '',
    dialogDesc: dlg?.querySelector('#plan-dismiss-desc')?.textContent ?? '',
    dialogLabelledby: dlg?.getAttribute('aria-labelledby') ?? '', dialogDescribedby: dlg?.getAttribute('aria-describedby') ?? '',
    cancel: !!cancel, confirm: !!confirm,
    cancelText: cancel?.textContent?.trim() ?? '', confirmText: confirm?.textContent?.trim() ?? '',
    cancelW: cr?.width ?? 0, cancelH: cr?.height ?? 0, confirmW: ar?.width ?? 0, confirmH: ar?.height ?? 0,
    dialogTop: dr?.top ?? -1, dialogBottom: dr?.bottom ?? -1, dialogL: dr?.left ?? -1, dialogR: dr?.right ?? -1,
    activeCancel: active === cancel, activeConfirm: active === confirm, activeDismiss: active === btn,
    err: dlg?.querySelector('.plan-dismiss-err')?.textContent ?? document.querySelector('.plan-bar > .plan-dismiss-err')?.textContent ?? '',
    cards: document.querySelectorAll('.plan-card').length,
    msgCount: document.querySelectorAll('.stream-inner .msg').length,
    streamText: document.querySelector('.stream-inner')?.textContent ?? '',
    overflowX: document.documentElement.scrollWidth - innerWidth,
    barOverflow: bar ? bar.scrollWidth - bar.clientWidth : 0,
    vw: innerWidth, vh: innerHeight,
  };
})()`);
const expandPlan = async (page) => {
  await page.ev(`(() => { const h = document.querySelector('.plan-bar .plan-head'); if (h && h.getAttribute('aria-expanded') !== 'true') h.click(); })()`);
  await waitFor(async () => { const x = await planDom(page); return x.expanded ? x : null; }, 4000);
  await sleep(500); // let fitPlanSteps settle
  return planDom(page);
};
const openConfirm = async (page) => {
  await expandPlan(page);
  await page.ev(`document.querySelector('.plan-bar [data-plan-dismiss]')?.click()`);
  return waitFor(async () => { const x = await planDom(page); return x.dialog ? x : null; }, 4000);
};

const tabs = [];
let mcpA, mcpB, mcpC;
try {
  await startServer();
  await startEdge();

  // ---- configure the mock row: QA token file + MCP-driven plan default ----
  const row0 = (await api("/api/backends/mock")).body;
  check("setup: mock backend row exists", Boolean(row0?.id), JSON.stringify(row0).slice(0, 120));
  const patched = await api("/api/backends/mock", {
    method: "PATCH",
    body: JSON.stringify({ ...row0, nativePlanSource: "none", env: { ...(row0?.env ?? {}), MOCK_PLAN_TOKEN_FILE: TOKEN_FILE } }),
  });
  check("setup: mock row configured for token file + MCP plan channel", patched.status === 200, `status=${patched.status}`);

  const p1 = await openTab(); tabs.push(p1);
  const login = await loginPage(p1);
  check("browser: operator login works", login === 200, `status=${login}`);

  // ================= Session A: agent MCP write → empty refused → clear_plan → fresh plan =========
  const A = await mkSession("Plan clear agent MCP");
  mcpA = await startMcp({ HERMES_STUDIO_PLAN_ENDPOINT: A.env.HERMES_STUDIO_PLAN_ENDPOINT, HERMES_STUDIO_PLAN_TOKEN: A.env.HERMES_STUDIO_PLAN_TOKEN, HERMES_STUDIO_PLAN_SESSION: A.id });
  check("MCP: tools/list exposes update_plan + clear_plan + read_plan",
    JSON.stringify(mcpA.tools) === JSON.stringify(["update_plan", "clear_plan", "read_plan"]), JSON.stringify(mcpA.tools));
  const clearToolA = mcpA.toolsRaw.find((t) => t.name === "clear_plan");
  check("MCP: clear_plan description says explicit clear, keeps transcript history, forbids empty items",
    /explicit clear/.test(clearToolA?.description ?? "") && /transcript history/.test(clearToolA?.description ?? "") && /Do NOT use an empty `items` list/.test(clearToolA?.description ?? ""),
    String(clearToolA?.description ?? "").slice(0, 160));

  const writeA = await mcpA.call("tools/call", { name: "update_plan", arguments: {
    title: "清理旧计划 A",
    explanation: "第一版备注",
    items: [
      { content: "盘点旧步骤", status: "completed" },
      { content: "确认无遗留", status: "in_progress" },
      { content: "收尾", status: "pending" },
    ],
  } });
  check("MCP: update_plan writes the plan (1/3 done)", /Plan saved \(1\/3 done/.test(textOf(writeA)), textOf(writeA).slice(0, 120));
  const planA1 = await planOf(A.id);
  check("API: plan object holds the MCP write (3 items, source mcp, title)",
    planA1?.source === "mcp" && planA1?.items?.length === 3 && planA1?.title === "清理旧计划 A" && planA1?.explanation === "第一版备注",
    JSON.stringify({ source: planA1?.source, n: planA1?.items?.length, title: planA1?.title }));
  const revA1 = planA1?.revision;

  const emptyA = await mcpA.call("tools/call", { name: "update_plan", arguments: { items: [] } });
  const planA2 = await planOf(A.id);
  check("MCP: empty items list is STILL refused by name", /empty list is not a plan/.test(textOf(emptyA)), textOf(emptyA).slice(0, 150));
  check("API: refused empty list leaves the plan unchanged (same revision + 3 items)",
    planA2?.revision === revA1 && planA2?.items?.length === 3, JSON.stringify({ revBefore: revA1, revAfter: planA2?.revision, n: planA2?.items?.length }));

  const rogue = await startMcp({ HERMES_STUDIO_PLAN_ENDPOINT: A.env.HERMES_STUDIO_PLAN_ENDPOINT, HERMES_STUDIO_PLAN_TOKEN: "wrong-token", HERMES_STUDIO_PLAN_SESSION: A.id });
  const rogueClear = await rogue.call("tools/call", { name: "clear_plan", arguments: {} });
  check("MCP: clear_plan with a bad token is refused and leaves the plan alone",
    /bad plan token/.test(textOf(rogueClear)) && rogueClear?.result?.isError === true && (await planOf(A.id))?.items?.length === 3,
    textOf(rogueClear).slice(0, 120));
  rogue.child.stdin.end();

  // Browser: active plan card — collapsed has NO dismiss (0.62.6); expanded shows it.
  await p1.goto(`${BASE}/?session=${A.id}`);
  const collapsedA = await waitFor(async () => { const x = await planDom(p1); return x.bar ? x : null; }, 8000);
  check("UI: collapsed plan row renders with 3 dots and NO dismiss control",
    collapsedA?.bar === true && collapsedA.dots === 3 && collapsedA.count === "1/3"
    && collapsedA.expanded === false && collapsedA.dismiss === false && collapsedA.dismissCount === 0,
    JSON.stringify({ bar: collapsedA?.bar, dots: collapsedA?.dots, count: collapsedA?.count, expanded: collapsedA?.expanded, dismiss: collapsedA?.dismiss }));
  const beforeA = await expandPlan(p1);
  check("UI: expanded plan card shows the dismiss control",
    beforeA.expanded === true && beforeA.dismiss === true && beforeA.dismissCount === 1 && beforeA.inBarHead === true,
    JSON.stringify({ expanded: beforeA.expanded, dismiss: beforeA.dismiss, inBarHead: beforeA.inBarHead }));
  check("UI: dismiss is a real sibling button (not nested in expand), labeled, 24px visible, no overflow",
    beforeA?.nestedInExpand === false && beforeA.dismissLabel === "清除计划卡片" && /清除计划卡片/.test(beforeA.dismissTitle || "")
    && beforeA.dismissW >= 24 && beforeA.dismissH >= 24 && beforeA.overflowX <= 1 && beforeA.barOverflow <= 1,
    JSON.stringify({ nested: beforeA?.nestedInExpand, label: beforeA?.dismissLabel, w: beforeA?.dismissW, h: beforeA?.dismissH, overflowX: beforeA?.overflowX, barOverflow: beforeA?.barOverflow }));
  await p1.shot("01-desktop-plan-bar-before-clear.png");

  // Agent explicit clear -> live object gone, UI bar gone, reload stays gone.
  const clearA = await mcpA.call("tools/call", { name: "clear_plan", arguments: {} });
  check("MCP: clear_plan retires the card (accepted, cleared, plan null)",
    /Plan card cleared/.test(textOf(clearA)) && textOf(clearA).includes("transcript keeps the history"), textOf(clearA).slice(0, 160));
  await waitFor(async () => (await planOf(A.id)) === null, 5000);
  check("API: GET plan returns null after clear_plan", (await planOf(A.id)) === null);
  const goneA = await waitFor(async () => { const x = await planDom(p1); return x.bar ? null : x; }, 5000);
  check("UI: plan bar disappears live after clear_plan (no reload)", Boolean(goneA) && goneA.dismiss === false, JSON.stringify({ bar: goneA?.bar, dismiss: goneA?.dismiss }));
  await p1.shot("02-desktop-plan-bar-after-agent-clear.png");

  await p1.goto(`${BASE}/?session=${A.id}`);
  await sleep(600);
  const reloadA = await planDom(p1);
  check("UI: after reload the cleared plan does NOT come back (virtual transcript replay suppressed)",
    reloadA.bar === false, JSON.stringify({ bar: reloadA.bar, cards: reloadA.cards }));

  // A new plan on the same session renders normally (fresh revision starts at 1).
  const writeA2 = await mcpA.call("tools/call", { name: "update_plan", arguments: {
    title: "新的计划 B",
    items: [{ content: "新第一步", status: "pending" }, { content: "新第二步", status: "pending" }],
  } });
  check("MCP: a new update_plan after clear succeeds", /Plan saved \(0\/2 done/.test(textOf(writeA2)), textOf(writeA2).slice(0, 120));
  const planA3 = await planOf(A.id);
  check("API: fresh plan after clear has source mcp, 2 items, title, revision reset to 1",
    planA3?.source === "mcp" && planA3?.items?.length === 2 && planA3?.title === "新的计划 B" && planA3?.revision === 1,
    JSON.stringify({ source: planA3?.source, n: planA3?.items?.length, title: planA3?.title, rev: planA3?.revision }));
  const newA = await waitFor(async () => { const x = await planDom(p1); return x.bar && x.dots === 2 ? x : null; }, 6000);
  check("UI: new plan renders as a fresh collapsed bar with 2 dots and no dismiss",
    Boolean(newA) && newA.count === "0/2" && newA.expanded === false && newA.dismiss === false,
    JSON.stringify({ dots: newA?.dots, count: newA?.count, expanded: newA?.expanded, dismiss: newA?.dismiss }));
  await p1.shot("03-desktop-plan-bar-new-plan.png");

  // CLI operator `session plan <id> --clear` retires the new plan, read path still works first.
  // CLI operator mode: strip inherited session/cockpit identities (this test runs inside a
  // Cockpit-owned agent shell) so the CLI resolves OPERATOR from the temp data dir's auth.token.
  const cliEnv = { ...process.env, HERMES_STUDIO_DATA: data, HERMES_STUDIO_ENDPOINT: BASE, HERMES_STUDIO_PORT: String(PORT) };
  for (const k of ["HERMES_STUDIO_COCKPIT_TOKEN", "STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION", "STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_ENDPOINT", "STUDIO_COCKPIT_ENDPOINT", "HERMES_SESSION_ID", "HERMES_SESSION_CHAT_ID"]) delete cliEnv[k];
  const runCli = (args) => spawnSync(process.execPath, ["bin/cli.mjs", ...args], { cwd: REPO, encoding: "utf8", env: cliEnv });
  const readCli = runCli(["session", "plan", A.id]);
  let readJson = null; try { readJson = JSON.parse(readCli.stdout || ""); } catch { /* red baseline */ }
  check("CLI: session plan <id> still reads the plan",
    readCli.status === 0 && readJson?.data?.plan?.title === "新的计划 B",
    `status=${readCli.status} ${(readCli.stderr || readCli.stdout || "").trim().slice(0, 140)}`);
  const clearCli = runCli(["session", "plan", A.id, "--clear"]);
  let clearJson = null; try { clearJson = JSON.parse(clearCli.stdout || ""); } catch { /* red baseline */ }
  await waitFor(async () => (await planOf(A.id)) === null, 4000);
  check("CLI: session plan <id> --clear retires the live card",
    clearCli.status === 0 && clearJson?.success === true && clearJson?.data?.cleared === true && (await planOf(A.id)) === null,
    `status=${clearCli.status} ${JSON.stringify(clearJson?.data)} ${(clearCli.stderr || "").trim().slice(0, 100)}`);

  // ================= Session B: operator UI dismiss, transcript history preserved =================
  const B = await mkSession("Plan clear operator UI");
  mcpB = await startMcp({ HERMES_STUDIO_PLAN_ENDPOINT: B.env.HERMES_STUDIO_PLAN_ENDPOINT, HERMES_STUDIO_PLAN_TOKEN: B.env.HERMES_STUDIO_PLAN_TOKEN, HERMES_STUDIO_PLAN_SESSION: B.id });
  await mcpB.call("tools/call", { name: "update_plan", arguments: {
    title: "旧任务已结束 B",
    items: [
      { content: "步骤一", status: "completed" },
      { content: "步骤二（没走完）", status: "pending" },
      { content: "步骤三", status: "pending" },
    ],
  } });
  await say(B.id, "work is finished now");
  const planB = await planOf(B.id);
  const msgsBefore = await msgsOf(B.id);
  const planRowsBefore = msgsBefore.filter((m) => m.kind === "plan");
  check("setup B: finished plan object exists (turn lifecycle stamped terminal) + transcript keeps a plan row",
    Boolean(planB) && planB.items.length === 3 && planB.terminal === "ended" && planRowsBefore.length >= 1,
    JSON.stringify({ terminal: planB?.terminal, planRows: planRowsBefore.length, msgs: msgsBefore.length }));

  await p1.goto(`${BASE}/?session=${B.id}`);
  const collapsedB = await waitFor(async () => { const x = await planDom(p1); return x.bar ? x : null; }, 8000);
  check("UI B: finished plan bar renders collapsed (3 dots, terminal state) with NO dismiss control",
    collapsedB?.bar === true && collapsedB.dots === 3 && collapsedB.state === "回合结束"
    && collapsedB.expanded === false && collapsedB.dismiss === false && collapsedB.dismissCount === 0,
    JSON.stringify({ bar: collapsedB?.bar, dots: collapsedB?.dots, state: collapsedB?.state, expanded: collapsedB?.expanded, dismiss: collapsedB?.dismiss }));
  check("UI B: transcript history is on screen before dismiss (user + agent reply messages)",
    collapsedB.msgCount >= 2 && collapsedB.streamText.includes("work is finished now"),
    JSON.stringify({ msgCount: collapsedB.msgCount, hasPrompt: collapsedB.streamText.includes("work is finished now") }));
  const beforeB = await expandPlan(p1);
  check("UI B: expanded finished plan shows the dismiss control",
    beforeB.expanded === true && beforeB.dismiss === true && beforeB.dismissCount === 1,
    JSON.stringify({ expanded: beforeB.expanded, dismiss: beforeB.dismiss }));
  await p1.shot("04-desktop-ui-before-dismiss.png");

  // Mobile 390×844: expanded control must be visible and inside the viewport.
  await p1.setViewport(390, 844, true);
  await sleep(400);
  const mobileB = await planDom(p1);
  check("UI mobile 390×844: expanded dismiss control visible in viewport, no horizontal overflow",
    mobileB.bar === true && mobileB.expanded === true && mobileB.dismiss === true && mobileB.dismissW >= 24 && mobileB.dismissH >= 24
    && mobileB.dismissL >= 0 && mobileB.dismissR <= mobileB.vw && mobileB.overflowX <= 1 && mobileB.barOverflow <= 1,
    JSON.stringify({ w: mobileB.dismissW, h: mobileB.dismissH, l: mobileB.dismissL, r: mobileB.dismissR, vw: mobileB.vw, overflowX: mobileB.overflowX, barOverflow: mobileB.barOverflow }));
  await p1.shot("05-mobile-ui-before-dismiss.png");
  await p1.setViewport(1440, 980, false);
  await sleep(300);

  // Click ×: it opens the confirmation dialog, it does NOT clear yet. Only 清理 clears.
  await p1.ev(`document.querySelector('.plan-bar [data-plan-dismiss]')?.click()`);
  const dialogB = await waitFor(async () => { const x = await planDom(p1); return x.dialog ? x : null; }, 4000);
  check("UI B: clicking × opens the confirmation dialog without clearing",
    Boolean(dialogB) && dialogB.dialog === true && dialogB.dialogRole === "dialog"
    && (await planOf(B.id)) !== null && dialogB.bar === true,
    JSON.stringify({ dialog: dialogB?.dialog, role: dialogB?.dialogRole, planExists: (await planOf(B.id)) !== null }));
  await p1.ev(`document.querySelector('[data-plan-dismiss-confirm]')?.click()`);
  const goneB = await waitFor(async () => { const x = await planDom(p1); return x.bar ? null : x; }, 6000);
  check("UI B: clicking 清理 removes the live plan bar", Boolean(goneB) && goneB.dismiss === false, JSON.stringify({ bar: goneB?.bar, dismiss: goneB?.dismiss }));
  await waitFor(async () => (await planOf(B.id)) === null, 5000);
  check("API B: operator DELETE /api/sessions/:id/plan cleared the server plan", (await planOf(B.id)) === null);
  const msgsAfter = await msgsOf(B.id);
  const planRowsAfter = msgsAfter.filter((m) => m.kind === "plan");
  check("history B: transcript rows are untouched (same count, same plan history rows, same content)",
    msgsAfter.length === msgsBefore.length && JSON.stringify(planRowsAfter) === JSON.stringify(planRowsBefore)
    && JSON.stringify(msgsAfter) === JSON.stringify(msgsBefore),
    JSON.stringify({ before: msgsBefore.length, after: msgsAfter.length, planRowsBefore: planRowsBefore.length, planRowsAfter: planRowsAfter.length }));
  check("UI B: transcript content stays on screen after dismiss (no history deleted)",
    goneB.msgCount === beforeB.msgCount && goneB.streamText.includes("work is finished now"),
    JSON.stringify({ before: beforeB.msgCount, after: goneB.msgCount, hasPrompt: goneB.streamText.includes("work is finished now") }));
  await p1.shot("06-desktop-ui-after-dismiss.png");

  await p1.goto(`${BASE}/?session=${B.id}`);
  await sleep(700);
  const reloadB = await planDom(p1);
  check("UI B: reload after dismiss does not resurrect the live plan bar",
    reloadB.bar === false && reloadB.streamText.includes("work is finished now"),
    JSON.stringify({ bar: reloadB.bar, cards: reloadB.cards, msgCount: reloadB.msgCount }));

  // New plan via MCP after operator dismiss renders normally.
  await mcpB.call("tools/call", { name: "update_plan", arguments: { title: "新任务 C", items: [{ content: "重新开始", status: "in_progress" }] } });
  const newB = await waitFor(async () => { const x = await planDom(p1); return x.bar && x.dots === 1 ? x : null; }, 6000);
  check("UI B: a new plan after operator dismiss renders normally (collapsed, no dismiss)",
    Boolean(newB) && newB.count === "0/1" && newB.expanded === false && newB.dismiss === false,
    JSON.stringify({ bar: newB?.bar, dots: newB?.dots, count: newB?.count, dismiss: newB?.dismiss }));

  // ================= Session C: native ACP-frame ownership keeps its card =================
  const C = await mkSession("Plan native owned");
  mcpC = await startMcp({ HERMES_STUDIO_PLAN_ENDPOINT: C.env.HERMES_STUDIO_PLAN_ENDPOINT, HERMES_STUDIO_PLAN_TOKEN: C.env.HERMES_STUDIO_PLAN_TOKEN, HERMES_STUDIO_PLAN_SESSION: C.id });
  await mcpC.call("tools/call", { name: "update_plan", arguments: { title: "临时工具计划", items: [{ content: "工具步骤", status: "pending" }] } });
  // Flip the row to native ACP frames: from now on the agent's frame owns the card.
  await api("/api/backends/mock", { method: "PATCH", body: JSON.stringify({ ...row0, nativePlanSource: "acp", env: { ...(row0?.env ?? {}), MOCK_PLAN_TOKEN_FILE: TOKEN_FILE } }) });
  await say(C.id, "[plan] native frames take the card");
  const planC = await planOf(C.id);
  check("setup C: native ACP-frame row writes an acp-source plan (3 steps)", planC?.source === "acp" && planC.items.length === 3, JSON.stringify({ source: planC?.source, n: planC?.items?.length }));

  const clearC = await mcpC.call("tools/call", { name: "clear_plan", arguments: {} });
  const afterMcpC = await planOf(C.id);
  check("ownership: MCP clear_plan is refused on a native ACP-frame row and the card stays",
    /renders the agent's own ACP frames/.test(textOf(clearC)) && /unchanged/.test(textOf(clearC)) && afterMcpC?.source === "acp" && afterMcpC.items.length === 3,
    textOf(clearC).slice(0, 160));

  const opC = await api(`/api/sessions/${C.id}/plan`, { method: "DELETE" });
  const afterOpC = await planOf(C.id);
  check("ownership: operator DELETE is refused with 409 code=plan_frames_owned and leaves the card",
    opC.status === 409 && opC.body?.code === "plan_frames_owned" && afterOpC?.source === "acp" && afterOpC.items.length === 3,
    JSON.stringify({ status: opC.status, code: opC.body?.code, items: afterOpC?.items?.length }));

  await p1.goto(`${BASE}/?session=${C.id}`);
  const collapsedC = await waitFor(async () => { const x = await planDom(p1); return x.bar ? x : null; }, 8000);
  check("UI C: native-owned bar starts collapsed with no dismiss", collapsedC?.bar === true && collapsedC.dismiss === false, JSON.stringify({ expanded: collapsedC?.expanded, dismiss: collapsedC?.dismiss }));
  const dialogC = await openConfirm(p1);
  const planCWhileDialog = await planOf(C.id);
  check("UI C: × opens the confirmation dialog on the native-owned card (plan still there)",
    Boolean(dialogC) && dialogC.dialog === true && planCWhileDialog?.source === "acp",
    JSON.stringify({ dialog: dialogC?.dialog, source: planCWhileDialog?.source }));
  await p1.ev(`document.querySelector('[data-plan-dismiss-confirm]')?.click()`);
  const errC = await waitFor(async () => { const x = await planDom(p1); return x.err ? x : null; }, 5000);
  const planCAfterClick = await planOf(C.id);
  check("UI ownership: confirming on a native-owned card shows the refusal and keeps the bar",
    Boolean(errC) && /清除失败/.test(errC.err) && /ACP frames/.test(errC.err) && errC.bar === true && errC.dialog === true && planCAfterClick?.source === "acp",
    JSON.stringify({ err: errC?.err, bar: errC?.bar, dialog: errC?.dialog, items: planCAfterClick?.items?.length }));
  await p1.shot("07-desktop-native-owned-refusal.png");

  // Restore the mock row to MCP-driven for subsequent runs (and prove restore worked).
  await api("/api/backends/mock", { method: "PATCH", body: JSON.stringify({ ...row0, env: { ...(row0?.env ?? {}), MOCK_PLAN_TOKEN_FILE: TOKEN_FILE } }) });

  // ================= Session D: cold session's stale card can still be dismissed by operator =========
  const D = await mkSession("Plan cold dismiss");
  const mcpD = await startMcp({ HERMES_STUDIO_PLAN_ENDPOINT: D.env.HERMES_STUDIO_PLAN_ENDPOINT, HERMES_STUDIO_PLAN_TOKEN: D.env.HERMES_STUDIO_PLAN_TOKEN, HERMES_STUDIO_PLAN_SESSION: D.id });
  await mcpD.call("tools/call", { name: "update_plan", arguments: { title: "冷会话旧计划", items: [{ content: "遗留在冷槽", status: "pending" }] } });
  await api(`/api/sessions/${D.id}/stop`, { method: "POST" });
  await waitFor(async () => ((await api("/api/sessions")).body?.live ?? []).every((s) => s.id !== D.id), 6000);
  const coldOp = await api(`/api/sessions/${D.id}/plan`, { method: "DELETE" });
  check("cold session: operator DELETE still clears the stale plan row (row backend lookup)",
    coldOp.status === 200 && coldOp.body?.cleared === true && (await planOf(D.id)) === null,
    JSON.stringify({ status: coldOp.status, body: coldOp.body }));
  mcpD.child.stdin.end();

  const ex = [...p1.exceptions];
  check("no uncaught page exceptions", ex.length === 0, ex.join(" | "));
} catch (err) {
  fail++;
  console.log(`FAIL  harness error: ${err?.stack || err}`);
  if (serverLog) console.log("server log tail:", serverLog.slice(-1400));
} finally {
  for (const m of [mcpA, mcpB, mcpC]) { try { m?.child?.stdin?.end(); } catch { /* ignore */ } }
  for (const t of tabs) await t.close().catch(() => {});
  try { edge?.kill(); } catch { /* ignore */ }
  try { server?.kill(); } catch { /* ignore */ }
  await sleep(300);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(`\nplan-clear-sweep: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

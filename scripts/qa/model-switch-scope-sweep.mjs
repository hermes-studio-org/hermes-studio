/**
 * #176 / #177 — model switch scope, pending switches and the picker's two marks, in a REAL browser.
 *
 * Self-contained: own port, own data dir, own HOME, a real server (tsx, in place) whose builtin
 * `hermes` row is pointed at the deterministic mock agent (so the profile default write has a
 * real config.yaml to land in). The mock row stays as it is — a global pick there is refused by
 * design, which is how the partial-failure toast is exercised.
 *
 * Drives headless Edge over CDP (same harness as model-switch-sweep.mjs):
 *   "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
 *      --headless=new --remote-debugging-port=9222 --user-data-dir=$HOME/.hermes/cache/scratch/edge-qa-profile about:blank &
 *   node scripts/qa/model-switch-scope-sweep.mjs
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer as createTcp } from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CDP = process.env.CDP || "http://127.0.0.1:9222";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, extra = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${extra ? `  — ${extra}` : ""}`);
};

const freePort = () => new Promise((res, rej) => {
  const s = createTcp();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const scratchRoot = path.join(process.env.HOME ?? "", ".hermes", "cache", "scratch");
const SHOTS = path.join(scratchRoot, "model-switch-scope");
mkdirSync(SHOTS, { recursive: true });
const DATA = mkdtempSync(path.join(scratchRoot, "studio-176-data-"));
const HOME = mkdtempSync(path.join(scratchRoot, "studio-176-home-"));
const WORK = mkdtempSync(path.join(scratchRoot, "studio-176-ws-"));

console.log(`== #176/#177 model switch scope sweep @ ${BASE} ==`);
let log = "";
const server = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true,
  cwd: ROOT,
  env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/COCKPIT|HERMES_SESSION|STUDIO_SESSION/.test(k))),
    NODE_ENV: "development", HOME, HERMES_HOME: HOME,
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA,
    MOCK_SLOW_MS: "20",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.on("data", (d) => { log += String(d); });
server.stderr.on("data", (d) => { log += String(d); });
const shutdown = () => { try { process.kill(-server.pid, "SIGKILL"); } catch { /* gone */ } };
process.on("exit", shutdown);

let booted = false;
for (let i = 0; i < 240; i++) {
  try { if ((await fetch(`${BASE}/healthz`)).ok) { booted = true; break; } } catch { /* booting */ }
  if (server.exitCode !== null) break;
  await sleep(250);
}
if (!booted) { console.error("server never came up:\n" + log.slice(-3000)); process.exit(1); }
const token = () => readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const api = async (p, init = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

// hermes row → mock agent, with a real HOME so the global default write lands in a config file.
const backends = (await api("/api/backends")).body ?? [];
const hermesRow = backends.find((b) => b.id === "hermes");
if (!hermesRow) { console.error("no hermes row"); process.exit(1); }
const put = await api("/api/backends/hermes", {
  method: "PUT",
  body: JSON.stringify({
    ...hermesRow, cmd: process.execPath, args: [path.join(ROOT, "packages/server/mock/agent.mjs")],
    home: HOME, env: [], profile: null, cwd: null,
  }),
});
check("hermes backend repointed at the mock agent with an isolated home", put.status === 200, String(put.status));

const CFG = path.join(HOME, "config.yaml");
writeFileSync(CFG, "model:\n  default: mock:deep\n");
const md0 = await api("/api/model-default?backend=hermes");
check("model default is readable session-less from the isolated config",
  md0.status === 200 && md0.body?.model === "mock:deep", JSON.stringify(md0.body));

const makeSession = async (backend) => {
  const r = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend, cwd: WORK, title: `176-${backend}` }) });
  const id = r.body?.id;
  for (let i = 0; i < 150; i++) {
    const list = (await api("/api/sessions")).body ?? {};
    const row = [...(list.live ?? []), ...(list.cold ?? [])].find((s) => s.id === id);
    if (row?.status === "ready" || row?.status === "error") return { id, row };
    await sleep(200);
  }
  return { id, row: null };
};
const H = await makeSession("hermes");
const SID = H.id;
check("hermes(mock-agent) session ready", H.row?.status === "ready", JSON.stringify(H.row?.status ?? H.row));
if (H.row?.status !== "ready") { console.error(log.slice(-3000)); process.exit(1); }

// Make the profile default explicit (this also refreshes the cached handshake, not the live slot).
const setDefault = async (modelId, backend = "hermes") => api("/api/model-default", {
  method: "POST", body: JSON.stringify({ modelId, backend }),
});
const d1 = await setDefault("mock:deep");
check("session-less default set works (mock:deep)", d1.status === 200 && d1.body?.ok === true, JSON.stringify(d1.body));
const modelOf = async (id) => (await api(`/api/cockpit/session-model?id=${id}`)).body ?? {};

// ---- browser over CDP ----------------------------------------------------------------------
const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
await sleep(2600);
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let cid = 0; const waiting = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params = {}, timeout = 20000) => new Promise((res, rej) => {
  const mid = ++cid; const t = setTimeout(() => { waiting.delete(mid); rej(new Error("TIMEOUT " + method)); }, timeout);
  waiting.set(mid, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr, timeout = 20000) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, timeout);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || "eval err");
  return r.result.value;
};
const waitFor = async (expr, ms = 8000) => {
  const until = Date.now() + ms;
  for (;;) {
    if (await ev(expr)) return true;
    if (Date.now() > until) return false;
    await sleep(120);
  }
};
const shot = async (name) => {
  const r = await send("Page.captureScreenshot", { format: "png" });
  const file = path.join(SHOTS, name);
  writeFileSync(file, Buffer.from(r.data, "base64"));
  console.log(`   [shot] ${file}`);
  return file;
};
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });

await ev(`location.href = ${JSON.stringify(BASE + "/?session=")} + ${JSON.stringify(String(SID))}`);
await sleep(2500);
// A fresh server without HERMES_STUDIO_PASSWORD runs on its built-in default login (admin/123456).
if (!(await ev(`Boolean(document.querySelector('button[data-testid="tb-model"]'))`))) {
  const lr = await ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},
    body: JSON.stringify({username:'admin',password:'123456'})}).then(async r => r.status)`);
  console.log(`   (login: ${lr})`);
  await send("Page.reload", { ignoreCache: false });
  await sleep(2600);
}
check("app loaded with the model chip", await waitFor(`Boolean(document.querySelector('button[data-testid="tb-model"]'))`),
  await ev(`document.body.innerText.slice(0,160)`));

const openPicker = async () => {
  await ev(`(() => { const b = document.querySelector('button[data-testid="tb-model"]'); if (b && !document.querySelector('.tb-list')) b.click(); })()`);
  return await waitFor(`Boolean(document.querySelector('.tb-list [data-model]'))`);
};
const closePicker = async () => {
  await ev(`(() => { const b = document.querySelector('button[data-testid="tb-model"]'); if (b && document.querySelector('.tb-list')) b.click(); })()`);
  await sleep(200);
};
const rowInfo = (id) => ev(`(() => {
  const r = document.querySelector('.tb-list [data-model="' + ${JSON.stringify(id)} + '"]');
  if (!r) return null;
  return {
    current: r.getAttribute('data-model-current'), dflt: r.getAttribute('data-model-default'),
    sel: r.classList.contains('sel'), pendingCls: r.classList.contains('pending'),
    check: r.querySelector('.tb-opt-check')?.textContent ?? '',
    defBadge: r.querySelector('.tb-opt-default')?.textContent ?? '',
    pendBadge: r.querySelector('.tb-opt-pending')?.textContent ?? '',
    text: r.textContent.trim(),
  };
})()`);
const chip = () => ev(`document.querySelector('button[data-testid="tb-model"]')?.textContent.trim() ?? ''`);
const toast = () => ev(`(() => { const t = document.querySelector('.tps-toast'); return t ? { tone: t.getAttribute('data-model-toast'), text: t.textContent.trim() } : null; })()`);
const waitToast = async (re, ms = 9000) => {
  const until = Date.now() + ms;
  for (;;) {
    const t = await toast();
    if (t && re.test(t.text)) return t;
    if (Date.now() > until) return t;
    await sleep(120);
  }
};
const menuItems = () => ev(`Array.from(document.querySelectorAll('.tb-scope-menu .tb-scope-item')).map((b) => ({ k: b.getAttribute('data-scope-item'), t: b.textContent.trim() }))`);
const rightClickRow = (id) => ev(`(() => {
  const r = document.querySelector('.tb-list [data-model="' + ${JSON.stringify(id)} + '"]');
  if (!r) return false;
  const b = r.getBoundingClientRect();
  r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.left + 24, clientY: b.top + 10 }));
  return true;
})()`);

// ---- 1. picker marks: current checkmark vs profile "Default" badge --------------------------
console.log("\n[picker marks]");
check("picker opens", await openPicker());
await waitFor(`Boolean(document.querySelector('.tb-list [data-model-default="1"]'))`);
const hintText = await ev(`document.querySelector('[data-model-hint]')?.textContent.trim() ?? ''`);
check("discoverability hint is present and exact",
  hintText === "Right-click or long-press a model to switch for this session only", hintText);
const curRow = await rowInfo("mock:fast");
const defRow = await rowInfo("mock:deep");
check("current session model row carries the check mark (not the Default badge)",
  curRow?.sel && curRow.current === "1" && curRow.check === "✓" && curRow.defBadge === "", JSON.stringify(curRow));
check("profile default row carries the Default badge (not the check)",
  defRow?.dflt === "1" && defRow.defBadge === "Default" && defRow.check === "" && !defRow.sel, JSON.stringify(defRow));
await shot("01-picker-marks.png");
await closePicker();

// ---- 2. right-click → scope menu → "This session only" --------------------------------------
console.log("\n[right-click scope menu]");
await openPicker();
check("contextmenu on the row opens the scope menu", await rightClickRow("mock:vision"));
await waitFor(`Boolean(document.querySelector('.tb-scope-menu'))`);
const items = await menuItems();
check("scope menu has exactly the two scoped actions",
  items.length === 2 && items[0].k === "session" && items[0].t === "This session only"
    && items[1].k === "global" && items[1].t === "Switch and set as profile default",
  JSON.stringify(items));
await shot("02-scope-menu.png");
await ev(`document.querySelector('.tb-scope-menu [data-scope-item="session"]').click()`);
const tSession = await waitToast(/for this session only/);
check("session-only toast names model + actual scope",
  tSession?.tone === "ok" && /^Now using .* for this session only\.$/.test(tSession.text), JSON.stringify(tSession));
check("…and does not claim the global default changed", !/default/i.test(tSession?.text ?? ""), tSession?.text);
await shot("03-toast-session-only.png");
await sleep(500);
const sModel = await modelOf(SID);
check("server: session switched to mock:vision", sModel.model === "mock:vision", JSON.stringify(sModel));
const mdA = await api("/api/model-default?backend=hermes");
check("profile default untouched (mock:deep)", mdA.body?.model === "mock:deep", JSON.stringify(mdA.body));
const hsA = (await api("/api/backends")).body?.find((b) => b.id === "hermes")?.handshake?.models?.currentModelId ?? null;
check("handshake/recent-selection cache untouched by session-only pick", hsA === "mock:deep", String(hsA));

// ---- 3. plain click keeps #62 semantics (switch + profile default) --------------------------
console.log("\n[plain click = #62 global]");
await sleep(800);
await openPicker();
await ev(`document.querySelector('.tb-list [data-model="mock:fast"]').click()`);
const tPlain = await waitToast(/also set as the profile default/);
check("plain click switches the session AND sets the profile default",
  tPlain?.tone === "ok" && /^Now using .* — also set as the profile default\.$/.test(tPlain.text), JSON.stringify(tPlain));
check("plain click wrote the config file", readFileSync(CFG, "utf8").includes("mock:fast"), readFileSync(CFG, "utf8").trim());
check("server: session is on mock:fast", (await modelOf(SID)).model === "mock:fast");
const hsB = (await api("/api/backends")).body?.find((b) => b.id === "hermes")?.handshake?.models?.currentModelId ?? null;
check("global pick refreshed the cached handshake", hsB === "mock:fast", String(hsB));
await shot("04-toast-global-ok.png");

// ---- 4. long-press (touch) opens the same menu, global action -------------------------------
console.log("\n[long-press scope menu]");
await sleep(700);
await openPicker();
const rect = await ev(`(() => { const r = document.querySelector('.tb-list [data-model="mock:deep"]'); if (!r) return null; const b = r.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
check("row rect for long-press", Boolean(rect), JSON.stringify(rect));
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: rect.x, y: rect.y }] });
await sleep(620);
const lpMenu = await ev(`document.querySelector('.tb-scope-menu')?.getAttribute('data-scope-menu') ?? ''`);
check("long-press opened the scope menu for the pressed row", lpMenu === "mock:deep", lpMenu);
await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(200);
await shot("05-longpress-menu.png");
const stillOpen = await ev(`Boolean(document.querySelector('.tb-scope-menu'))`);
check("trailing click after long-press did not pick or close the menu", stillOpen);
await sleep(600);
await ev(`document.querySelector('.tb-scope-menu [data-scope-item="global"]').click()`);
const tLp = await waitToast(/Mock Deep — also set as the profile default/);
check("menu global action → global toast", tLp?.tone === "ok" && /Mock Deep — also set as the profile default/.test(tLp.text), JSON.stringify(tLp));
check("menu global action wrote the config", readFileSync(CFG, "utf8").includes("mock:deep"), readFileSync(CFG, "utf8").trim());
await send("Emulation.setTouchEmulationEnabled", { enabled: false });
await sleep(500);

// ---- 5. pending switch: busy session, toast says next turn, chip shows pending -------------
console.log("\n[pending mid-turn switch]");
check("baseline current is mock:deep", (await modelOf(SID)).model === "mock:deep");
await api(`/api/sessions/${SID}/prompt`, { method: "POST", body: JSON.stringify({ text: "[hold:3200] 我在忙" }) });
await sleep(700);
await openPicker();
await rightClickRow("mock:vision");
await waitFor(`Boolean(document.querySelector('.tb-scope-menu'))`);
await ev(`document.querySelector('.tb-scope-menu [data-scope-item="session"]').click()`);
const tPending = await waitToast(/will take effect next turn/);
check("pending toast says next turn (not 'Now using')",
  tPending?.tone === "pending" && /will take effect next turn \(this session only\)/.test(tPending.text)
    && !/Now using/.test(tPending.text), JSON.stringify(tPending));
const chipPending = await chip();
check("model chip shows the pending switch", /→/.test(chipPending) && /next turn/.test(chipPending), chipPending);
const sPend = await modelOf(SID);
check("server: current still mock:deep, pending_model mock:vision",
  sPend.model === "mock:deep" && sPend.pending_model === "mock:vision", JSON.stringify(sPend));
await shot("06-toast-pending.png");
await openPicker();
const pendRow = await rowInfo("mock:vision");
const curDuring = await rowInfo("mock:deep");
check("picker marks the pending row (next turn) while current stays checked",
  pendRow?.pendingCls && pendRow.pendBadge === "next turn" && !pendRow.sel && curDuring?.sel && curDuring.check === "✓",
  JSON.stringify({ pendRow, curDuring }));
await shot("07-picker-pending.png");
await closePicker();
// wait for the turn to end naturally; the queued switch must apply exactly once
let applied = null;
for (let i = 0; i < 60; i++) {
  await sleep(250);
  applied = await modelOf(SID);
  if (applied.model === "mock:vision") break;
}
check("queued switch applied after the turn ended (pending cleared once)",
  applied?.model === "mock:vision" && (applied?.pending_model ?? null) === null, JSON.stringify(applied));
await sleep(400);
const chipAfter = await chip();
check("chip drops the pending state after it applied", !/→|next turn/.test(chipAfter), chipAfter);
check("applied toast is not shown as if it had already switched earlier",
  !(await toast())?.text?.includes("Now using"), JSON.stringify(await toast()));
await openPicker();
const appliedRow = await rowInfo("mock:vision");
check("picker now marks mock:vision as current+checked and no longer pending",
  appliedRow?.sel && appliedRow.check === "✓" && !appliedRow.pendingCls, JSON.stringify(appliedRow));
await closePicker();

// ---- 6. partial failure: session switched, profile default save refused (mock backend) ------
console.log("\n[partial failure toast]");
const M = await makeSession("mock");
const MSID = M.id;
check("mock session ready", M.row?.status === "ready", JSON.stringify(M.row?.status));
await ev(`location.href = ${JSON.stringify(BASE + "/?session=")} + ${JSON.stringify(String(MSID))}`);
await sleep(1800);
check("mock session composer has the model chip", await waitFor(`Boolean(document.querySelector('button[data-testid="tb-model"]'))`));
await openPicker();
const mockCur = await modelOf(MSID);
const otherMock = ["mock:fast", "mock:deep", "mock:vision"].find((x) => x !== mockCur.model);
await ev(`document.querySelector('.tb-list [data-model="${otherMock}"]').click()`);
const tPartial = await waitToast(/saving the profile default failed/);
check("partial failure toast distinguishes session switched from default save failure",
  tPartial?.tone === "warn" && /^Switched this session to .* but saving the profile default failed: /.test(tPartial.text),
  JSON.stringify(tPartial));
check("…and carries the server's reason", (tPartial?.text ?? "").length > 60, String(tPartial?.text?.length));
check("session did switch despite the global refusal", (await modelOf(MSID)).model === otherMock, String((await modelOf(MSID)).model));
await shot("08-toast-partial-failure.png");

// ---- 7. settings: no auto-sync toggle; Agent card reads + sets the profile default ----------
console.log("\n[settings Agent card]");
await ev(`location.href = ${JSON.stringify(BASE + "/?session=")} + ${JSON.stringify(String(SID))}`);
await sleep(1800);
await waitFor(`Boolean(document.querySelector('button[aria-label="settings"]'))`);
const settingsBefore = (await api("/api/settings")).body ?? {};
check("settings contract no longer carries agent.modelWriteBack", !("modelWriteBack" in (settingsBefore.agent ?? {})),
  JSON.stringify(settingsBefore.agent));
await ev(`document.querySelector('button[aria-label="settings"]').click()`);
check("settings page shows the Agent default-model card", await waitFor(`Boolean(document.querySelector('#set-model-default'))`));
check("the auto-sync checkbox is gone", await ev(`document.querySelector('#set-model-default input[type="checkbox"]') === null`));
await waitFor(`(document.querySelector('[data-model-default-current]')?.getAttribute('data-model-default-current') ?? '').length > 0`, 12000);
const cardNow = await ev(`document.querySelector('[data-model-default-current]')?.getAttribute('data-model-default-current') ?? ''`);
check("card shows the persisted profile default", cardNow === "mock:deep", cardNow);
const mdProbe = await ev(`fetch('/api/model-default', { credentials: 'same-origin' }).then(async (r) => r.status + ' ' + (await r.text()).slice(0, 160))`);
console.log(`   (browser /api/model-default → ${mdProbe})`);
const pageErr = await ev(`Array.from(document.querySelectorAll('.set-hint,.set-err,.banner,[role="alert"]')).map((e) => e.textContent.trim()).filter(Boolean).slice(0, 12).join(' | ')`);
console.log(`   (settings text → ${pageErr.slice(0, 400)})`);
const optsCount = await ev(`document.querySelectorAll('select[data-set="model-default"] option').length`);
check("card offers a model selector", optsCount >= 3, String(optsCount));
await ev(`(() => {
  const s = document.querySelector('select[data-set="model-default"]');
  if (!s) return false;
  const v = Array.from(s.options).map((o) => o.value).find((x) => x === 'mock:vision');
  if (!v) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
  setter.call(s, v);
  s.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
await sleep(800);
await waitFor(`Boolean(document.querySelector('[data-model-default-msg]'))`);
const msg = await ev(`document.querySelector('[data-model-default-msg]')?.textContent.trim() ?? ''`);
check("setting the default from the card reports success", /^Saved — new sessions start on mock:vision\.$/.test(msg), msg);
check("…and actually wrote the config", readFileSync(CFG, "utf8").includes("mock:vision"), readFileSync(CFG, "utf8").trim());
await ev(`Array.from(document.querySelectorAll('.set-nav-cat')).find((b) => b.textContent.includes('智能体'))?.click()`);
await sleep(350);
await ev(`document.querySelector('#set-model-default')?.scrollIntoView({ block: 'center' })`);
await sleep(250);
const cardVisible = await ev(`Boolean(document.querySelector('#set-model-default')?.offsetParent)`);
check("Agent card is visible in the 智能体 section", cardVisible);
await shot("09-settings-default-card.png");

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
try { await fetch(`${CDP}/json/close/${tab.id}`); } catch { /* tab gone */ }
shutdown();
await sleep(300);
process.exit(fail ? 1 : 0);

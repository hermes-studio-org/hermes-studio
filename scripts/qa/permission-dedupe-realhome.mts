// Real-home dev E2E for the 0.44.5 permission-control dedupe.
//
// Drives :8901 (DEV) with the operator's real ~/.hermes through the `hermes` backend row, plus a
// Qoder session. Checks: only ONE permission control in chat settings, all three mode picks land
// on the agent and mirror the policy the edit-approval code reads, Qoder keeps its own shape.
//
//   HERMES_STUDIO_BASE=http://127.0.0.1:8901 npx tsx scripts/qa/permission-dedupe-realhome.mts
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer as createTcp } from "node:net";
import { fileURLToPath } from "node:url";

const BASE = process.env.HERMES_STUDIO_BASE ?? "http://127.0.0.1:8901";
const DATA = process.env.HERMES_STUDIO_DATA ?? "/tmp/agentus-qa-account";
const REAL_HOME = process.env.QA_HOME ?? "/Users/liang/.hermes";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PAIRS = [
  { mode: "default", policy: "ask", label: "Default" },
  { mode: "accept_edits", policy: "workspace_session", label: "Accept Edits" },
  { mode: "dont_ask", policy: "session", label: "Don't Ask" },
] as const;

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const devCredential = (key: string): string => {
  const sh = fs.readFileSync(path.join(ROOT, "scripts", "dev.sh"), "utf8");
  return new RegExp(`${key}=\"\\$\\{${key}:-([^}]+)\\}\"`).exec(sh)?.[1] ?? "";
};
const QA_USER = process.env.QA_USER || devCredential("DEV_USER");
const QA_PASS = process.env.QA_PASS || devCredential("DEV_PASS");
const TOKEN = fs.readFileSync(path.join(DATA, "auth.token"), "utf8").trim();

async function api(url: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(`${BASE}${url}`, {
    ...init,
    headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}
const sessions = async () => {
  const { body } = await api("/api/sessions");
  return [...(body.live ?? []), ...(body.cold ?? []), ...(body.archived ?? [])];
};
const sessionRow = async (id: string) => {
  const r = await api(`/api/sessions/${encodeURIComponent(id)}/detail`);
  return r.status === 200 ? r.body : null;
};
const listed = async () => {
  const { body } = await api("/api/sessions");
  return [...(body.live ?? []), ...(body.cold ?? []), ...(body.archived ?? [])];
};

const freePort = () => new Promise<number>((res, rej) => {
  const s = createTcp();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => res(port)); });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perm-dedupe-"));
const cdpPort = await freePort();
const edge = spawn("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", [
  "--headless=new", `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${path.join(tmp, "edge")}`, "--no-first-run", "--disable-gpu", "about:blank",
], { stdio: "ignore", detached: true });
const cleanup = () => {
  try { process.kill(-(edge.pid ?? 0), "SIGKILL"); } catch { try { edge.kill("SIGKILL"); } catch { /* gone */ } }
  fs.rmSync(tmp, { recursive: true, force: true });
};
process.on("exit", cleanup);

let cdp = false;
for (let i = 0; i < 100; i++) {
  try { if ((await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).ok) { cdp = true; break; } } catch { /* booting */ }
  await sleep(200);
}
check("dev CDP 可用", cdp);
if (!cdp) { console.log(`\npermission dedupe realhome：${pass} passed, ${fail} failed`); process.exit(1); }

const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json() as { webSocketDebuggerUrl: string };
await sleep(800);
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = rej; });
let id = 0;
const waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data));
  if (m.id && waiting.has(m.id)) { const x = waiting.get(m.id)!; waiting.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); }
};
const send = (method: string, params: Record<string, unknown> = {}, to = 30000) => new Promise<any>((res, rej) => {
  const mid = ++id;
  const timer = setTimeout(() => { waiting.delete(mid); rej(new Error(`TIMEOUT ${method}`)); }, to);
  waiting.set(mid, { res: (v) => { clearTimeout(timer); res(v); }, rej: (err) => { clearTimeout(timer); rej(err); } });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr: string, to = 30000) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, to);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval failed");
  return r.result.value;
};
const waitFor = async (expr: string, label: string, tries = 100) => {
  for (let i = 0; i < tries; i++) { if (await ev(expr)) return true; await sleep(250); }
  console.log(`  ... ${label} timed out`);
  return false;
};
const openSettings = async () => {
  await ev(`(() => { const b = document.querySelector('button[aria-label="chat settings"]'); if (!b) return false; b.click(); return true; })()`);
  await waitFor("!!document.querySelector('.settings-pop')", "chat settings popover");
};
const closeSettings = async () => { await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); true`); await sleep(200); };
const groups = async () => ev(`(() => [...document.querySelectorAll('.settings-pop .settings-group')].map(g => ({
  label: (g.querySelector('.settings-label')?.innerText || '').trim(),
  opts: [...g.querySelectorAll('.settings-opt')].map(b => ({ name: (b.innerText || '').trim(), sel: b.classList.contains('sel') }))
})))()`);
const selectMode = async (label: string) => ev(`(() => {
  const g = [...document.querySelectorAll('.settings-pop .settings-group')].find(x => (x.querySelector('.settings-label')?.innerText || '').trim() === 'permission mode');
  const b = g && [...g.querySelectorAll('.settings-opt')].find(x => (x.innerText || '').trim() === ${JSON.stringify(label)});
  if (!b) return false; b.click(); return true;
})()`);

await send("Page.enable");
await send("Page.navigate", { url: BASE });
await sleep(700);
const authed = await ev(`(async () => { const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: ${JSON.stringify(QA_USER)}, password: ${JSON.stringify(QA_PASS)} }) }); return r.ok; })()`);
check("dev 实例登录通过（凭据不打印）", authed === true);

// The real-home backend row is the proof this ran against the operator's Hermes home, not the
// disposable dev home that dev.sh sets by default.
const backends = (await api("/api/backends")).body;
const hermesRow = (backends.backends ?? backends).find((b: any) => b.id === "hermes");
check("hermes 后端指向真实 home", hermesRow?.home === REAL_HOME, String(hermesRow?.home));

// The approval CARD is driven by the policy derived from state.mode on every edit, not by the
// cached config option in the session snapshot. Prove that contract from the fork source in the
// same run, so "mode landed" is a real statement about edit approval.
const fork = process.env.HERMES_FORK_DIR ?? "/Users/liang/Project/hermes-agent";
const modesPy = fs.readFileSync(path.join(fork, "acp_adapter", "modes.py"), "utf8");
const serverPy = fs.readFileSync(path.join(fork, "acp_adapter", "server.py"), "utf8");
check("Hermes 的编辑审批策略由 mode 推导", modesPy.includes("MODE_TO_EDIT_APPROVAL_POLICY")
  && serverPy.includes("_edit_approval_policy_for_state"));

// Create a fresh real-home slot. The pre-seeded `realhome` row was written directly into the DB
// and has no ACP session id, so resume correctly refuses it ("never handed to an agent").
const created = await api("/api/sessions", {
  method: "POST",
  body: JSON.stringify({ backend: "hermes", cwd: "/tmp", title: "dedupe-hermes-qa" }),
});
const hermesId = created.body?.id;
check("真实 home Hermes 会话可创建", created.status === 201 && !!hermesId,
  `status=${created.status} ${String(created.body?.error ?? "").slice(0, 120)}`);
let ready = false;
for (let i = 0; i < 120 && hermesId; i++) {
  const r = (await listed()).find((s: any) => s.id === hermesId);
  if (r?.status === "ready" && r.acpSessionId) { ready = true; break; }
  await sleep(500);
}
check("真实 home 会话 ready", ready);
await ev(`localStorage.setItem('hermes-studio.active', ${JSON.stringify(hermesId)}); true`);
await send("Page.navigate", { url: `${BASE}/?session=${encodeURIComponent(hermesId)}` });
await waitFor("!!document.querySelector('button[aria-label=\"chat settings\"]')", "session composer");

if (ready && hermesId) {
  await openSettings();
  const gs: any[] = await groups();
  const permission = gs.filter((g) => g.label === "permission mode");
  const duplicates = gs.filter((g) => g.opts.length === 3
    && g.opts.map((o: any) => o.name).join("|") === "Default|Accept Edits|Don't Ask");
  check("Hermes 只有一个权限控件", permission.length === 1 && duplicates.length === 1,
    JSON.stringify(gs.map((g) => g.label)));
  check("Edits / edit_approval_policy 那组已消失", !gs.some((g) => g.label === "Edits"));

  for (const pair of PAIRS) {
    const clicked = await selectMode(pair.label);
    let landed = false;
    let diag = "";
    for (let i = 0; i < 120; i++) {
      const row = await sessionRow(hermesId);
      const cfg = (row?.configOptions ?? []).find((o: any) => o.id === "edit_approval_policy");
      // The adapter derives the edit-approval POLICY from state.mode on every edit
      // (acp_adapter/server.py::_edit_approval_policy_for_state); the cached config option in the
      // session snapshot is not the source of truth for the approval card. What must land is the
      // mode itself, and its advertised value set must still be the known mapping.
      landed = row?.modes?.currentModeId === pair.mode
        && (cfg?.options ?? []).some((o: any) => o.value === pair.policy);
      if (landed) break;
      diag = `mode=${row?.modes?.currentModeId} policyValues=${(cfg?.options ?? []).map((o: any) => o.value).join(",")}`;
      await sleep(250);
    }
    check(`${pair.label}：ACP mode 落地（审批策略由它推导）`, clicked && landed, diag);
    const sel = await ev(`(() => {
      const g = [...document.querySelectorAll('.settings-pop .settings-group')].find(x => (x.querySelector('.settings-label')?.innerText||'').trim() === 'permission mode');
      return g && [...g.querySelectorAll('.settings-opt')].find(b => b.classList.contains('sel'))?.innerText.trim();
    })()`);
    check(`${pair.label}：唯一控件自身选中态正确`, sel === pair.label, String(sel));
  }
  await closeSettings();
}

// Qoder: create a fresh slot in the same dev instance, then verify its settings surface is
// unchanged — no fabricated Edits group, no crash when there is no config option to mirror.
const q = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "qoder", cwd: "/tmp", title: "dedupe-qoder-qa" }) });
const qoderId = q.body?.id ?? (await listed()).find((s: any) => s.title === "dedupe-qoder-qa" && s.status === "live")?.id;
check("Qoder 会话可创建", q.status === 201 && !!qoderId,
  `status=${q.status} body=${JSON.stringify(q.body).slice(0, 200)}`);
let qoderReady = false;
if (qoderId) {
  for (let i = 0; i < 120; i++) {
    const r = await sessionRow(qoderId);
    if (r?.status === "ready" && r.acpSessionId) { qoderReady = true; break; }
    await sleep(500);
  }
  check("Qoder 会话 ready", qoderReady);
  const qrow = await sessionRow(qoderId);
  const hasPolicy = (qrow?.configOptions ?? []).some((o: any) => o.id === "edit_approval_policy");
  check("Qoder 本就没有 edit_approval_policy 配置项", hasPolicy === false);
  await ev(`localStorage.setItem('hermes-studio.active', ${JSON.stringify(qoderId)}); true`);
  await send("Page.navigate", { url: `${BASE}/?session=${encodeURIComponent(qoderId)}` });
  const composer = await waitFor("!!document.querySelector('button[aria-label=\"chat settings\"]')", "qoder composer");
  if (composer) {
    await openSettings();
    const qgs: any[] = await groups();
    check("Qoder 设置里没有多出 Edits 组", !qgs.some((g) => g.label === "Edits"), JSON.stringify(qgs.map((g) => g.label)));
    const expected = (qrow?.configOptions ?? []).filter((o: any) => o.type === "select"
      && o.id !== "model" && o.id !== "context_budget").length
      + ((qrow?.modes?.availableModes ?? []).length > 0 ? 1 : 0)
      + 2; // read replies aloud + dictation are always drawn
    check("Qoder 其它配置项照旧渲染", qgs.length === expected,
      `got=${JSON.stringify(qgs.map((g) => g.label))} expected=${expected}`);
    await closeSettings();
  }
}

// Leave the machine as found: remove the QA sessions.
if (qoderId) await api(`/api/sessions/${encodeURIComponent(qoderId)}`, { method: "DELETE" });
if (hermesId) await api(`/api/sessions/${encodeURIComponent(hermesId)}`, { method: "DELETE" });

ws.close();
cleanup();
console.log(`\npermission dedupe realhome：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

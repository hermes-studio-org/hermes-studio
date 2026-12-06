// Session-scoped skill detail — HTTP + real browser (0.44.1).
//
// The old popover called /api/skills/content with no home/profile and resolved the skill against
// the server's inherited home; on the operator's real home that returned 读取失败. This suite
// seeds a backend row whose home/profile owns the skill, then drives the actual popover in a real
// browser and asserts the SKILL.md body renders in the same panel.
//
//   npx tsx scripts/qa/session-skill-content.mts
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer as createTcp } from "node:net";
import { fileURLToPath } from "node:url";
import { Store } from "../../packages/server/src/store/store.ts";
import { seedRows } from "../../packages/server/src/acp/registry.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${detail ? ` — ${detail}` : ""}`);
};
const freePort = () => new Promise<number>((res, rej) => {
  const s = createTcp();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => res(port)); });
});
const CHILDREN = new Set<ReturnType<typeof spawn>>();
const killAll = () => {
  for (const c of CHILDREN) {
    try { process.kill(-(c.pid ?? 0), "SIGKILL"); } catch { try { c.kill("SIGKILL"); } catch { /* gone */ } }
  }
};
process.on("exit", killAll);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "session-skill-content-"));
const home = path.join(tmp, "home");
const root = path.join(home, "profiles", "coder");
const skillsRoot = path.join(root, "skills");
const skillDir = path.join(skillsRoot, "alpha");
fs.mkdirSync(skillDir, { recursive: true });
fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: alpha\ndescription: alpha\n---\n\n# alpha\n\nAlpha body from the session's own home\n");
const catalogFile = path.join(tmp, "catalog.json");
fs.writeFileSync(catalogFile, JSON.stringify({
  ok: true, home: root, skillsDir: skillsRoot,
  skills: [{ name: "alpha", description: "alpha", source: "local", status: "unique", path: path.join(skillDir, "SKILL.md"), root: skillsRoot }],
}));

// Pre-seed the store with a backend whose home/profile is NOT the server's inherited home.
const dataDir = path.join(tmp, "data");
fs.mkdirSync(dataDir, { recursive: true });
const db = new Store(path.join(dataDir, "hermes-studio.sqlite"));
const rows = seedRows();
const hermes = rows.find((r) => r.id === "hermes")!;
db.upsertBackend({ ...hermes, home, profile: "coder" });
db.upsertSession({
  id: "s1", backend: "hermes", acpSessionId: null, cwd: "/tmp", title: "skill scope",
  status: "ready", pid: null, createdAt: Date.now(), closedAt: null,
  modes: null, configOptions: [], usage: null, commands: [], models: null,
} as never);
db.appendMessage({ sessionId: "s1", kind: "tool", payload: { title: "skill_view: alpha" }, createdAt: Date.now() } as never);
db.close();

const port = await freePort();
const server = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true, cwd: ROOT,
  env: {
    ...process.env, NODE_ENV: "development",
    HERMES_STUDIO_PORT: String(port), HERMES_STUDIO_DATA: dataDir,
    HERMES_STUDIO_USERNAME: "qa-skill-scope", HERMES_STUDIO_PASSWORD: "qa-skill-scope-pass",
    AGENTUS_SKILLS_CATALOG_FIXTURE: catalogFile,
    // Deliberately point the inherited home somewhere else: the old code would read there.
    HERMES_HOME: path.join(tmp, "wrong-home"),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
CHILDREN.add(server);
let log = "";
server.stdout?.on("data", (d) => { log += String(d); });
server.stderr?.on("data", (d) => { log += String(d); });
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) {
  try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* booting */ }
  await sleep(200);
}
const token = fs.readFileSync(path.join(dataDir, "auth.token"), "utf8").trim();
const api = async (p: string) => {
  const r = await fetch(`${base}${p}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> };
};

const usage = await api("/api/sessions/s1/tool-usage?range=session");
check("fixture: 汇总里有 sessions 自己的显式 skill", (usage.body.items as { name: string }[] | undefined)?.some((i) => i.name === "alpha") === true,
  JSON.stringify(usage.body).slice(0, 200));
const content = await api("/api/sessions/s1/skill-content?name=alpha");
check("session-scoped 路由从该会话的 home/profile 读到 SKILL.md", content.status === 200 &&
  String((content.body as { content?: string }).content ?? "").includes("Alpha body from the session's own home"),
  `status=${content.status} ${JSON.stringify(content.body).slice(0, 200)}`);

// ------------------------------------------------------------------ real browser
const cdpPort = await freePort();
const edge = spawn("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", [
  "--headless=new", `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${path.join(tmp, "edge")}`, "--no-first-run", "--disable-gpu", "about:blank",
], { stdio: "ignore" });
CHILDREN.add(edge);
let cdpReady = false;
for (let i = 0; i < 100; i++) {
  try { const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`); if (r.ok) { cdpReady = true; break; } } catch { /* booting */ }
  await sleep(200);
}
check("真浏览器 CDP 可用", cdpReady);
if (cdpReady) {
  const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(base)}`, { method: "PUT" })).json() as { webSocketDebuggerUrl: string };
  await sleep(1200);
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
    waiting.set(mid, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const ev = async (expr: string, to = 30000) => {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, to);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval failed");
    return r.result.value;
  };
  await ev(`(async () => { await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'qa-skill-scope', password: 'qa-skill-scope-pass' }) });
    localStorage.setItem('hermes-studio.active', 's1'); return true; })()`);
  await send("Page.navigate", { url: base });
  for (let i = 0; i < 60; i++) { if (await ev("!!document.querySelector('.usage-tools-trigger')")) break; await sleep(250); }
  const opened = await ev(`(() => { const b = document.querySelector('.usage-tools-trigger'); if (!b) return false; b.click(); return true; })()`);
  check("浮层入口出现在真实页面", opened === true,
    JSON.stringify(await ev("({url:location.href,text:document.body.innerText.slice(0,300)})")));
  await sleep(400);
  const chips = await ev(`[...document.querySelectorAll('.usage-tools-ranges .usage-chip')].map((x) => ({ label: x.textContent.trim(), sel: x.classList.contains('sel') }))`);
  check("三段顺序：最近一天 / 最近一轮 / 本会话",
    JSON.stringify((chips ?? []).map((c: { label: string }) => c.label)) === JSON.stringify(["最近一天", "最近一轮", "本会话"]),
    JSON.stringify(chips));
  check("默认段是最近一天", (chips as { sel: boolean }[] | undefined)?.[0]?.sel === true, JSON.stringify(chips));
  const clicked = await ev(`(() => { const rows = [...document.querySelectorAll('.tb-opt')];
    const row = rows.find((x) => x.textContent.includes('alpha')); if (!row) return false; row.click(); return true; })()`);
  check("汇总列表能点到该 skill", clicked === true);
  await sleep(700);
  const detail = await ev(`(() => { const d = document.querySelector('.usage-tools-md');
    return d ? d.textContent : null; })()`);
  check("详情在同一浮层内渲染真实 SKILL.md，不再是读取失败",
    typeof detail === "string" && detail.includes("Alpha body from the session's own home") && !detail.includes("读取失败"),
    String(detail).slice(0, 200));
  ws.close();
}

killAll();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nsession skill content：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

// Real-home E2E on the DEV instance (0.44.2).
//
// Drives :8901 with the operator's real ~/.hermes through the session-scoped backend row, then
// checks both surfaces that used to say 读取失败: the composer usage popover and settings → 技能.
//
//   HERMES_STUDIO_BASE=http://127.0.0.1:8901 npx tsx scripts/qa/skill-runtime-realhome.mts
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer as createTcp } from "node:net";
import { fileURLToPath } from "node:url";

const BASE = process.env.HERMES_STUDIO_BASE ?? "http://127.0.0.1:8901";
const DATA = process.env.HERMES_STUDIO_DATA ?? "/tmp/agentus-qa-account";
const SESSION = process.env.QA_SESSION ?? "realhome";
const SKILL = process.env.QA_SKILL ?? "cockpit-main-bot";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${detail ? ` — ${detail}` : ""}`);
};
const devCredential = (key: string): string => {
  const sh = fs.readFileSync(path.join(ROOT, "scripts", "dev.sh"), "utf8");
  return new RegExp(`${key}="\\\$\\{${key}:-([^}]+)\\}"`).exec(sh)?.[1] ?? "";
};
const QA_USER = process.env.QA_USER || devCredential("DEV_USER");
const QA_PASS = process.env.QA_PASS || devCredential("DEV_PASS");
const freePort = () => new Promise<number>((res, rej) => {
  const s = createTcp();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => res(port)); });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-realhome-"));
const cdpPort = await freePort();
const edge = spawn("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", [
  "--headless=new", `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${path.join(tmp, "edge")}`, "--no-first-run", "--disable-gpu", "about:blank",
], { stdio: "ignore", detached: true });
const cleanup = () => { try { process.kill(-(edge.pid ?? 0), "SIGKILL"); } catch { try { edge.kill("SIGKILL"); } catch { /* gone */ } } fs.rmSync(tmp, { recursive: true, force: true }); };
process.on("exit", cleanup);

let cdp = false;
for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).ok) { cdp = true; break; } } catch { /* booting */ } await sleep(200); }
check("dev CDP 可用", cdp);
if (!cdp) { console.log(`\nskill realhome：${pass} passed, ${fail} failed`); process.exit(1); }

const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json() as { webSocketDebuggerUrl: string };
await sleep(1000);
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
  console.log(`  ... ${label} timed out`); return false;
};

await send("Page.navigate", { url: BASE });
const authed = await ev(`(async () => { try { const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: ${JSON.stringify(QA_USER)}, password: ${JSON.stringify(QA_PASS)} }) }); return r.ok; } catch { return false; } })()`) === true;
check("dev 实例登录通过（凭据不打印）", authed);
await ev(`localStorage.setItem('hermes-studio.active', '${SESSION}'); true`);
await send("Page.navigate", { url: BASE });
const trigger = await waitFor("!!document.querySelector('.usage-tools-trigger')", "usage trigger");
check("真实会话浮层入口出现", trigger, `session=${SESSION}`);

if (trigger) {
  await ev(`document.querySelector('.usage-tools-trigger').click(); true`);
  await waitFor("document.querySelectorAll('.tb-opt').length > 0", "usage rows");
  const clicked = await ev(`(() => { const row = [...document.querySelectorAll('.tb-opt')].find((x) => x.textContent.includes('${SKILL}')); if (!row) return false; row.click(); return true; })()`);
  check("浮层里能点到真实 skill", clicked === true);
  await waitFor("!!document.querySelector('.usage-tools-md')", "skill body");
  const detail = await ev(`document.querySelector('.usage-tools-md')?.textContent ?? ''`);
  check("skill 正文在真 home 上渲染，不再报读取失败",
    String(detail).includes("驾驶舱 Main Bot / 总管") && !String(detail).includes("读取失败"),
    String(detail).slice(0, 120).replace(/\s+/g, " "));
}

const openedSettings = await ev(`(() => { const b = document.querySelector('[aria-label="settings"]'); if (!b) return false; b.click(); return true; })()`);
check("能打开设置页", openedSettings === true);
await waitFor("document.querySelectorAll('.set-nav-cat').length > 0", "settings nav");
const clickedSkills = await ev(`(() => { const b = [...document.querySelectorAll('.set-nav-cat')].find((x) => x.textContent.trim() === '技能'); if (!b) return false; b.click(); return true; })()`);
check("设置页有「技能」分类", clickedSkills === true);
await waitFor("!!document.querySelector('.skills-page')", "skills page");
await waitFor("[...document.querySelectorAll('.skills-scope-edit button')].some((b) => b.textContent.includes('切换作用域') && !b.disabled)", "scope button enabled");
await ev(`(() => { const inputs = document.querySelectorAll('.skills-scope-edit input'); if (inputs.length < 2) return false;
  const set = (el, v) => { const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value'); d?.set?.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
  set(inputs[0], '/Users/liang/.hermes'); set(inputs[1], 'default');
  const btn = [...document.querySelectorAll('.skills-scope-edit button')].find((b) => b.textContent.includes('切换作用域'));
  if (!btn) return false; btn.click(); return true; })()`);
const listed = await waitFor("[...document.querySelectorAll('[data-testid=\"skill-row\"]')].some((x) => x.getAttribute('data-name') === 'cockpit-main-bot')", "skills list");
const dbg = await ev(`({ inputs: [...document.querySelectorAll('.skills-scope-edit input')].map((x) => x.value),
  scope: document.querySelector('[data-testid="skills-scope"]')?.getAttribute('data-home'),
  rows: document.querySelectorAll('[data-testid="skill-row"]').length,
  err: document.querySelector('[data-testid="skills-error"]')?.textContent ?? '',
  text: (document.querySelector('.skills-page')?.textContent ?? '').slice(0, 240) })`);
check("设置页技能页在真实 home 下列出技能", listed, JSON.stringify(dbg).slice(0, 2500));

ws.close();
cleanup();
console.log(`\nskill realhome：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

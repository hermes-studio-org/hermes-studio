// 第 3 件（热词显式学习）的真浏览器 E2E：设置页上「候选 → 生效」的两步。
//
// 单元测试（hotwords-learn.mts）证明对齐逻辑；这条证明**人真的看得见**：
//   · 第一次纠正后，语音热词卡里那一条带「候选」标记（.set-chip.corrected.pending），
//   · 再纠正同一次后，标记消失（data-status="learned"），说明它已经进了识别词表。
//
// 独立实例（自己的端口/数据目录/空 HOME），不碰 live :8788。
// headless 没有麦克风，所以这里不经过识别，只走「浏览器 → 学词接口 → 设置页」这一段真实路径；
// 对齐/门槛那部分由 hotwords-learn.mts 覆盖。如实说明，不伪装成录音端到端。
//
//   node scripts/qa/hotwords-learn-page.mjs
import { spawn } from "node:child_process";
import fs, { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CDP = process.env.CDP ?? "http://127.0.0.1:9223";
const PORT = Number(process.env.PORT ?? 8961);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`); };

const dataDir = mkdtempSync(path.join(os.tmpdir(), "learnpage-data-"));
const emptyHome = mkdtempSync(path.join(os.tmpdir(), "learnpage-home-"));
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  cwd: ROOT, detached: true,
  env: { ...process.env, NODE_ENV: "development", HOME: emptyHome, HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: dataDir },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += String(d); });
proc.stderr.on("data", (d) => { log += String(d); });
const killGroup = () => { try { process.kill(-proc.pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch { /* gone */ } } };

let ws = null;
try {
  let up = false;
  for (let i = 0; i < 120; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) { up = true; break; } } catch { /* booting */ } await sleep(150); }
  if (!up) throw new Error(`server never came up:\n${log.slice(-1200)}`);

  const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
  ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const waiting = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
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
  const waitFor = async (expr, ms = 15000) => { const until = Date.now() + ms; while (Date.now() < until) { if (await ev(expr).catch(() => 0)) return true; await sleep(200); } return false; };
  await send("Page.enable"); await send("Runtime.enable");
  await sleep(2200);

  const login = await ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'admin',password:'123456'})}).then(r=>r.status)`);
  if (login !== 200) throw new Error(`QA login ${login} — wrong instance (HERMES_STUDIO_DATA=${dataDir})`);
  await ev("location.reload()");
  await sleep(1600);

  const learn = (original, corrected) => ev(`(async()=>{const r=await fetch('/api/voice/hotwords/learn',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId:'e2e-learn',original:${JSON.stringify(original)},corrected:${JSON.stringify(corrected)}})});return await r.json()})()`);

  const openHotwords = async () => {
    await waitFor("Boolean(document.querySelector('.rail-gear'))");
    await ev("document.querySelector('.rail-gear').click()");
    await sleep(700);
    await ev("[...document.querySelectorAll('.set-nav-cat')].find(b => b.textContent.trim() === '语音')?.click()");
    await sleep(400);
    await ev("[...document.querySelectorAll('.set-nav-item')].find(b => /热词/.test(b.textContent))?.click()");
    return waitFor("Boolean(document.getElementById('set-hotwords'))", 8000);
  };

  // ---- 1. 第一次：候选 --------------------------------------------------------------
  const first = await learn("用 kmv 连上去", "用 kasmvnc 连上去");
  check("the first correction is accepted as a suggestion", first?.suggested?.includes("kasmvnc"), JSON.stringify(first));
  check("…and it did not become an active word", (first?.learned ?? []).length === 0, JSON.stringify(first?.learned));

  check("the settings panel opens on the voice hotwords card", await openHotwords());
  const pending = await waitFor("Boolean(document.querySelector('#set-hotwords .set-chip.corrected.pending'))", 8000);
  check("the card shows it as 候选 (a chip nobody can mistake for active)", pending,
    await ev("[...document.querySelectorAll('#set-hotwords .set-chip.corrected')].map(c=>c.textContent).join('|')"));
  check("…the chip is tagged and says 候选", (await ev("document.querySelector('#set-hotwords .set-chip.corrected.pending')?.textContent ?? ''")).includes("候选"));
  check("…and its tooltip explains the second hit is needed",
    /再纠正一次才生效/.test(await ev("document.querySelector('#set-hotwords .set-chip.corrected.pending')?.title ?? ''")));

  // ---- 2. 第二次：生效 --------------------------------------------------------------
  const second = await learn("用 kmv 连上去", "用 kasmvnc 连上去");
  check("the same correction again promotes it", (second?.learned ?? []).some((h) => h.word === "kasmvnc"), JSON.stringify(second));
  await ev("location.reload()");
  await sleep(1600);
  check("the panel reopens after the reload", await openHotwords());
  // 注意：同一张卡里还有「下次识别携带」的热词 chip（也带 .corrected 类），
  // 但只有「纠正学到的词」那一排才有 data-status，选择器要落到它上面。
  const active = await waitFor(`Boolean(document.querySelector('#set-hotwords .set-chip.corrected[data-status="learned"]'))`, 8000);
  check("…the chip is now active (no 候选 tag)", active,
    await ev("[...document.querySelectorAll('#set-hotwords .set-chip.corrected')].map(c=>c.dataset.status+':'+c.textContent).join('|')"));
  check("…and no pending chip is left behind", (await ev("document.querySelectorAll('#set-hotwords .set-chip.corrected.pending').length")) === 0);
} catch (e) {
  fail++;
  console.log(`FAIL  harness error: ${e?.message ?? e}`);
  console.log(`SERVER_LOG_TAIL ${log.slice(-800)}`);
} finally {
  try { ws?.close(); } catch { /* gone */ }
  killGroup();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(emptyHome, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

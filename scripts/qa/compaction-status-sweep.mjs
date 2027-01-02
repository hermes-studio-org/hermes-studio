/**
 * Issue #179 §5 — Studio UI acceptance for structured compaction status, in a REAL browser.
 *
 * Native (structured `_meta.hermes.compaction`) and traditional text compaction are rendered in the
 * SAME in-session status area (`.stream-inner .status-note`). Asserts, with real DOM + screenshots:
 *   · native and legacy visible side by side; start names the method;
 *   · delayed checkpoint: `waiting` shows what is awaited + elapsed seconds that grows, no `%`;
 *   · fallback: reason + fallback method; completion only with adopted=true + total duration;
 *   · resumed only from the resumed phase; unadopted completion never reads as success;
 *   · failure / cancellation: task stopped, retained input, explicit retry guidance;
 *   · duplicate frames collapse into ONE row per compaction id;
 *   · reconnect (page reload during a wait): still exactly one row for that id, no duplicate notice;
 *   · legacy frames keep working unchanged.
 *
 * Self-contained: own port, data dir, HOME and CDP tab. Screenshots land in
 * ~/.hermes/cache/scratch/compaction-status/.
 *
 *   CDP=http://127.0.0.1:9223 node scripts/qa/compaction-status-sweep.mjs
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer as createTcp } from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CDP = process.env.CDP || "http://127.0.0.1:9223";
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
const SHOTS = path.join(scratchRoot, "compaction-status");
mkdirSync(SHOTS, { recursive: true });
const DATA = mkdtempSync(path.join(scratchRoot, "compaction-179-data-"));
const HOME = mkdtempSync(path.join(scratchRoot, "compaction-179-home-"));
const WORK = mkdtempSync(path.join(scratchRoot, "compaction-179-ws-"));

console.log(`== #179 compaction status sweep @ ${BASE} ==`);
let log = "";
const server = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true,
  cwd: ROOT,
  env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/COCKPIT|HERMES_SESSION|STUDIO_SESSION|HERMES_STUDIO|^AGENTUS_|DEV_USER|DEV_PASS/.test(k))),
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
const token = () => fs.readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const api = async (p, init = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: WORK, title: "179-compaction" }) });
const SID = made.body?.id;
check("created a mock session (fixture precondition)", Boolean(SID), JSON.stringify(made.body).slice(0, 100));
for (let i = 0; i < 150; i++) {
  const list = (await api("/api/sessions")).body ?? {};
  const row = [...(list.live ?? []), ...(list.cold ?? [])].find((s) => s.id === SID);
  if (row?.status === "ready") break;
  await sleep(200);
}

// ---- browser over CDP ----------------------------------------------------------------------
const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
const tabId = tab.id;
await sleep(1500);
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let cid = 0; const waiting = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params = {}, timeout = 25000) => new Promise((res, rej) => {
  const mid = ++cid; const t = setTimeout(() => { waiting.delete(mid); rej(new Error("TIMEOUT " + method)); }, timeout);
  waiting.set(mid, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr, timeout = 25000) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, timeout);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || "eval err");
  return r.result.value;
};
const waitFor = async (expr, ms = 12000) => {
  const until = Date.now() + ms;
  for (;;) {
    const v = await ev(expr).catch(() => false);
    if (v) return v;
    if (Date.now() > until) return false;
    await sleep(120);
  }
};
const shot = async (name) => {
  // bring the newest compaction status row into view so the screenshot shows the claim
  await ev(`(() => { const rows = [...document.querySelectorAll('.status-note-compaction')]; rows[rows.length - 1]?.scrollIntoView({ block: 'center' }); })()`).catch(() => {});
  await sleep(350);
  const r = await send("Page.captureScreenshot", { format: "png" });
  const file = path.join(SHOTS, name);
  writeFileSync(file, Buffer.from(r.data, "base64"));
  console.log(`   [shot] ${file}`);
  return file;
};
await send("Page.enable"); await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });

const notes = () => ev(`JSON.stringify([...document.querySelectorAll('.stream-inner .status-note')]
  .filter((e) => e.dataset.kind !== 'usage' && !e.classList.contains('turn-usage')).map((e) => ({
  id: e.dataset.compactionId || null,
  kind: e.dataset.kind || '',
  phase: e.dataset.phase || null,
  method: e.dataset.method || null,
  adopted: e.dataset.adopted || null,
  reasonCode: e.dataset.reasonCode || null,
  fallbackReason: e.dataset.fallbackReason || null,
  commitStatus: e.dataset.commitStatus || null,
  failureClass: e.dataset.failureClass || null,
  auxProvider: e.dataset.auxProvider || null,
  auxModel: e.dataset.auxModel || null,
  tokensBefore: e.dataset.tokensBefore || null,
  tokensAfter: e.dataset.tokensAfter || null,
  effectiveThreshold: e.dataset.effectiveThreshold || null,
  contextLimit: e.dataset.contextLimit || null,
  summaryGenerationMs: e.dataset.summaryGenerationMs || null,
  auxCallDurationMs: e.dataset.auxCallDurationMs || null,
  commitMs: e.dataset.commitMs || null,
  queueWaitMs: e.dataset.queueWaitMs || null,
  cls: e.className,
  text: e.querySelector('.status-note-text')?.textContent || '',
  meta: e.querySelector('.status-note-meta')?.textContent || '',
  time: e.querySelector('.status-note-time')?.textContent || '',
  color: getComputedStyle(e).color,
  borderColor: getComputedStyle(e).borderLeftColor,
  inStream: Boolean(e.closest('.stream-inner')),
  of: e.scrollWidth - e.clientWidth,
  h: Math.round(e.getBoundingClientRect().height),
})))`).then(JSON.parse);
const rowByPrefix = async (prefix) => (await notes()).filter((n) => n.id && n.id.startsWith(prefix));
const rowsForId = async (id) => (await notes()).filter((n) => n.id === id);
const waitRow = async (pred, ms = 12000) => {
  const until = Date.now() + ms;
  for (;;) {
    const hit = (await notes()).find(pred);
    if (hit) return hit;
    if (Date.now() > until) return null;
    await sleep(120);
  }
};
const prompt = (text) => ev(`fetch('/api/sessions/${SID}/prompt',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({text:${JSON.stringify(text)}})}).then(r=>r.status)`);
const waitIdle = async () => {
  for (let i = 0; i < 150; i++) {
    const r = await api("/api/sessions");
    const row = [...(r.body?.live ?? []), ...(r.body?.cold ?? [])].find((s) => s.id === SID);
    if (!row || row.status !== "running") return;
    await sleep(150);
  }
};

try {
  await send("Page.navigate", { url: `${BASE}/?session=${SID}` });
  await sleep(2200);
  // fresh server without HERMES_STUDIO_PASSWORD runs on the built-in default login (admin/123456)
  if (!(await ev(`Boolean(document.querySelector('textarea'))`))) {
    const lr = await ev(`fetch('/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({username:'admin',password:'123456'})}).then(r=>r.status)`);
    console.log(`   (login: ${lr})`);
    await send("Page.reload", { ignoreCache: false });
    await sleep(2400);
  }
  check("app loaded for the probe session", await waitFor(`Boolean(document.querySelector('.stream-inner'))`), await ev(`document.body.innerText.slice(0,120)`));

  // 0. a configured threshold alone must NOT show a start: no structured rows before any frame
  check("no native compaction status exists before any frame (no threshold-only start)",
    (await notes()).filter((n) => n.id).length === 0);

  // ---- 1. side by side: legacy text compaction + native structured compaction ----------------
  console.log("\n[1] side by side + delayed checkpoint (waiting / elapsed / no %)");
  await prompt("[status:compacting#2]");
  const legacy = await waitRow((n) => n.kind === "compaction" && !n.id && /Compacting context/.test(n.text));
  check("legacy text compaction is visible in the status area", Boolean(legacy) && legacy.inStream, JSON.stringify(legacy));
  await waitIdle();
  await prompt("[hold:7000][compaction:delayed]");
  const dStart = await waitRow((n) => n.id?.startsWith("cmp-delayed-"));
  check("native structured compaction appears in the same status area", Boolean(dStart) && dStart.inStream && /status-note-compaction/.test(dStart.cls),
    JSON.stringify(dStart));
  const delayedId = dStart?.id;
  check("started names the native checkpoint method", dStart?.phase === "started" && dStart?.method === "native_checkpoint"
    && /原生 checkpoint/.test(dStart?.text ?? ""), dStart?.text);
  const legacyStill = (await notes()).find((n) => n.kind === "compaction" && !n.id && /Compacting context/.test(n.text));
  const delayedRows = (await notes()).filter((n) => n.id?.startsWith("cmp-delayed-"));
  check("both native and traditional rows are visible side by side", Boolean(legacyStill) && delayedRows.length === 1
    && legacyStill.inStream && delayedRows[0].inStream,
    JSON.stringify((await notes()).map((n) => ({ id: n.id, kind: n.kind, text: n.text }))));
  const waiting1 = await waitRow((n) => n.id === delayedId && n.phase === "waiting" && /已等待/.test(n.text));
  check("waiting says what the turn waits for", /等/.test(waiting1?.text ?? "") && /原生 checkpoint/.test(waiting1?.text ?? ""), waiting1?.text);
  const secs = (s) => Number((/已等待 (\d+) 秒/.exec(s ?? "") || [])[1] ?? NaN);
  const s1 = secs(waiting1?.text);
  await sleep(1400);
  const w2 = await waitRow((n) => n.id === delayedId && n.phase === "waiting");
  const s2 = secs(w2?.text);
  check("waiting elapsed seconds grows over time", Number.isFinite(s1) && Number.isFinite(s2) && s2 > s1, `${s1}s → ${s2}s`);
  check("the delayed run stays ONE row while several frames arrive", (await rowsForId(delayedId)).length === 1,
    `${(await rowsForId(delayedId)).length} rows`);
  check("no percentage anywhere in the status rows", (await notes()).every((n) => !/%/.test(n.text)), JSON.stringify((await notes()).map((n) => n.text)));
  await shot("01-side-by-side-delayed-waiting.png");

  // ---- 2. completed only after adoption, then resumed -----------------------------------------
  console.log("\n[2] completion only after adoption + execution resumed");
  const dDone = await waitRow((n) => n.id === delayedId && n.phase === "completed", 12000);
  check("completed row carries adopted=true and a total duration", dDone?.adopted === "true"
    && /完成/.test(dDone?.text ?? "") && /总耗时/.test(dDone?.text ?? ""), dDone?.text);
  check("P4 attempt ledger is visible on the completed row as Chinese metadata",
    dDone?.commitStatus === "committed" && dDone?.auxModel === "gpt-6-luna"
    && dDone?.tokensBefore === "26400" && dDone?.tokensAfter === "18100"
    && /已提交/.test(dDone?.meta ?? "") && /上下文 26,400 → 18,100/.test(dDone?.meta ?? "")
    && /辅助 openai-api\/gpt-6-luna/.test(dDone?.meta ?? "") && dDone?.reasonCode === "committed",
    JSON.stringify({ meta: dDone?.meta, reason: dDone?.reasonCode, commit: dDone?.commitStatus }));
  const dResumed = await waitRow((n) => n.id === delayedId && n.phase === "resumed", 8000);
  check("resumed is shown only when the resumed phase arrives", /恢复执行/.test(dResumed?.text ?? ""), dResumed?.text);
  check("resumed after confirmed adoption retains adopted=true and shows it",
    dResumed?.adopted === "true" && /已采纳/.test(dResumed?.text ?? ""), JSON.stringify(dResumed));
  check("P4 attempt fields survive a later resumed frame that omits them (merge keeps last value)",
    dResumed?.tokensBefore === "26400" && dResumed?.commitStatus === "committed"
    && /上下文 26,400 → 18,100/.test(dResumed?.meta ?? ""), JSON.stringify({ meta: dResumed?.meta, c: dResumed?.commitStatus }));
  check("started → waiting → completed → resumed remains ONE row", (await rowsForId(delayedId)).length === 1,
    `${(await rowsForId(delayedId)).length} rows`);
  await shot("02-completed-resumed.png");

  // ---- 3. fallback: method change + reason, then completion -----------------------------------
  console.log("\n[3] fallback (reason + fallback method)");
  await waitIdle();
  await prompt("[hold:5000][compaction:fallback]");
  const fb = await waitRow((n) => n.id?.startsWith("cmp-fallback-") && n.phase === "fallback", 12000);
  check("fallback row names the fallback method and the reason", fb?.method === "local_summary"
    && /本地摘要/.test(fb?.text ?? "") && /原因：/.test(fb?.text ?? "") && /超时/.test(fb?.text ?? ""), fb?.text);
  check("fallback reason stable code maps to Chinese and is never pasted raw",
    fb?.fallbackReason === "timeout" && fb?.reasonCode === "timeout"
    && !/timeout/i.test(fb?.text ?? "") && !/timeout/i.test(fb?.meta ?? ""), JSON.stringify({ text: fb?.text, meta: fb?.meta }));
  await shot("03-fallback.png");
  const fbId = fb?.id;
  const fbDone = await waitRow((n) => n.id === fbId && n.phase === "completed", 10000);
  check("fallback run completes on the same row (no second row)", (await rowsForId(fbId)).length === 1
    && fbDone?.adopted === "true" && /完成/.test(fbDone?.text ?? ""), fbDone?.text);

  // ---- 4. failed + cancelled: stopped / retained / retry guidance -----------------------------
  console.log("\n[4] failure and cancellation");
  await waitIdle();
  await prompt("[compaction:failed]");
  const failed = await waitRow((n) => n.id?.startsWith("cmp-failed-") && n.phase === "failed", 10000);
  check("failed row says the task stopped, what is retained and how to retry",
    /失败/.test(failed?.text ?? "") && /任务已停止/.test(failed?.text ?? "") && /新输入已保留/.test(failed?.text ?? "")
    && /需要你重试/.test(failed?.text ?? ""), failed?.text);
  await shot("04-failed.png");
  await waitIdle();
  await prompt("[compaction:cancelled]");
  const cancelled = await waitRow((n) => n.id?.startsWith("cmp-cancelled-") && n.phase === "cancelled", 10000);
  check("cancelled row says the task stopped, what is retained and that it is not retryable",
    /取消/.test(cancelled?.text ?? "") && /任务已停止/.test(cancelled?.text ?? "") && /当前回合已保留/.test(cancelled?.text ?? "")
    && /不可重试/.test(cancelled?.text ?? "") && !/模型|上下文窗口/.test(cancelled?.text ?? ""), cancelled?.text);
  check("cancelled is distinct from failure/completion and asks for no manual retry",
    Boolean(cancelled) && !/失败/.test(cancelled?.text ?? "") && !/完成/.test(cancelled?.text ?? "")
    && !/请.*重试|手动重试|请重新发送/.test(cancelled?.text ?? ""), cancelled?.text);
  await shot("05-cancelled.png");

  // ---- 4b. non-retryable failure: no manual retry instruction --------------------------------
  console.log("\n[4b] non-retryable failure");
  await waitIdle();
  await prompt("[compaction:failed_noretry]");
  const failedNoRetry = await waitRow((n) => n.id?.startsWith("cmp-failed_noretry-") && n.phase === "failed", 10000);
  check("failed retryable=false says not retryable and asks for no manual retry",
    /失败/.test(failedNoRetry?.text ?? "") && /任务已停止/.test(failedNoRetry?.text ?? "")
    && /新输入已保留/.test(failedNoRetry?.text ?? "") && /不可重试/.test(failedNoRetry?.text ?? "")
    && !/请.*重试|手动重试|请重新发送/.test(failedNoRetry?.text ?? ""), failedNoRetry?.text);
  await shot("05b-failed-noretry.png");

  // ---- 5. unadopted completion must NOT read as success ----------------------------------------
  console.log("\n[5] unadopted completion is not success");
  await waitIdle();
  await prompt("[compaction:unadopted]");
  const un = await waitRow((n) => n.id?.startsWith("cmp-unadopted-") && n.phase === "completed", 10000);
  check("unadopted completion keeps adopted=false", un?.adopted === "false", JSON.stringify(un));
  check("…and never claims success", Boolean(un) && !/完成|成功|已采纳/.test(un?.text ?? ""), un?.text);
  await shot("06-unadopted.png");

  // ---- 6. duplicates: one row, no repeated notice ----------------------------------------------
  console.log("\n[6] duplicate frames are idempotent");
  await waitIdle();
  await prompt("[compaction:dupe]");
  const dupeStart = await waitRow((n) => n.id?.startsWith("cmp-dupe-"), 10000);
  const dupeId = dupeStart?.id;
  await waitRow((n) => n.id === dupeId && n.phase === "completed", 10000);
  await sleep(1400);
  check("duplicate start / waiting / completed frames stay ONE row", (await rowsForId(dupeId)).length === 1,
    `${(await rowsForId(dupeId)).length} rows`);
  const allNotes = await notes();
  const ids = allNotes.filter((n) => n.id).map((n) => n.id);
  check("every compaction id has exactly one row in the whole transcript",
    ids.every((id) => ids.filter((x) => x === id).length === 1), JSON.stringify(ids));

  // ---- 5b. resumed semantics: adoption only from confirmed completion --------------------------
  console.log("\n[5b] resumed adoption semantics");
  await waitIdle();
  await prompt("[compaction:resumed_unadopted]");
  const resumedAlone = await waitRow((n) => n.id?.startsWith("cmp-resumed_unadopted-") && n.phase === "resumed", 10000);
  check("resumed alone (adopted=false, no prior confirmation) never claims adoption",
    Boolean(resumedAlone) && resumedAlone?.adopted === "false" && /恢复执行/.test(resumedAlone?.text ?? "")
    && !/采纳/.test(resumedAlone?.text ?? ""), JSON.stringify(resumedAlone));
  await waitIdle();
  await prompt("[compaction:resumed_after_adopt]");
  const resumedAdopted = await waitRow((n) => n.id?.startsWith("cmp-resumed_after_adopt-") && n.phase === "resumed", 10000);
  const resumedAdoptedId = resumedAdopted?.id;
  await sleep(800);
  const resumedAdoptedAfter = (await rowsForId(resumedAdoptedId))[0];
  check("confirmed adoption is retained across later resumed frames and still ONE row",
    Boolean(resumedAdoptedAfter) && resumedAdoptedAfter?.adopted === "true"
    && /恢复执行/.test(resumedAdoptedAfter?.text ?? "") && /已采纳/.test(resumedAdoptedAfter?.text ?? "")
    && (await rowsForId(resumedAdoptedId)).length === 1, JSON.stringify(resumedAdoptedAfter));
  await shot("06a-resumed-adoption.png");

  // review r2 #1: a fresh page loading the reconnect snapshot must keep the confirmed adoption
  // that the server already merged onto the resumed row.
  await send("Page.navigate", { url: `${BASE}/?session=${SID}` });
  await sleep(600);
  const resumedReload = await waitRow((n) => n.id === resumedAdoptedId && n.phase === "resumed", 15000);
  check("fresh-page snapshot keeps confirmed adoption on a resumed row (已采纳, one row)",
    Boolean(resumedReload) && resumedReload?.adopted === "true"
    && /恢复执行/.test(resumedReload?.text ?? "") && /已采纳/.test(resumedReload?.text ?? "")
    && (await rowsForId(resumedAdoptedId)).length === 1,
    JSON.stringify(resumedReload));
  await shot("06a2-resumed-reload.png");

  // ---- 6b. stale/replayed frames + reconnect snapshot do not regress the row -------------------
  console.log("\n[6b] stale replay + reconnect snapshot");
  await waitIdle();
  await prompt("[compaction:replay]");
  const replayRow = await waitRow((n) => n.id?.startsWith("cmp-replay-") && n.phase === "completed", 10000);
  const replayId = replayRow?.id;
  const replayText = replayRow?.text;
  const noteCountBeforeStale = (await notes()).length;
  await sleep(1400);
  const replayAfterStale = (await rowsForId(replayId))[0];
  check("stale waiting/started replays never regress the completed row",
    Boolean(replayAfterStale) && replayAfterStale?.phase === "completed" && replayAfterStale?.adopted === "true",
    JSON.stringify(replayAfterStale));
  check("completed elapsed is frozen (copy unchanged after stale replays) and no %",
    replayAfterStale?.text === replayText && !/%/.test(replayAfterStale?.text ?? ""),
    `${replayText} | ${replayAfterStale?.text}`);
  check("stale replays add no repeated status notice", (await notes()).length === noteCountBeforeStale,
    `${noteCountBeforeStale} → ${(await notes()).length}`);
  await shot("06b-stale-replay.png");
  await send("Page.navigate", { url: `${BASE}/?session=${SID}` });
  await sleep(600);
  const replayReload = await waitRow((n) => n.id === replayId && n.phase === "completed", 15000);
  check("reconnect snapshot after stale replays keeps completed/adopted, one row, no %",
    Boolean(replayReload) && replayReload?.adopted === "true" && /完成/.test(replayReload?.text ?? "")
    && !/%/.test(replayReload?.text ?? "") && (await rowsForId(replayId)).length === 1,
    JSON.stringify(replayReload));
  const reloadNotes = await notes();
  const reloadIds = reloadNotes.filter((n) => n.id).map((n) => n.id);
  check("every compaction id has exactly one row after the reconnect snapshot",
    reloadIds.every((id) => reloadIds.filter((x) => x === id).length === 1), JSON.stringify(reloadIds));

  // ---- 6c. same-phase stale/duplicate waiting frames must not regress elapsed or reset the tick --
  console.log("\n[6c] same-phase waiting frames keep the ticking clock monotonic");
  await waitIdle();
  const wcPrompt = await prompt("[compaction:waitchurn]");
  check("waitchurn prompt accepted (fixture precondition)", wcPrompt < 300, `HTTP ${wcPrompt}`);
  const wcStart = await waitRow((n) => n.id?.startsWith("cmp-waitchurn-"), 10000);
  const wcId = wcStart?.id;
  check("waitchurn row appeared (fixture precondition)", Boolean(wcId), JSON.stringify(wcStart));
  const wcSecs = [];
  let wcDone = null;
  const wcDeadline = Date.now() + 15000;
  while (wcId && Date.now() < wcDeadline) {
    const row = (await rowsForId(wcId))[0];
    if (row?.phase === "waiting") {
      const s = secs(row.text);
      if (Number.isFinite(s)) wcSecs.push(s);
    }
    if (row?.phase === "completed") { wcDone = row; break; }
    await sleep(120);
  }
  const wcMax = wcSecs.length ? Math.max(...wcSecs) : 0;
  check("waiting elapsed seconds never decrease across stale/duplicate waiting frames",
    wcSecs.length >= 4 && wcSecs.every((v, i) => i === 0 || v >= wcSecs[i - 1]),
    JSON.stringify(wcSecs.slice(0, 40)));
  check("duplicate waiting frames keep ticking and finish on ONE adopted row",
    wcMax >= 3 && Boolean(wcDone) && wcDone?.adopted === "true"
    && Boolean(wcId) && (await rowsForId(wcId)).length === 1,
    `max=${wcMax}s ${JSON.stringify(wcDone)}`);
  await shot("06c-waitchurn.png");

  // ---- 7. reconnect during a wait: one row, no duplicate notice --------------------------------
  console.log("\n[7] reconnect during a wait");
  await waitIdle();
  const rcPrompt = await prompt("[hold:4000][compaction:reconnect]");
  check("reconnect prompt accepted (fixture precondition)", rcPrompt < 300, `HTTP ${rcPrompt}`);
  const rc = await waitRow((n) => n.id?.startsWith("cmp-reconnect-") && n.phase === "waiting", 12000);
  const rcId = rc?.id;
  check("reconnect wait row is visible with elapsed time before reload", Boolean(rc) && /已等待/.test(rc?.text ?? ""), rc?.text);
  await send("Page.navigate", { url: `${BASE}/?session=${SID}` });
  await sleep(600);
  const rcAfter = await waitRow((n) => n.id === rcId, 15000);
  check("after reload the SAME compaction status is re-sent (one row)", Boolean(rcAfter) && rcAfter?.phase === "waiting"
    && (await rowsForId(rcId)).length === 1, JSON.stringify(rcAfter));
  check("…with elapsed time still shown and no percentage", /已等待/.test(rcAfter?.text ?? "") && !/%/.test(rcAfter?.text ?? ""), rcAfter?.text);
  await sleep(1500);
  const afterAll = await notes();
  const afterIds = afterAll.filter((n) => n.id).map((n) => n.id);
  check("replayed snapshot/frames did not duplicate any status row",
    afterIds.every((id) => afterIds.filter((x) => x === id).length === 1),
    JSON.stringify(afterIds));
  check("legacy persisted compaction history survives the reload too",
    afterAll.some((n) => n.kind === "compaction" && !n.id && /Compacting context|compaction complete/i.test(n.text)),
    JSON.stringify(afterAll.map((n) => ({ kind: n.kind, text: n.text }))));
  await shot("07-reconnect-during-wait.png");

  // no horizontal overflow on any status row
  check("no status row overflows horizontally", afterAll.every((n) => n.of <= 1),
    JSON.stringify(afterAll.map((n) => n.of)));
} catch (e) {
  console.log(`\nERROR ${e.message}`);
  fail++;
} finally {
  try { await api(`/api/sessions/${SID}`, { method: "DELETE" }); } catch { /* ignore */ }
  try { ws.close(); } catch { /* ignore */ }
  try { await fetch(`${CDP}/json/close/${tabId}`); } catch { /* ignore */ }
  shutdown();
  await sleep(300);
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(WORK, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

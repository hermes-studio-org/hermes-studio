/**
 * Issue #192 §7 — the 8-row × 4-entry "Chinese copy + colours" rendering matrix, in a REAL browser.
 *
 * Rows (the eight states in the review comment):
 *   started · waiting · fallback · completed+adopted · completed+unadopted · resumed ·
 *   failed/cancelled · free text only (no structured object)
 *
 * Entry columns model the runtime trigger entries through the mock agent:
 *   turn_start  = status frames on a normal turn (start-of-turn threshold)
 *   post_tool   = status frames emitted AFTER a tool_call/tool_call_update pair
 *   pre_api     = status frames emitted before the assistant reply (send gate / pre-API)
 *   manual      = `/compress` manual invocation
 *
 * Each cell gets a real computed-colour DOM assertion, attributes assertion, copy assertion and a
 * clipped real-browser screenshot. The hard rules from the comment are asserted for every cell:
 *   · Chinese comes from Studio's structured sentence; only free text falls back to English;
 *   · green is ONLY for completed+adopted (unadopted / resumed / waiting / legacy never green);
 *   · the runtime's `data-kind="compaction"` is never confused with the legacy `compacted` rule;
 *   · `fallbackReason` stable codes never appear raw in visible copy;
 *   · P4 attempt fields surface as Chinese metadata and survive later frames that omit them;
 *   · no copy contains `%`.
 *
 * Self-contained: own port, data dir, HOME and CDP tab. Screenshots + JSON land in
 * ~/.hermes/cache/scratch/compaction-matrix/.
 *
 *   CDP=http://127.0.0.1:9223 node scripts/qa/compaction-matrix-sweep.mjs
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
const SHOTS = path.join(scratchRoot, "compaction-matrix");
mkdirSync(SHOTS, { recursive: true });
const DATA = mkdtempSync(path.join(scratchRoot, "compaction-matrix-data-"));
const HOME = mkdtempSync(path.join(scratchRoot, "compaction-matrix-home-"));
const WORK = mkdtempSync(path.join(scratchRoot, "compaction-matrix-ws-"));

console.log(`== #192 compaction rendering matrix @ ${BASE} ==`);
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

const ENTRIES = [
  { key: "turn_start", label: "回合开始阈值", prompt: (s) => `[compaction:${s}@turn_start]` },
  { key: "post_tool", label: "工具后", prompt: (s) => `[compaction:${s}@post_tool]` },
  { key: "pre_api", label: "发送前", prompt: (s) => `[compaction:${s}@pre_api]` },
  { key: "manual", label: "手动", prompt: (s) => `/compress [compaction:${s}@manual]` },
];
const STATES = [
  {
    key: "started", row: "started", scenario: "m_started", phase: "started", method: "native_checkpoint",
    adopted: "false", palette: "started", text: [/已开始/, /原生 checkpoint/],
  },
  {
    key: "waiting", row: "waiting", scenario: "m_waiting", phase: "waiting", method: "native_checkpoint",
    adopted: "false", palette: "waiting", text: [/已等待 \d+ 秒/, /原生 checkpoint/],
  },
  {
    key: "fallback", row: "fallback", scenario: "m_fallback", phase: "fallback", method: "local_summary",
    adopted: "false", palette: "fallback", fallbackReason: "timeout",
    text: [/已回退到本地摘要/, /原因：原生压缩超时/], forbidText: [/timeout/i],
    meta: [/已中止/, /压缩超时/, /openai-api\/gpt-6-luna/],
  },
  {
    key: "adopted", row: "completed_adopted", scenario: "m_adopted", phase: "completed", method: "native_inline",
    adopted: "true", palette: "adopted", text: [/完成并已采纳/, /总耗时/],
    meta: [/来源：原生内联/, /已提交/, /上下文 12,400 → 9,100/, /阈值 23,120/, /窗口 272,000/, /摘要 1.2 秒/, /排队 300 毫秒/],
    attrs: { outcome: "adopted", resultKind: "native_inline", commitStatus: "committed", reasonCode: "committed", tokensBefore: "12400", tokensAfter: "9100" },
  },
  {
    key: "unadopted", row: "completed_unadopted", scenario: "m_unadopted", phase: "completed", method: "local_summary",
    adopted: "false", palette: "unadopted", text: [/未被采纳/, /上下文未变化/], forbidText: [/已采纳/, /成功/],
    meta: [/已跳过/, /压缩没有进展/, /4,200 → 4,200/],
    attrs: { outcome: "skipped", commitStatus: "skipped", reasonCode: "no_progress", tokensBefore: "4200", tokensAfter: "4200" },
  },
  {
    key: "resumed", row: "resumed", scenario: "m_resumed", phase: "resumed", method: "native_checkpoint",
    adopted: "true", palette: "resumed", text: [/恢复执行/, /已采纳/],
    meta: [/来源：原生检查点/, /已提交/, /上下文 26,400 → 18,100/],
    attrs: { outcome: "adopted", resultKind: "native_checkpoint", commitStatus: "committed", tokensBefore: "26400", tokensAfter: "18100" },
  },
  {
    key: "failed", row: "cancelled_failed", scenario: "m_failed", phase: "failed", method: "native_checkpoint",
    adopted: "false", palette: "failed", text: [/压缩失败/, /任务已停止/, /新输入已保留/, /需要你重试/],
    meta: [/结局：已失败/, /提交失败/, /压缩超时/],
    attrs: { commitStatus: "failed", failureClass: "timeout", reasonCode: "timeout", outcome: "failed", resultKind: "none" },
  },
  {
    key: "cancelled", row: "cancelled_failed", scenario: "m_cancelled", phase: "cancelled", method: "local_summary",
    adopted: "false", palette: "failed", text: [/压缩已取消/, /任务已停止/, /当前回合已保留/, /不可重试/],
    forbidText: [/失败/, /完成/, /请.*重试|手动重试|请重新发送/],
    meta: [/结局：已取消/, /已中止/, /提交被取消/],
    attrs: { commitStatus: "aborted", failureClass: "commit_fence_cancelled", outcome: "cancelled", resultKind: "none" },
  },
  {
    key: "wait_timeout", row: "cancelled_failed", scenario: "m_wait_timeout", phase: "cancelled", method: "native_checkpoint",
    adopted: "false", palette: "failed", text: [/等待压缩超时/, /新消息已保存/, /可稍后手动重试/],
    forbidText: [/不可重试/, /wait_timeout/, /Compression wait/],
    meta: [/结局：已取消/],
    attrs: { fallbackReason: "wait_timeout", outcome: "cancelled", resultKind: "none" },
  },
  {
    key: "stale", row: "cancelled_failed", scenario: "m_stale", phase: "cancelled", method: "prepared_summary",
    adopted: "false", palette: "failed", text: [/压缩已取消/, /新输入已保留/],
    forbidText: [/\bstale\b/],
    meta: [/来源：过期结果/, /结局：已取消/, /已中止/, /压缩结果已过期/],
    attrs: { fallbackReason: "stale", outcome: "cancelled", resultKind: "stale", commitStatus: "aborted", failureClass: "snapshot_stale" },
  },
  {
    key: "legacy", row: "free_text", legacy: true, palette: "legacy",
    text: [/Compacting context/], forbidText: [/已开始|等待|回退|完成|失败|取消/],
  },
];

const madeSessions = {};
for (const entry of ENTRIES) {
  const made = await api("/api/sessions", {
    method: "POST", body: JSON.stringify({ backend: "mock", cwd: WORK, title: `192-matrix-${entry.key}` }),
  });
  const sid = made.body?.id;
  check(`created mock session for ${entry.key} (${entry.label})`, Boolean(sid), JSON.stringify(made.body).slice(0, 90));
  madeSessions[entry.key] = sid;
  for (let i = 0; i < 150; i++) {
    const list = (await api("/api/sessions")).body ?? {};
    const row = [...(list.live ?? []), ...(list.cold ?? [])].find((s) => s.id === sid);
    if (row?.status === "ready") break;
    await sleep(200);
  }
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
await send("Page.enable"); await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });

const notes = () => ev(`JSON.stringify([...document.querySelectorAll('.stream-inner .status-note')]
  .filter((e) => e.dataset.kind !== 'usage' && !e.classList.contains('turn-usage')).map((e) => ({
    id: e.dataset.compactionId || null,
    kind: e.dataset.kind || '',
    phase: e.dataset.phase || null,
    method: e.dataset.method || null,
    adopted: e.dataset.adopted || null,
    turnId: e.dataset.turnId || null,
    outcome: e.dataset.outcome || null,
    resultKind: e.dataset.resultKind || null,
    fallbackExplanation: e.dataset.fallbackExplanation || null,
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
    color: getComputedStyle(e).color,
    borderColor: getComputedStyle(e).borderLeftColor,
    of: e.scrollWidth - e.clientWidth,
  })))`).then(JSON.parse);
const paletteExpr = `(() => {
  const specs = {
    started: ["var(--text-dim)", "var(--line)"],
    waiting: ["var(--accent-text, var(--accent, #4aacdf))", "var(--accent, #4aacdf)"],
    fallback: ["var(--warn, #c07a12)", "var(--warn, #c07a12)"],
    adopted: ["var(--ok, #3f8f5f)", "var(--ok, #3f8f5f)"],
    unadopted: ["var(--text-dim)", "var(--line)"],
    resumed: ["var(--thought, #8f7bd7)", "var(--thought, #8f7bd7)"],
    failed: ["var(--warn, #c07a12)", "var(--warn, #c07a12)"],
    legacy: ["var(--text-dim)", "var(--line)"],
  };
  const out = {};
  for (const [k, [c, b]] of Object.entries(specs)) {
    const d = document.createElement("span");
    d.style.color = c; d.style.borderLeftColor = b;
    document.body.append(d);
    const cs = getComputedStyle(d);
    out[k] = { color: cs.color, border: cs.borderLeftColor };
    d.remove();
  }
  return out;
})()`;
let palette = null;
let SID = null;
const prompt = (text) => ev(`fetch('/api/sessions/${SID}/prompt',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({text:${JSON.stringify(text)}})}).then(r=>r.status)`);
const waitIdle = async () => {
  for (let i = 0; i < 150; i++) {
    const r = await api("/api/sessions");
    const row = [...(r.body?.live ?? []), ...(r.body?.cold ?? [])].find((s) => s.id === SID);
    if (!row || row.status !== "running") return;
    await sleep(150);
  }
};
const lockOnSession = async () => {
  await send("Page.navigate", { url: `${BASE}/?session=${SID}` });
  await sleep(2000);
  if (!(await ev(`Boolean(document.querySelector('textarea'))`))) {
    const lr = await ev(`fetch('/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({username:'admin',password:'123456'})}).then(r=>r.status)`);
    console.log(`   (login: ${lr})`);
    await send("Page.reload", { ignoreCache: false });
    await sleep(2400);
  }
  await waitFor(`Boolean(document.querySelector('.stream-inner'))`, 12000);
};

const results = [];
for (const entry of ENTRIES) {
  SID = madeSessions[entry.key];
  await lockOnSession();
  if (!palette) palette = await ev(paletteExpr);
  console.log(`\n== entry ${entry.key} (${entry.label}) — session ${SID} ==`);
  for (const state of STATES) {
    const before = await notes();
    const beforeLegacy = before.filter((n) => n.kind === "compaction" && !n.id && /Compacting context/.test(n.text)).length;
    const text = state.legacy
      ? (entry.key === "manual" ? "/compress [status:compacting]" : "[status:compacting]")
      : entry.prompt(state.scenario);
    const ps = await prompt(text);
    if (ps !== 202 && ps !== 200) check(`${entry.key}/${state.key} prompt accepted`, false, `HTTP ${ps}`);

    let row = null;
    const wantedPrefix = state.scenario ? `cmp-${state.scenario}-${entry.key}-` : null;
    if (state.legacy) {
      const until = Date.now() + 12000;
      for (;;) {
        const leg = (await notes()).filter((n) => n.kind === "compaction" && !n.id && /Compacting context/.test(n.text));
        if (leg.length > beforeLegacy) { row = leg[leg.length - 1]; break; }
        if (Date.now() > until) break;
        await sleep(120);
      }
    } else {
      const until = Date.now() + 12000;
      for (;;) {
        const hit = (await notes()).find((n) => n.id?.startsWith(wantedPrefix) && n.phase === state.phase);
        if (hit) { row = hit; break; }
        if (Date.now() > until) break;
        await sleep(120);
      }
    }
    await waitIdle();
    await sleep(220);
    const all = await notes();
    const current = state.legacy
      ? [...all].reverse().find((n) => n.kind === "compaction" && !n.id && /Compacting context/.test(n.text))
      : all.find((n) => n.id === row?.id);
    const label = `${entry.key}/${state.key}`;
    const fail = [];
    if (!current) {
      fail.push("row not rendered");
    } else {
      if (!current.text || !state.text.every((r) => r.test(current.text))) fail.push(`copy mismatch: ${JSON.stringify(current.text)}`);
      if (state.forbidText?.some((r) => r.test(current.text))) fail.push(`forbidden copy present: ${JSON.stringify(current.text)}`);
      if (/%/.test(current.text) || /%/.test(current.meta)) fail.push("percentage in copy/meta");
      if (state.meta && !state.meta.every((r) => r.test(current.meta))) fail.push(`meta mismatch: ${JSON.stringify(current.meta)}`);
      const pal = palette[state.palette];
      if (current.color !== pal.color) fail.push(`copy colour ${current.color} != ${state.palette} ${pal.color}`);
      if (current.borderColor !== pal.border) fail.push(`border colour ${current.borderColor} != ${state.palette} ${pal.border}`);
      if (state.palette !== "adopted" && current.color === palette.adopted.color) fail.push("non-adopted row is green");
      if (current.of > 1) fail.push(`row overflow ${current.of}px`);
      if (state.legacy) {
        if (current.id) fail.push("legacy row unexpectedly has compaction id");
        if (current.phase) fail.push("legacy row has structured phase");
        if (current.kind !== "compaction") fail.push(`legacy kind=${current.kind}`);
      } else {
        if (current.kind !== "compaction") fail.push(`structured kind=${current.kind} (must match runtime 'compaction')`);
        if (current.phase !== state.phase) fail.push(`phase=${current.phase} wanted ${state.phase}`);
        if (current.method !== state.method) fail.push(`method=${current.method} wanted ${state.method}`);
        if (current.adopted !== state.adopted) fail.push(`adopted=${current.adopted} wanted ${state.adopted}`);
        if (!current.turnId || !current.turnId.startsWith(`turn-${entry.key}-`)) fail.push(`turnId=${current.turnId} (G6 turn binding missing)`);
        if (state.fallbackReason && current.fallbackReason !== state.fallbackReason) fail.push(`fallbackReason=${current.fallbackReason}`);
        for (const [k, v] of Object.entries(state.attrs ?? {})) {
          if (current[k] !== v) fail.push(`${k}=${current[k]} wanted ${v}`);
        }
      }
    }
    check(`cell ${label} (${entry.label} · ${state.row})`, fail.length === 0, fail.join("; ") || `${current.color} · ${current.text.slice(0, 44)}`);

    // clipped screenshot of this exact row (real rendered pixels)
    let shotFile = null;
    try {
      const rect = await ev(`(() => {
        const els = [...document.querySelectorAll('.stream-inner .status-note')];
        const want = ${JSON.stringify(state.legacy ? null : row?.id)};
        const el = want ? els.find((e) => e.dataset.compactionId === want)
          : [...els].reverse().find((e) => e.dataset.kind === 'compaction' && !e.dataset.compactionId && /Compacting context/.test(e.textContent || ''));
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.left + window.scrollX - 8, y: r.top + window.scrollY - 8, width: r.width + 16, height: r.height + 16 };
      })()`);
      if (rect) {
        await sleep(180);
        const shot = await send("Page.captureScreenshot", {
          format: "png", captureBeyondViewport: true,
          clip: { x: Math.max(0, rect.x), y: Math.max(0, rect.y), width: rect.width, height: rect.height, scale: 2 },
        });
        shotFile = path.join(SHOTS, `${entry.key}--${state.key}.png`);
        writeFileSync(shotFile, Buffer.from(shot.data, "base64"));
      }
    } catch (e) {
      check(`screenshot ${label}`, false, String(e));
    }
    results.push({
      entry: entry.key, entryLabel: entry.label, row: state.row, state: state.key,
      ok: fail.length === 0, failures: fail, shot: shotFile, dom: current ?? null,
    });
  }
}

const outFile = path.join(SHOTS, "matrix-results.json");
writeFileSync(outFile, JSON.stringify({
  generatedAt: new Date().toISOString(), base: BASE,
  entries: ENTRIES, states: STATES.map((s) => ({ key: s.key, row: s.row, legacy: Boolean(s.legacy) })),
  palette, results,
}, null, 2));
console.log(`\n${pass} passed, ${fail} failed`);
console.log(`DOM + screenshots: ${outFile}`);
console.log(`screenshots: ${SHOTS}`);
try { await send("Target.closeTarget", { targetId: tabId }); } catch { /* best effort */ }
await new Promise((r) => ws.onclose = r);
shutdown();
process.exit(fail ? 1 : 0);

// 通话页「说完了」的发送必须带回执兜底 —— 真浏览器 red/green 契约（issue: call mode lost utterance）。
//
// 形状（操作者 2026-12-05 报）：页面挂久 → socket 半开（readyState 仍 OPEN，但帧写进去没人收）。
// 普通会话页有 pid + 8s watchdog + `unsure` 队列行；通话页曾用裸 `cockpit.send`，帧丢了、界面也不提示。
//
// 本 sweep 复刻「半开 socket」：把 `WebSocket.prototype.send` 里的 `t:"prompt"` 帧吞掉、socket 保持活着。
// 这条路径正是 send-ack-page.mjs 用的那一种。区别是这里走**通话页**的真实按钮：
//   · 开始时「开始说话」→ manualStart；再点「结束」→ manualStop → sendHeard；
//   · 识别文本用 `window.__asDictation` 覆盖（headless 无麦克风，无法真采音；这是唯一诚实的注入点）。
//
// 期望（修复后）：
//   1. 帧确实被吞（探针自证）；
//   2. 8s 回执超时后，通话页出现「未送达」条（.call-unsent）并带重发按钮；
//   3. 松手后 socket 恢复，点重发 → 消息出现在 transcript，提示条消失，服务端只有一份。
//
//   node scripts/qa/call-send-ack.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CDP = process.env.CDP ?? "http://127.0.0.1:9223";
const PORT = Number(process.env.PORT ?? 8932);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const killGroup = (t) => { const pid = typeof t === "number" ? t : t?.pid; if (!pid) return; try { process.kill(-pid, "SIGKILL"); } catch { try { killGroup(pid); } catch {} } };

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`); };

const dataDir = mkdtempSync(path.join(tmpdir(), "callack-data-"));
const emptyHome = mkdtempSync(path.join(tmpdir(), "callack-home-"));
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  cwd: ROOT, detached: true,
  env: { ...process.env, NODE_ENV: "development", HOME: emptyHome, HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: dataDir },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += String(d); });
proc.stderr.on("data", (d) => { log += String(d); });
process.on("exit", () => killGroup(proc.pid));

let tab = null, ws = null;
try {
  let up = false;
  for (let i = 0; i < 120; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) { up = true; break; } } catch {} await sleep(150); }
  if (!up) throw new Error(`server never came up:\n${log.slice(-1200)}`);

  tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
  ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const waiting = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && waiting.has(m.id)) { const x = waiting.get(m.id); waiting.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); } };
  const send = (method, params = {}, to = 30000) => new Promise((res, rej) => {
    const mid = ++id; const timer = setTimeout(() => { waiting.delete(mid); rej(new Error("TIMEOUT " + method)); }, to);
    waiting.set(mid, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const ev = async (expr, to = 60000) => {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, to);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval failed");
    return r.result.value;
  };
  const waitFor = async (expr, ms = 15000) => { const until = Date.now() + ms; while (Date.now() < until) { if (await ev(expr).catch(() => 0)) return true; await sleep(200); } return false; };
  await send("Page.enable"); await send("Runtime.enable");
  await sleep(2400);

  const login = await ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'admin',password:'123456'})}).then(r=>r.status)`);
  if (login !== 200) throw new Error(`QA login ${login} — wrong instance? HERMES_STUDIO_DATA=${dataDir}`);
  const api = async (p, init = {}) => ev(`(async()=>{const r=await fetch(${JSON.stringify(p)},${JSON.stringify({ headers: { "content-type": "application/json" }, ...init })});const t=await r.text();try{return{status:r.status,body:JSON.parse(t)}}catch{return{status:r.status,body:t}}})()`);
  const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "call-send-ack probe" }) });
  const sid = created.body?.id;
  if (!sid) throw new Error(`session create failed: ${JSON.stringify(created).slice(0, 300)}`);
  await api(`/api/sessions/${sid}/resume`, { method: "POST" }).catch(() => {});
  await ev(`location.href = ${JSON.stringify(BASE)} + '/?session=' + ${JSON.stringify(sid)}`);
  const booted = await waitFor(`document.querySelector('button[aria-label="开始语音通话"]') ? 1 : 0`, 25000);
  check("chat page booted with the call button", booted);
  if (!booted) throw new Error("call button never appeared");

  // 吞掉 prompt 帧，socket 保持 OPEN（半开形状）
  await ev(`(() => {
    window.__swallowed = 0; window.__drop = [];
    window.__origSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      try { const m = JSON.parse(data); if (m && m.t === 'prompt') { window.__swallowed++; (window.__drop = window.__drop || []).push({ pid: m.pid ?? null, hasPid: 'pid' in m, steer: m.steer === true, text: String(m.text).slice(0,40) }); return; } } catch (e) {}
      return window.__origSend.call(this, data);
    }; return 1;
  })()`);

  await ev(`document.querySelector('button[aria-label="开始语音通话"]').click(), 1`);
  check("call overlay opened", await waitFor(`document.querySelector('.call-mode') ? 1 : 0`, 12000));

  // 地板按钮（开始说话 / 说完了）只在字幕视图（.call-cc）里；stage 视图只有 orb + mute/hangup。
  await ev(`(()=>{ if (document.querySelector('.call-floor')) return true; const b=document.querySelector('.call-cc-btn'); if(b){b.click();return true} return false})()`);
  await waitFor(`document.querySelector('.call-cc') ? 1 : 0`, 8000);

  // headless 没有麦克风：把 dictation 的启动/取消/快照替换成可控桩，注入识别文本。
  // 这是唯一不伪造产品逻辑的注入点（同 __asDictation 的既有 QA 钩子）。
  await ev(`(() => {
    const d = window.__asDictation; if (!d) return 'NO_HOOK';
    d.start = async () => true;
    d.stop = () => {};
    d.cancel = () => {};
    d.setRelay = () => {};
    d.resetText = () => {};
    // 必须返回同一个对象引用：useSyncExternalStore 要求 getSnapshot 缓存，否则无限重渲染
    window.__fakeDict = { status: 'listening', text: '通话发送探针', interim: '', error: '', engine: 'stream', seconds: 0, owner: 'call' };
    d.getSnapshot = () => window.__fakeDict;
    return 1;
  })()`);

  const startBtn = `(()=>{const b=[...document.querySelectorAll('.call-floor')].find(x=>x.getAttribute('aria-label')==='开始说话'); if(!b) return false; b.click(); return true})()`;
  console.log("DIAG phase=", await ev(`document.querySelector('.call-mode')?.dataset.phase`),
    "floors=", await ev(`JSON.stringify([...document.querySelectorAll('.call-floor')].map(b=>b.getAttribute('aria-label')))`),
    "modes=", await ev(`JSON.stringify([...document.querySelectorAll('.call-mode-btn')].map(b=>b.textContent.trim()+':'+b.getAttribute('aria-pressed')))`));
  // 默认按键打断模式：左键「开始说话」→ manualStart；再点「结束」→ manualStop → sendHeard
  const started = await ev(startBtn);
  await sleep(500);
  const doneBtn = `(()=>{const b=[...document.querySelectorAll('.call-floor')].find(x=>x.getAttribute('aria-label')==='结束'); if(!b) return 'NO_DONE'; b.click(); return 'DONE'})()`;
  const ended = await ev(doneBtn);
  check("the floor button started and the '结束' step fired", started === true && ended === "DONE", `started=${started} ended=${ended}`);

  await sleep(800);
  check("the probe really swallowed the prompt frame (half-open socket)", (await ev("window.__swallowed")) >= 1, `swallowed=${await ev("window.__swallowed")} drop=${await ev("JSON.stringify(window.__drop)")}`);
  // 核心主张有两条，任何一条回退都必须转红：帧带 pid（有回执）且 steer 保留（抢话/插话语义）。
  const drop0 = JSON.parse((await ev("JSON.stringify(window.__drop)")) || "[]")[0] ?? {};
  check("the swallowed frame carries a pid (so the watchdog can judge it)", drop0.hasPid === true, JSON.stringify(drop0));
  check("…and steer:true (the call still takes the floor — 0.55.0 steers into the running turn)", drop0.steer === true, JSON.stringify(drop0));
  // 发送那一刻就落盘：页面在这 8s 里被回收/崩溃，这句话也不能消失（0–8s 的持久化窗口）。
  check("the sentence is persisted BEFORE the ack timeout (survives a discarded page)",
    await ev(`(()=>{try{const r=JSON.parse(localStorage.getItem('hermes-studio.queue.${sid}')||'[]'); return r.some(x=>String(x.text||'').includes('通话发送探针'))}catch{return false}})()`));

  // 8s 回执超时：未送达提示必须出现在通话页
  const bar = await waitFor(`document.querySelector('.call-unsent') ? 1 : 0`, 14000);
  check("after the ack timeout the call shows a 未送达 bar (not silence)", bar,
    bar ? "" : `no .call-unsent; path=${await ev("location.pathname")} call=${await ev("document.querySelectorAll('.call-mode').length")} ready=${await ev("document.readyState")} q=${await ev("JSON.stringify((window.__asDictation&&window.__asDictation.getSnapshot&&window.__asDictation.getSnapshot().text)||null)")}`);
  if (bar) {
    check("the bar names the operator's own words", await ev(`(document.querySelector('.call-unsent')?.textContent||'').includes('通话发送探针')`));
    check("the bar marks it as 未发送 (ack timeout), not a plain queue row", await ev(`document.querySelector('.call-unsent')?.getAttribute('data-unsure') === 'true'`));
    check("the bar offers a retry button", await ev(`Boolean(document.querySelector('.call-unsent-retry'))`));
    const layout = await ev(`(() => {
      const m = document.querySelector('.call-mode');
      const a = document.querySelector('.call-unsent');
      const h = document.querySelector('.call-cc-head');
      if (!a || !h) return 'null';
      const ar = a.getBoundingClientRect(), hr = h.getBoundingClientRect();
      return JSON.stringify({ pad: getComputedStyle(m).paddingTop, caption: m.getAttribute('data-caption'),
        unsent: m.getAttribute('data-unsent'), aTop: ar.top, aBottom: ar.bottom, hTop: hr.top });
    })()`);
    check("the bar does NOT cover the caption toolbar (阶段/打断方式 must stay clickable)",
      (() => { try { const l = JSON.parse(layout); return Boolean(l && l.aBottom <= l.hTop + 1); } catch { return false; } })(), String(layout));
    check("it was NOT auto-resent into the still-dead socket", (await ev("window.__swallowed")) === 1, `swallowed=${await ev("window.__swallowed")}`);

    // 第二次也砸进死 socket：点下去先进「发送中」（提示条让位），超时后必须只把**这一行**改回未发送。
    await ev(`(document.querySelector('.call-unsent-retry').click(), 1)`);
    const leftWhileSending = await waitFor(`document.querySelector('.call-unsent') ? 0 : 1`, 6000);
    check("the bar steps aside while the retry is in flight", leftWhileSending,
      `bar=${await ev(`document.querySelector('.call-unsent')?.outerHTML?.slice(0,200) || 'none'`)}`);
    const cameBack = await waitFor(
      `(()=>{const b=document.querySelector('.call-unsent'); return b && b.getAttribute('data-unsure')==='true' && document.querySelector('.call-unsent-retry') ? 1 : 0})()`, 14000);
    check("a retry that ALSO dies comes back as 未发送 with a retry button", cameBack,
      cameBack ? "" : `bar=${await ev(`document.querySelector('.call-unsent')?.outerHTML?.slice(0,240) || 'none'`)} swallowed=${await ev("window.__swallowed")}`);
    check("…and it is still ONE row (no duplicate copy of the same sentence)", (await ev(`document.querySelector('.call-unsent')?.getAttribute('data-count')`)) === "1",
      `count=${await ev(`document.querySelector('.call-unsent')?.getAttribute('data-count')`)}`);

    // 离线重发（socket 不是 OPEN）：不能复制出第二行，也不能把占场标记漏在那儿（否则整条队列永久卡住）。
    await ev(`(()=>{const w=window.__cockpit.ws; if(!w) return 0; Object.defineProperty(w,'readyState',{configurable:true,get:()=>3}); return 1})()`);
    await ev(`(document.querySelector('.call-unsent-retry').click(), 1)`);
    await sleep(1500);
    const offlineRows = await ev(`JSON.parse(localStorage.getItem('hermes-studio.queue.${sid}')||'[]').length`);
    check("an offline retry does not duplicate the queue row", offlineRows === 1, `rows=${offlineRows}`);
    check("…and the bar keeps it as a plain queued row (still actionable)",
      (await ev(`document.querySelector('.call-unsent')?.getAttribute('data-unsure')`)) === "false",
      `bar=${await ev(`document.querySelector('.call-unsent')?.outerHTML?.slice(0,200) || 'none'`)}`);
    await ev(`(()=>{const w=window.__cockpit.ws; if(w) delete w.readyState; return 1})()`);
    // 恢复 socket，再点重发 → 消息落地，且服务端只有一份
    await ev(`(WebSocket.prototype.send = window.__origSend, 1)`);
    await ev(`(document.querySelector('.call-unsent-retry').click(), 1)`);
    const landed = await waitFor(`[...document.querySelectorAll('.msg, .msg-user, .bubble')].some((e)=>e.textContent.includes('通话发送探针')) ? 1 : 0`, 14000);
    check("retry on a live socket really sends it", landed);
    // 落盘比 UI 晚一拍：轮询服务端到真的看到那一行，别用固定 sleep 赌调度。
    let msgs;
    for (let i = 0; i < 24; i++) {
      msgs = await api(`/api/sessions/${sid}/messages`);
      const r = msgs.body?.messages ?? msgs.body ?? [];
      const h = Array.isArray(r) ? r.filter((m) => m.kind === "user" && JSON.stringify(m).includes("通话发送探针")) : [];
      if (h.length >= 1) break;
      await sleep(250);
    }
    check("the 未送达 bar disappears once delivered", !(await ev(`document.querySelector('.call-unsent') ? 1 : 0`)));
    const rows = msgs?.body?.messages ?? msgs?.body ?? [];
    const hits = Array.isArray(rows) ? rows.filter((m) => m.kind === "user" && JSON.stringify(m).includes("通话发送探针")) : [];
    check("the server holds exactly one copy", hits.length === 1, `copies=${hits.length} sid=${sid}`);
  }
} catch (e) {
  fail++;
  console.log(`FAIL  harness error: ${e?.message ?? e}`);
  console.log(`SERVER_LOG_TAIL ${log.slice(-800)}`);
} finally {
  if (tab) await fetch(`${CDP}/json/close/${tab.id}`).catch(() => {});
  if (ws) ws.close();
  killGroup(proc.pid);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(emptyHome, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

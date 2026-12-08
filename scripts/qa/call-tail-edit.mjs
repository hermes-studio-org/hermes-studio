// 通话页两项契约（真浏览器 red/green）：
//  1. 五处发送点必须把定稿+interim 尾巴一起发出（点结束时尾巴不能丢）；
//  2. 按键打断模式、收音中右格从「按住说话」变「改一改再发」：点它停麦、摊开可编辑区，
//     改完点发送才发，取消不发；未收音时右格仍是「按住说话」，别的模式不受影响。
// headless 无麦克风，识别文本用 window.__asDictation 桩注入（唯一诚实注入点）。
//   node scripts/qa/call-tail-edit.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CDP = process.env.CDP ?? "http://127.0.0.1:9223";
const PORT = Number(process.env.PORT ?? 8934);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const killGroup = (t) => { const pid = typeof t === "number" ? t : t?.pid; if (!pid) return; try { process.kill(-pid, "SIGKILL"); } catch { try { killGroup(pid); } catch {} } };

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`); };

const dataDir = mkdtempSync(path.join(tmpdir(), "calltail-data-"));
const emptyHome = mkdtempSync(path.join(tmpdir(), "calltail-home-"));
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
  const ev = async (expr, to = 30000) => {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, to);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval failed");
    return r.result.value;
  };
  const waitFor = async (expr, ms = 15000) => { const until = Date.now() + ms; while (Date.now() < until) { if (await ev(expr).catch(() => 0)) return true; await sleep(180); } return false; };
  await send("Page.enable"); await send("Runtime.enable");
  await sleep(2200);

  const login = await ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'admin',password:'123456'})}).then(r=>r.status)`);
  if (login !== 200) throw new Error(`QA login ${login}`);
  const api = async (p, init = {}) => ev(`(async()=>{const r=await fetch(${JSON.stringify(p)},${JSON.stringify({ headers: { "content-type": "application/json" }, ...init })});const t=await r.text();try{return{status:r.status,body:JSON.parse(t)}}catch{return{status:r.status,body:t}}})()`);
  const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "call tail edit probe" }) });
  const sid = created.body?.id;
  if (!sid) throw new Error(`session create failed: ${JSON.stringify(created).slice(0, 300)}`);
  await api(`/api/sessions/${sid}/resume`, { method: "POST" }).catch(() => {});
  await ev(`location.href = ${JSON.stringify(BASE)} + '/?session=' + ${JSON.stringify(sid)}`);
  if (!(await waitFor(`document.querySelector('button[aria-label="开始语音通话"]') ? 1 : 0`, 25000))) throw new Error("chat page never booted");

  // 记录真正写进 socket 的 prompt 帧（不吞，让 ack 正常回来）
  await ev(`(() => { window.__sent = []; window.__origSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) { try { const m = JSON.parse(data); if (m && m.t === 'prompt') window.__sent.push({ text: String(m.text), interrupt: m.interrupt === true }); } catch (e) {} return window.__origSend.call(this, data); };
    return 1; })()`);
  await ev(`(document.querySelector('button[aria-label="开始语音通话"]').click(), 1)`);
  if (!(await waitFor(`document.querySelector('.call-mode') ? 1 : 0`, 12000))) throw new Error("call overlay never opened");
  // 通话默认已进字幕视图；只有不在字幕里时才点那个开关，别把它关掉。
  await ev(`(()=>{if(document.querySelector('.call-cc')) return 1; const b=document.querySelector('.call-cc-btn'); if(b) b.click(); return 1})()`);
  await waitFor(`document.querySelector('.call-cc') ? 1 : 0`, 8000);

  // 桩：headless 无麦克风。cancel 计数证明「改一改再发」先收了麦克风。
  await ev(`(() => { const d = window.__asDictation; if (!d) return 'NO_HOOK';
    d.start = async () => { window.__fakeDict.text='第一句已经定稿。'; window.__fakeDict.interim='最后一句还没出标点'; return true; };
    d.stop = () => {}; d.setRelay = () => {};
    d.resetText = () => { window.__fakeDict.text=''; window.__fakeDict.interim=''; };
    window.__cancelCount = 0;
    d.cancel = () => { window.__cancelCount++; window.__fakeDict.text=''; window.__fakeDict.interim=''; };
    window.__fakeDict = { status: 'listening', text: '第一句已经定稿。', interim: '最后一句还没出标点', error: '', engine: 'stream', seconds: 0, owner: 'call' };
    d.getSnapshot = () => window.__fakeDict; return 1; })()`);
  const labels = () => ev(`JSON.stringify([...document.querySelectorAll('.call-floor')].map(b=>b.getAttribute('aria-label')))`);
  const sent = async () => JSON.parse((await ev(`JSON.stringify(window.__sent)`)) || "[]");
  const clickFloor = (label) => ev(`(()=>{const b=[...document.querySelectorAll('.call-floor')].find(x=>x.getAttribute('aria-label')===${JSON.stringify(label)}); if(!b) return false; b.click(); return true})()`);
  const mouseAt = async (label, type) => {
    const box = await ev(`(()=>{const b=[...document.querySelectorAll('.call-floor')].find(x=>x.getAttribute('aria-label')===${JSON.stringify(label)}); if(!b) return null; const r=b.getBoundingClientRect(); return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2})})()`);
    if (!box) return false;
    const { x, y } = JSON.parse(box);
    await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    return true;
  };
  const startAgain = async () => {
    // 按键模式里 phase=speaking/thinking 时左格也写着「打断」，但它走的是 manualStart，
    // 点一下就开始收音了 —— 别再傻等「开始说话」出现。
    const left = await ev(`[...document.querySelectorAll('.call-floor')].map(b=>b.getAttribute('aria-label'))[0]`);
    if (left === '开始说话' || left === '打断') return clickFloor(left);
    return false;
  };
  const setEditorText = (text) => ev(`(()=>{const t=document.querySelector('.call-edit-panel textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t, ${JSON.stringify(text)});
    t.dispatchEvent(new Event('input',{bubbles:true})); return t.value})()`);

  // ---- 形状 A：收音中右格变「改一改再发」→ 编辑 → 发送 ----
  check("before dictating the right floor button is still 按住说话", (await labels()).includes('"按住说话"'), await labels());
  check("before dictating the floor row has NO edit entry", !(await labels()).includes('"改一改再发"'), await labels());
  // 按住期间绝不能换按钮：换节点会丢 pointer capture，按住直接断。用真实 CDP 鼠标按下。
  await ev(`(() => { window.__fakeDict.text=''; window.__fakeDict.interim=''; window.__pttNode = [...document.querySelectorAll('.call-floor')].find(b=>b.getAttribute('aria-label')==='按住说话'); return 1 })()`);
  const beforeHold = (await sent()).length;
  check("pointer down on the right button", (await mouseAt("按住说话", "mousePressed")) === true);
  await sleep(250);
  check("while held the button says 松开发送, not 改一改再发", (await labels()).includes('"松开发送"') && !(await labels()).includes('"改一改再发"'), await labels());
  check("while held the SAME DOM node survives (pointer capture kept)", await ev(`window.__pttNode === document.querySelectorAll('.call-floor-row button')[1]`));
  check("pointer up on the right button", (await mouseAt("松开发送", "mouseReleased")) === true);
  await sleep(300);
  check("after release the right button falls back to 按住说话", (await labels()) === '["开始说话","按住说话"]', await labels());
  check("an empty hold sends nothing", (await sent()).length === beforeHold, JSON.stringify(await sent()));
  await ev(`(() => { window.__fakeDict.text='第一句已经定稿。'; window.__fakeDict.interim='最后一句还没出标点'; return 1 })()`);
  check("dictating starts", (await clickFloor("开始说话")) === true);
  await sleep(350);
  check("while dictating the right floor button becomes 改一改再发", (await labels()).includes('"改一改再发"'), await labels());
  const cancelBefore = await ev("window.__cancelCount");
  check("点击改一改再发", (await clickFloor("改一改再发")) === true);
  if (!(await waitFor(`document.querySelector('.call-edit-panel textarea') ? 1 : 0`, 6000))) {
    check("edit area appears with the utterance", false, "no .call-edit-panel textarea");
  } else {
    const value = await ev(`document.querySelector('.call-edit-panel textarea').value`);
    check("edit area holds 定稿+尾巴", value === "第一句已经定稿。最后一句还没出标点", JSON.stringify(value));
    check("opening the editor stopped the mic (cancel called after the click)", (await ev("window.__cancelCount")) > cancelBefore, `before=${cancelBefore} after=${await ev("window.__cancelCount")}`);
    check("the textarea takes focus so typing goes into the editor", await ev(`document.activeElement === document.querySelector('.call-edit-panel textarea')`));
    check("the left floor button is disabled while editing", await ev(`document.querySelector('.call-floor.is-take')?.disabled === true`));
    await ev(`(document.querySelector('.call-floor.is-take')?.click(), 1)`);
    await sleep(200);
    check("clicking the left button while editing starts no new dictation", (await labels()).includes('"按住说话"') && !(await labels()).includes('"结束"'), await labels());
    // 字幕视图收起时编辑区不能消失（否则 editingRef 永久锁死）
    await ev(`(document.querySelector('.call-cc-btn')?.click(), 1)`);
    await sleep(250);
    check("the edit panel survives hiding the transcript view", await ev(`Boolean(document.querySelector('.call-edit-panel'))`));
    await ev(`(document.querySelector('.call-cc-btn')?.click(), 1)`);
    await sleep(250);
    check("the transcript view came back", await ev(`Boolean(document.querySelector('.call-cc'))`));
    check("no prompt was sent just for opening the editor", (await sent()).length === 0, JSON.stringify(await sent()));
    await setEditorText('我改过的整句话');
    check("send button exists", await ev(`Boolean(document.querySelector('.call-edit-panel [aria-label="发送修改"]'))`));
    await ev(`(document.querySelector('.call-edit-panel [aria-label="发送修改"]').click(), 1)`);
    if (!(await waitFor(`window.__sent.length > 0 ? 1 : 0`, 6000))) check("edited text is actually sent", false, JSON.stringify(await sent()));
    else {
      const frames = await sent();
      check("edited text is actually sent", frames[0].text === "我改过的整句话", JSON.stringify(frames));
      check("edited send keeps interrupt:true", frames[0].interrupt === true, JSON.stringify(frames));
      check("the original ASR text was NOT sent", !frames.some((f) => f.text.includes("最后一句还没出标点")), JSON.stringify(frames));
    }
    check("editor closes after sending", !(await ev(`document.querySelector('.call-edit-panel') ? 1 : 0`)));
  }
  await sleep(600);

  // ---- 形状 B：点开编辑器后取消 ----
  const beforeCancel = (await sent()).length;
  check("dictating starts again", (await startAgain()) === true);
  await sleep(300);
  check("right button is 改一改再发 again while dictating", (await labels()).includes('"改一改再发"'), await labels());
  await clickFloor("改一改再发");
  if (!(await waitFor(`document.querySelector('.call-edit-panel textarea') ? 1 : 0`, 6000))) check("cancel: editor appears", false);
  else {
    await setEditorText('这句不该发出去');
    check("cancel button exists", await ev(`Boolean(document.querySelector('.call-edit-panel [aria-label="取消修改"]'))`));
    await ev(`(document.querySelector('.call-edit-panel [aria-label="取消修改"]').click(), 1)`);
    await sleep(350);
    check("cancel sends nothing", (await sent()).length === beforeCancel, JSON.stringify(await sent()));
    check("cancel closes the editor", !(await ev(`document.querySelector('.call-edit-panel') ? 1 : 0`)));
    check("cancel returns to idle right button 按住说话 (no edit entry)", (await labels()) === '["开始说话","按住说话"]', await labels());
    check("cancel returns to the real idle phase", await ev(`document.querySelector('.call-mode')?.dataset.phase === 'idle'`), await ev(`document.querySelector('.call-mode')?.dataset.phase`));
  }

  // ---- 形状 C：普通「结束」也把尾巴带上 ----
  const beforeTail = (await sent()).length;
  await ev(`(() => { window.__fakeDict.text='第一句已经定稿。'; window.__fakeDict.interim='最后一句还没出标点'; return 1 })()`);
  check("dictating starts for the tail probe", (await startAgain()) === true);
  await sleep(300);
  check("结束 clicked", (await clickFloor("结束")) === true);
  if (!(await waitFor(`window.__sent.length > ${beforeTail} ? 1 : 0`, 6000))) check("说完了 sends 定稿+尾巴", false, JSON.stringify(await sent()));
  else {
    const frames = await sent();
    check("说完了 sends 定稿+尾巴", frames[beforeTail].text === "第一句已经定稿。最后一句还没出标点", JSON.stringify(frames));
  }
  // ---- 形状 D/E：另外两处发送点（关键词模式自动发送 + 点圆球）也必须拼接尾巴 ----
  const waitPhase = (p) => waitFor(`document.querySelector('.call-mode')?.dataset.phase === '${p}' ? 1 : 0`, 10000);
  await ev(`([...document.querySelectorAll('.call-mode-btn')].find(b=>b.textContent.trim()==='关键词打断')?.click(), 1)`);
  check("switched to keyword mode", await ev(`[...document.querySelectorAll('.call-modes .call-mode-btn')].some(b=>b.textContent.trim()==='关键词打断' && b.getAttribute('aria-pressed')==='true')`));
  check("keyword mode never shows the edit entry", !(await labels()).includes('"改一改再发"'), await labels());
  if (!(await waitPhase("listening"))) {
    await ev(`(document.querySelector('.call-orb')?.click(), 1)`);
    await waitPhase("listening");
  }
  const beforeAuto = (await sent()).length;
  await ev(`(() => { window.__fakeDict.text='关键词定稿。'; window.__fakeDict.interim='关键词尾巴'; return 1 })()`);
  const autoFired = await waitFor(`window.__sent.length > ${beforeAuto} ? 1 : 0`, 11000);
  check("keyword-mode auto send sends 定稿+尾巴", autoFired && (await sent())[beforeAuto]?.text === "关键词定稿。关键词尾巴", JSON.stringify(await sent()));
  if (!(await waitPhase("listening"))) { await ev(`(document.querySelector('.call-orb')?.click(), 1)`); await waitPhase("listening"); }
  const beforeOrb = (await sent()).length;
  await ev(`(() => { window.__fakeDict.text='圆球定稿。'; window.__fakeDict.interim='圆球尾巴'; document.querySelector('.call-orb')?.click(); return 1 })()`);
  const orbFired = await waitFor(`window.__sent.length > ${beforeOrb} ? 1 : 0`, 6000);
  check("tapping the orb sends 定稿+尾巴", orbFired && (await sent())[beforeOrb]?.text === "圆球定稿。圆球尾巴", JSON.stringify(await sent()));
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

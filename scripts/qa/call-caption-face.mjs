// 字幕视图小脸契约（真浏览器 red/green，手机 390×844）：
//  1. 小脸在画面上方水平居中，尺寸默认跟字幕键一致（最小 100%），设置里可放大到 500%；
//  2. 关掉设置后节点消失且字幕键/设置键 x 坐标不变，服务端持久化、恢复默认、非法值 400 仍成立；
//  3. 舞台视图不挂小脸，canvas 像素完整（球 + 两眼）。
//   node scripts/qa/call-caption-face.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SHOTS = process.env.SHOTS ?? path.resolve(ROOT, "../../tasks/20261001-agentus/screens");
const CDP = process.env.CDP ?? "http://127.0.0.1:9223";
const PORT = Number(process.env.PORT ?? 8949);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MOOD_LABELS = {
  idle: "待机", talking: "说话", loading: "加载", sleep: "睡着", lookLeft: "向左看", lookRight: "向右看",
  scan: "扫视", strive: "较劲", focus: "专注", drowsy: "困倦", happy: "开心", sad: "难过",
  surprise: "惊讶", curious: "好奇", wink: "眨眼", error: "出错", working: "工具中", asking: "等授权",
  calm: "平静", confused: "困惑",
};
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
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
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
    WebSocket.prototype.send = function (data) { try { const m = JSON.parse(data); if (m && m.t === 'prompt') window.__sent.push({ text: String(m.text), steer: m.steer === true, interrupt: m.interrupt === true }); } catch (e) {} return window.__origSend.call(this, data); };
    return 1; })()`);
  await ev(`(document.querySelector('button[aria-label="开始语音通话"]').click(), 1)`);
  if (!(await waitFor(`document.querySelector('.call-mode') ? 1 : 0`, 12000))) throw new Error("call overlay never opened");
  const opened = await ev(`(() => { const m = document.querySelector('.call-mode');
    return { phase: m?.dataset.phase, caption: m?.dataset.caption, panel: !!document.querySelector('.call-cc'),
      htmlOverflow: getComputedStyle(document.documentElement).overflow,
      clientWidth: document.documentElement.clientWidth, vw: innerWidth,
      modeWidth: m ? Math.round(m.getBoundingClientRect().width) : 0,
      glow: m ? getComputedStyle(m, '::before').backgroundImage : '',
      base: m ? getComputedStyle(m).backgroundImage : '',
      haloLevel: m ? Number(getComputedStyle(m).getPropertyValue('--call-halo-level')) || 0 : 0,
      pseudoOpacity: m ? Number(getComputedStyle(m, '::before').opacity) || 0 : 0,
      canvasOpacity: document.querySelector('.call-orb-canvas')
        ? getComputedStyle(document.querySelector('.call-orb-canvas')).opacity : '' }; })()`);
  check("a call opens in the caption view by default",
    opened.caption === "true" && opened.panel === true, JSON.stringify(opened));
  check("the mood label is hidden by default",
    await ev(`!document.querySelector('.call-mood-label')`));
  const EDGE = () => ev(`(() => { const m = document.querySelector('.call-mode');
    const cs = getComputedStyle(m, '::before');
    return { level: Number(getComputedStyle(m).getPropertyValue('--call-halo-level')) || 0,
      opacity: Number(cs.opacity) || 0, size: cs.backgroundSize, shadow: cs.boxShadow,
      blend: cs.backgroundBlendMode, mask: cs.maskImage, maskComposite: cs.maskComposite }; })()`);
  await sleep(350);                 // let the first rAF frame publish the level
  const idleEdge = await EDGE();
  check("the glow is four edge gradients blended lighten, not an ellipse",
    opened.base === "none" && String(opened.glow).split("linear-gradient").length === 5
      && !String(opened.glow).includes("radial-gradient")
      && String(idleEdge.blend).split(",").every((x) => x.trim() === "lighten"),
    String(opened.glow).slice(0, 120));
  check("no ball is painted behind the transcript",
    Number(opened.canvasOpacity) === 0, String(opened.canvasOpacity));
  check("idle edge band is wide and breathing",
    idleEdge.level > 0 && idleEdge.level < 0.25 && idleEdge.opacity > 0.7 && idleEdge.opacity < 0.85, JSON.stringify(idleEdge));
  const haloSizes = String(idleEdge.size).split(", ");
  check("corners take the max of the edges, not a darker overlap or a stitched seam",
    haloSizes.length === 4 && haloSizes[0].startsWith("100% ") && haloSizes[1].startsWith("100% ")
      && haloSizes[2].endsWith(" 100%") && haloSizes[3].endsWith(" 100%")
      && parseFloat(haloSizes[0].split(" ").pop()) >= 36
      && parseFloat(haloSizes[2]) >= 28, idleEdge.size);
  check("four corners are masked back to the ordinary edge brightness",
    String(idleEdge.mask).split("radial-gradient").length === 5
      && String(idleEdge.maskComposite).split(",").every((x) => x.trim() === "intersect"), JSON.stringify({ maskComposite: idleEdge.maskComposite, mask: String(idleEdge.mask).slice(0, 120) }));
  check("the call hides the scrollbar so the right edge has no black gutter",
    opened.htmlOverflow === "hidden" && opened.modeWidth >= opened.vw,
    JSON.stringify({ htmlOverflow: opened.htmlOverflow, vw: opened.vw, modeWidth: opened.modeWidth }));
  const idleGlow = await ev(`(() => { const e = document.querySelector('.call-cc-glow');
    return e ? getComputedStyle(e, '::before').backgroundImage : ''; })()`);
  await ev(`(() => { const d = window.__asDictation; if (!d) return 0;
    window.__origLevel = d.level; window.__origStart = d.start;
    d.start = async () => true; d.level = () => 0.9; return 1; })()`);
  const started = await ev(`(() => { const b = [...document.querySelectorAll('.call-floor')]
    .find((x) => x.getAttribute('aria-label') === '开始说话'); if (!b) return false; b.click(); return true; })()`);
  await waitFor(`document.querySelector('.call-mode')?.dataset.phase === 'listening'`, 6000);
  await sleep(700);
  const loudEdge = await EDGE();
  check("speaking spreads the edge band inward and brightens it",
    started === true && loudEdge.level > idleEdge.level + 0.3 && loudEdge.opacity > idleEdge.opacity
      && loudEdge.size !== idleEdge.size,
    JSON.stringify({ started, idleEdge, loudEdge }));
  const loudGlow = await ev(`(() => { const e = document.querySelector('.call-cc-glow');
    return e ? getComputedStyle(e, '::before').backgroundImage : ''; })()`);
  check("the stage glow is pure white and does not follow the phase tone",
    !!idleGlow && String(idleGlow).includes("255, 255, 255")
      && String(idleGlow).includes("rgba(255, 255, 255, 0.2) 0%")
      && String(idleGlow).includes("rgba(255, 255, 255, 0.12) 30%")
      && !String(idleGlow).includes("0.509804") && loudGlow === idleGlow,
    JSON.stringify({ idle: idleGlow, loud: loudGlow }));
  await ev(`(() => { const b = [...document.querySelectorAll('.call-floor')]
    .find((x) => ['结束', '说完了'].includes(x.getAttribute('aria-label') || '')); if (b) b.click();
    const d = window.__asDictation; if (d) { if (window.__origLevel) d.level = window.__origLevel;
      if (window.__origStart) d.start = window.__origStart; } return 1; })()`);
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
  const setRange = (selector, value) => ev(`(()=>{const el=document.querySelector(${JSON.stringify(selector)}); if(!el) return null;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el, ${JSON.stringify(String(value))});
    el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return el.value})()`);

  // 字幕视图里的小脸：默认开、画面上方水平居中、跟字幕键同尺寸、可关、关掉能存到服务端并跨刷新保留。
  await ev(`(document.querySelector('button[aria-label="开始语音通话"]').click(), 1)`);
  if (!(await waitFor(`document.querySelector('.call-mode') ? 1 : 0`, 12000))) throw new Error("call overlay never opened");
  // 字幕偏好可能跨刷新保留：先把视图切到舞台，确认那里没有小脸，再切回字幕。
  await ev(`(()=>{if(!document.querySelector('.call-cc')) return 1; const b=document.querySelector('.call-cc-btn'); if(b) b.click(); return 1})()`);
  await sleep(250);
  check("stage view has no caption face", await ev(`!document.querySelector('.call-cc-face')`));
  await ev(`(()=>{if(document.querySelector('.call-cc')) return 1; const b=document.querySelector('.call-cc-btn'); if(b) b.click(); return 1})()`);
  if (!(await waitFor(`document.querySelector('.call-cc') ? 1 : 0`, 8000))) throw new Error("caption view never opened");
  const shape = () => ev(`(() => {
    const f = document.querySelector('.call-cc-face');
    const b = document.querySelector('.call-cc-btn');
    if (!f || !b) return null;
    const a = f.getBoundingClientRect(), br = b.getBoundingClientRect();
    const cc = document.querySelector('.call-cc')?.getBoundingClientRect();
    const cv = f.querySelector('canvas'); let px = null;
    if (cv && cv.width) { const w=cv.width,h=cv.height,d=cv.getContext('2d').getImageData(0,0,w,h).data;
      let x0=1e9,y0=1e9,x1=-1,y1=-1; const cols=new Array(w).fill(0);
      for(let y=0;y<h;y++) for(let x=0;x<w;x++){const i=(y*w+x)*4,alpha=d[i+3],lum=(d[i]+d[i+1]+d[i+2])/3;
        if(alpha>180&&lum<120){if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;}
        if(alpha>200&&d[i]>150&&d[i+1]>150&&d[i+2]>150) cols[x]++; }
      const need=Math.max(2,Math.round(h*0.04)); const runs=[]; let st=-1;
      for(let x=0;x<=w;x++){const on=x<w&&cols[x]>=need;if(on&&st<0)st=x;else if(!on&&st>=0){if(x-st>=2)runs.push(x-st);st=-1;}}
      px={bmpW:w,bmpH:h,ballW:x1-x0+1,ballH:y1-y0+1,eyeRuns:runs.length}; }
    const overlapX = Math.max(0, Math.min(a.right, br.right) - Math.max(a.left, br.left));
    const overlapY = Math.max(0, Math.min(a.bottom, br.bottom) - Math.max(a.top, br.top));
    const gr = document.querySelector('.call-gear')?.getBoundingClientRect();
    const circleClear = (() => {
      const cx = a.left + a.width / 2, cy = a.top + a.height / 2, r = a.width / 2;
      return [br, gr].every((q) => {
        if (!q) return true;
        const nx = Math.max(q.left, Math.min(cx, q.right));
        const ny = Math.max(q.top, Math.min(cy, q.bottom));
        return Math.hypot(cx - nx, cy - ny) >= r - 1;
      });
    })();
    return { faceW:Math.round(a.width), faceH:Math.round(a.height),
      btnW:Math.round(br.width), btnH:Math.round(br.height),
      dy:Math.round((a.top + a.height/2) - (br.top + br.height/2)),
      gap:Math.round(br.left - a.right), overlap:Math.round(overlapX * overlapY), circleClear,
      faceCenterX:Math.round(a.left + a.width/2), viewCenterX:Math.round(window.innerWidth/2),
      faceTop:Math.round(a.top), faceBottom:Math.round(a.bottom),
      ccTop:cc ? Math.round(cc.top) : null,
      btnX:Math.round(br.x), btnY:Math.round(br.y),
      gearX: Math.round(document.querySelector('.call-gear').getBoundingClientRect().x),
      canvas:!!cv, mood:f.getAttribute('data-mood'), px,
      glow: (() => { const e = document.querySelector('.call-cc-glow');
        if (!e) return null;
        const g = getComputedStyle(e), p = getComputedStyle(e, '::before');
        return { bg:p.backgroundImage, clip:p.clipPath, filter:g.filter, width:g.width, height:g.height,
          bottom:g.bottom, opacity:p.opacity }; })() }; })()`);
  let s0 = null;
  for (let i=0;i<8;i++) { const s=await shape(); if (s?.px?.ballW>8 && s.px.eyeRuns>=2) { s0=s; break; } await sleep(150); }
  s0 = s0 ?? await shape();
  check("face and caption button share one row, size and vertical centre",
    !!s0 && Math.abs(s0.faceH - s0.btnH) <= 4 && Math.abs(s0.dy) <= 2 && s0.overlap === 0 && s0.canvas, JSON.stringify(s0));
  check("the face is horizontally centred in the caption view",
    !!s0 && Math.abs(s0.faceCenterX - s0.viewCenterX) <= 2,
    JSON.stringify({faceCenterX:s0?.faceCenterX, viewCenterX:s0?.viewCenterX}));
  check("the caption panel starts below the face at the default size",
    !!s0 && s0.faceTop === 14 && typeof s0.ccTop === 'number' && s0.ccTop >= s0.faceBottom + 4,
    JSON.stringify({faceTop:s0?.faceTop, faceBottom:s0?.faceBottom, ccTop:s0?.ccTop}));
  check("the face is NOT cropped: whole ball and two eyes are drawn", !!s0?.px
    && s0.px.ballW < s0.px.bmpW - 2 && s0.px.ballH < s0.px.bmpH - 2 && s0.px.eyeRuns === 2, JSON.stringify(s0?.px));
  check("a dim inverted-trapezoid stage light covers the face, narrow at the bottom",
    !!s0
      && String(s0.glow?.bg).includes("linear-gradient")
      && String(s0.glow?.clip).includes("35% 100%, 65% 100%")
      && String(s0.glow?.clip).includes("100% 0%, 0% 0%")
      && String(s0.glow?.filter).includes("blur")
      && parseFloat(s0.glow?.width) > s0.faceW * 1.9
      && parseFloat(s0.glow?.width) < s0.faceW * 2.1
      && parseFloat(s0.glow?.height) > s0.faceH * 1.4
      && parseFloat(s0.glow?.height) < s0.faceH * 1.5
      && parseFloat(s0.glow?.width) > parseFloat(s0.glow?.height),
    JSON.stringify(s0?.glow));
  check("caption face carries the current mood hook", !!s0 && typeof s0.mood === 'string', JSON.stringify(s0));
  // 断点回归：同一份 CSS 变量在 >720px 的桌面尺寸也必须给出同排、同尺寸、8px 间距。
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  const desk = await shape();
  check("desktop breakpoint keeps the size, row and horizontal centre",
    !!desk && desk.faceH === desk.btnH && desk.faceH === 38 && desk.dy === 0
      && desk.overlap === 0 && Math.abs(desk.faceCenterX - desk.viewCenterX) <= 2,
    JSON.stringify(desk));
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(400);
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(`${SHOTS}/call-caption-face-on.png`, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  await ev(`document.querySelector('button[aria-label="通话设置"]')?.click(), 1`);
  if (!(await waitFor(`document.querySelector('.call-sheet') ? 1 : 0`, 6000))) throw new Error("call settings sheet never opened");
  check("settings sheet has the caption-face switch", await ev(`!!document.querySelector('input[aria-label="字幕里显示表情"]')`));
  check("switch is ON by default", await ev(`document.querySelector('input[aria-label="字幕里显示表情"]')?.checked === true`));
  check("caption-face size starts at the button size (100%)",
    await ev(`document.querySelector('input[aria-label="字幕表情大小"]')?.value === '100'`));
  check("the settings sheet has the mood-label switch",
    await ev(`!!document.querySelector('input[aria-label="字幕里显示表情名"]')`));
  check("the mood-label switch is OFF by default",
    await ev(`document.querySelector('input[aria-label="字幕里显示表情名"]')?.checked === false`));
  const headBeforeLabel = await ev(`(() => { const h = document.querySelector('.call-cc-head');
    return h ? JSON.stringify([...h.children].map((e) => { const r = e.getBoundingClientRect();
      return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; })) : null; })()`);
  await ev(`(document.querySelector('input[aria-label="字幕里显示表情名"]').click(), 1)`);
  await sleep(450);
  const labelOn = await ev(`(() => {
    const l = document.querySelector('.call-mood-label'), f = document.querySelector('.call-cc-face');
    const h = document.querySelector('.call-cc-head');
    if (!l || !f) return null;
    const a = l.getBoundingClientRect(), b = f.getBoundingClientRect();
    const cs = getComputedStyle(l);
    return { text: (l.textContent ?? '').trim(), mood: f.getAttribute('data-mood'),
      left: Math.round(a.x), top: Math.round(a.y), right: Math.round(a.right), bottom: Math.round(a.bottom),
      faceLeft: Math.round(b.x), faceTop: Math.round(b.y), faceRight: Math.round(b.right),
      vw: innerWidth, fontSize: parseFloat(cs.fontSize), opacity: Number(cs.opacity),
      pointer: cs.pointerEvents,
      head: JSON.stringify([...h.children].map((e) => { const r = e.getBoundingClientRect();
        return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; })) };
  })()`);
  check("the label appears at the top-left and never overlaps the centred face",
    !!labelOn && labelOn.left >= 8 && labelOn.right <= labelOn.faceLeft - 4
      && Math.abs(labelOn.top - labelOn.faceTop) <= 8 && labelOn.right < labelOn.vw / 2,
    JSON.stringify(labelOn));
  check("the label is small, dim and does not take pointer input",
    !!labelOn && labelOn.fontSize <= 12 && labelOn.opacity > 0 && labelOn.opacity <= 0.85
      && labelOn.pointer === "none", JSON.stringify(labelOn));
  check("the label text is the Chinese name of the current mood",
    !!labelOn && MOOD_LABELS[labelOn.mood] === labelOn.text,
    JSON.stringify({ mood: labelOn?.mood, text: labelOn?.text }));
  check("the label does not squeeze the caption header on a 390px phone",
    !!labelOn && labelOn.head === headBeforeLabel,
    JSON.stringify({ before: headBeforeLabel, after: labelOn?.head }));
  await setRange('input[aria-label="字幕表情大小"]', 150);
  await sleep(500);
  const sized150 = await shape();
  check("150% grows the face to 1.5x the button and keeps it centred", !!sized150
    && Math.abs(sized150.faceH - Math.round(sized150.btnH * 1.5)) <= 2
    && Math.abs(sized150.faceCenterX - sized150.viewCenterX) <= 2
    && sized150.overlap === 0
    && sized150.faceTop === 14 && typeof sized150.ccTop === 'number' && sized150.ccTop >= sized150.faceBottom + 4,
    JSON.stringify({faceH:sized150?.faceH, btnH:sized150?.btnH, faceTop:sized150?.faceTop, faceBottom:sized150?.faceBottom, ccTop:sized150?.ccTop}));
  check("150% is persisted on the server",
    (await ev(`(async()=>{const r=await fetch('/api/settings');const j=await r.json();return Number(j.call?.captionFaceScale)})()`)) === 150);
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(`${SHOTS}/call-caption-face-size-150.png`, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  await setRange('input[aria-label="字幕表情大小"]', 500);
  await sleep(600);
  const sized500 = await shape();
  check("500% caps the face at 5x the button and keeps it centred",
    !!sized500
    && Math.abs(sized500.faceH - Math.round(sized500.btnH * 5)) <= 2
    && Math.abs(sized500.faceCenterX - sized500.viewCenterX) <= 2
    && sized500.circleClear === true
    && sized500.faceTop === 14 && typeof sized500.ccTop === 'number' && sized500.ccTop >= sized500.faceBottom + 4,
    JSON.stringify({faceH:sized500?.faceH, btnH:sized500?.btnH, faceTop:sized500?.faceTop, faceBottom:sized500?.faceBottom, ccTop:sized500?.ccTop, circleClear:sized500?.circleClear}));
  await ev(`document.querySelector('.call-sheet-x')?.click(), 1`);
  await sleep(350);
  fs.writeFileSync(`${SHOTS}/call-caption-face-size-500.png`, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  await ev(`document.querySelector('button[aria-label="通话设置"]')?.click(), 1`);
  await waitFor(`document.querySelector('.call-sheet') ? 1 : 0`, 6000);
  await setRange('input[aria-label="字幕表情大小"]', 100);
  await sleep(400);
  await ev(`(document.querySelector('input[aria-label="字幕里显示表情"]').click(), 1)`);
  await sleep(400);
  const btnXOff = await ev(`(() => { const b=document.querySelector('.call-cc-btn'), g=document.querySelector('.call-gear'); return b && g ? [Math.round(b.getBoundingClientRect().x), Math.round(g.getBoundingClientRect().x)] : null })()`);
  check("turning the switch off removes the face without moving either button",
    await ev(`!document.querySelector('.call-cc-face')`) && !!btnXOff
      && Math.abs(btnXOff[0] - s0.btnX) <= 1 && Math.abs(btnXOff[1] - s0.gearX) <= 1,
    JSON.stringify({btnBefore:s0.btnX, btnAfter:btnXOff?.[0], gearBefore:s0.gearX, gearAfter:btnXOff?.[1]}));
  await ev(`document.querySelector('.call-sheet-x')?.click(), 1`);
  await sleep(300);
  fs.writeFileSync(`${SHOTS}/call-caption-face-off.png`, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  const saved = await ev(`(async()=>{const r=await fetch('/api/settings');const j=await r.json();return Boolean(j.call?.captionFace)})()`);
  check("the OFF choice is persisted on the server", saved === false, String(saved));
  await send("Page.reload", { ignoreCache: true });
  if (!(await waitFor(`document.querySelector('button[aria-label="开始语音通话"]') ? 1 : 0`, 25000))) throw new Error("page never reloaded");
  await ev(`(document.querySelector('button[aria-label="开始语音通话"]').click(), 1)`);
  await ev(`(()=>{if(document.querySelector('.call-cc')) return 1; const b=document.querySelector('.call-cc-btn'); if(b) b.click(); return 1})()`);
  await waitFor(`document.querySelector('.call-cc') ? 1 : 0`, 8000);
  check("the OFF choice survives a reload", await ev(`!document.querySelector('.call-cc-face')`));
  check("the label survives a reload when it was left on",
    await ev(`!!document.querySelector('.call-mood-label')`));
  check("the label choice is persisted on the server",
    (await ev(`(async()=>{const r=await fetch('/api/settings');const j=await r.json();return Boolean(j.call?.captionMoodLabel)})()`)) === true);
  await ev(`document.querySelector('button[aria-label="通话设置"]')?.click(), 1`);
  await waitFor(`document.querySelector('.call-sheet') ? 1 : 0`, 6000);
  check("the persisted label switch reads back as ON",
    await ev(`document.querySelector('input[aria-label="字幕里显示表情名"]')?.checked === true`));
  await ev(`(document.querySelector('input[aria-label="字幕里显示表情名"]').click(), 1)`);
  await sleep(350);
  check("turning the label switch off removes it",
    await ev(`!document.querySelector('.call-mood-label')`));
  await ev(`(document.querySelector('input[aria-label="字幕里显示表情"]').click(), 1)`);
  await sleep(400);
  const s2 = await shape();
  const btnXOn = await ev(`(() => { const b=document.querySelector('.call-cc-btn'), g=document.querySelector('.call-gear'); return b && g ? [Math.round(b.getBoundingClientRect().x), Math.round(g.getBoundingClientRect().x)] : null })()`);
  check("turning it back on restores the face without moving either button", !!s2 && !!btnXOn
    && Math.abs(btnXOn[0] - s0.btnX) <= 1 && Math.abs(btnXOn[1] - s0.gearX) <= 1,
    JSON.stringify({btnBefore:s0.btnX, btnAfter:btnXOn?.[0], gearBefore:s0.gearX, gearAfter:btnXOn?.[1]}));
  const saved2 = await ev(`(async()=>{const r=await fetch('/api/settings');const j=await r.json();return Boolean(j.call?.captionFace)})()`);
  check("the ON choice is persisted too", saved2 === true, String(saved2));
  await ev(`([...document.querySelectorAll('.call-sheet-btn')].find(b=>b.textContent.trim()==='恢复默认')?.click(), 1)`);
  await sleep(400);
  check("恢复默认 puts the caption face back on", await ev(`Boolean(document.querySelector('.call-cc-face'))`));
  const bad = await ev(`(async()=>{const r=await fetch('/api/settings',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({call:{captionFace:'yes'}})});return r.status})()`);
  check("the server rejects a non-boolean captionFace", bad === 400, String(bad));
  const badScale = await ev(`(async()=>{const r=await fetch('/api/settings',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({call:{captionFaceScale:550}})});return r.status})()`);
  check("the server rejects a caption-face size outside 100–500", badScale === 400, String(badScale));

  // 字幕是「每次通话重新从字幕视图开始」的会话状态：手动关掉只影响这次通话，
  // 不能把下一次通话也留在球视图。这里先关掉，再挂断重进，确认新通话又带字幕和小脸。
  await ev(`document.querySelector('.call-sheet-x')?.click(), 1`);
  await sleep(250);
  await ev(`(document.querySelector('.call-cc-btn')?.click(), 1)`);
  if (!(await waitFor(`!document.querySelector('.call-cc')`, 6000))) throw new Error("caption did not turn off");
  check("the captions toggle still turns the current call into the stage view",
    (await ev(`document.querySelector('.call-mode')?.dataset.caption`)) === "false");
  const captionOff = await ev(`(async()=>{const r=await fetch('/api/settings');const j=await r.json();return Boolean(j.call?.caption)})()`);
  check("turning captions off does not persist into the next call", captionOff === true, String(captionOff));
  await ev(`(document.querySelector('button[aria-label="挂断"]')?.click(), 1)`);
  if (!(await waitFor(`!document.querySelector('.call-mode')`, 8000))) throw new Error("call did not close");
  await ev(`(document.querySelector('button[aria-label="开始语音通话"]')?.click(), 1)`);
  if (!(await waitFor(`document.querySelector('.call-mode') ? 1 : 0`, 12000))) throw new Error("call did not reopen");
  check("a new call opens in the caption view again, with the face",
    (await ev(`document.querySelector('.call-mode')?.dataset.caption === 'true' && !!document.querySelector('.call-cc-face')`)) === true);
  await ev(`document.querySelector('button[aria-label="通话设置"]')?.click(), 1`);
  await waitFor(`document.querySelector('.call-sheet') ? 1 : 0`, 6000);
  await ev(`([...document.querySelectorAll('.call-sheet-btn')].find(b=>b.textContent.trim()==='恢复默认')?.click(), 1)`);
  await sleep(500);
  check("恢复默认 turns captions back on",
    (await ev(`document.querySelector('.call-mode')?.dataset.caption === 'true' && !!document.querySelector('.call-cc')`)) === true);
  check("恢复默认 turns the mood label back off",
    await ev(`!document.querySelector('.call-mood-label')`));
  const captionBack = await ev(`(async()=>{const r=await fetch('/api/settings');const j=await r.json();return Boolean(j.call?.caption)})()`);
  check("恢复默认 persists the caption default", captionBack === true, String(captionBack));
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

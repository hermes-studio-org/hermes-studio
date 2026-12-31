// Chat mermaid streaming / full-screen sweep (#187; real browser via CDP).
// Usage: CDP=http://127.0.0.1:9222 PORT=8901 node scripts/qa/markdown-mermaid-stream-sweep.mjs
import fs from "node:fs";

const CDP = process.env.CDP || "http://127.0.0.1:9222";
const PORT = Number(process.env.PORT || 8901);
const BASE = `http://127.0.0.1:${PORT}`;
const WORK = process.env.FIXTURE_DIR || "/tmp/agentus-qa-mermaid";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function check(ok, what, detail = "") {
  if (ok) { pass += 1; console.log(`  ok   ${what}${detail ? `  — ${detail}` : ""}`); }
  else { fail += 1; console.log(`  FAIL ${what}${detail ? `  — ${detail}` : ""}`); }
}

fs.mkdirSync(WORK, { recursive: true });
// ---- CDP harness -------------------------------------------------------------------------
const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
await sleep(2200);
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0;
const waiting = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) {
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result);
  }
};
const send = (method, params = {}, timeout = 30000) => new Promise((res, rej) => {
  const mid = ++id;
  const t = setTimeout(() => { waiting.delete(mid); rej(new Error("TIMEOUT " + method)); }, timeout);
  waiting.set(mid, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr, timeout = 40000) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, timeout);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails));
  return r.result.value;
};
const until = async (expr, ms = 15000, step = 200) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ev(expr).catch(() => false)) return true;
    await sleep(step);
  }
  return false;
};
const clickAt = async (x, y) => {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await sleep(30);
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(160);
};
const drag = async (x1, y1, x2, y2) => {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x1, y: y1, button: "none", buttons: 0 });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: x1, y: y1, button: "left", buttons: 1, clickCount: 1 });
  for (const [x, y] of [[x1 + (x2 - x1) * 0.35, y1 + (y2 - y1) * 0.35], [x2, y2]]) {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
    await sleep(35);
  }
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x2, y: y2, button: "left", buttons: 0, clickCount: 1 });
  await sleep(160);
};
const touchDrag = async (x1, y1, x2, y2) => {
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const pts = (x, y) => [{ x, y, id: 1 }];
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pts(x1, y1) });
  await sleep(30);
  for (const [x, y] of [[x1 + (x2 - x1) * 0.35, y1 + (y2 - y1) * 0.35], [x2, y2]]) {
    await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(x, y) });
    await sleep(60);
  }
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(80);
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await sleep(160);
};
const touchTap = async (x, y) => {
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
  await sleep(40);
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(120);
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await sleep(160);
};
const key = async (name, code, vk) => {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await sleep(80);
};
const wheel = async (x, y, deltaX, deltaY, modifiers = 0) => {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
  await send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY, modifiers, button: "none", buttons: 0 });
  await sleep(180);
};

await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
console.log(`== mermaid stream + fullscreen sweep @ :${PORT} ==`);
const U = process.env.DEV_USER || "scratch";
const P = process.env.DEV_PASS || "scratch-pass-1";
const authed = await ev(`fetch('/api/auth/me',{credentials:'same-origin'}).then(r=>r.json()).then(d=>d.authenticated)`);
if (!authed) {
  const code = await ev(`fetch('/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({username:${JSON.stringify(U)},password:${JSON.stringify(P)}})}).then(r=>r.status)`);
  if (code !== 200) { console.log("login failed"); process.exit(2); }
  await ev("location.reload()");
  await sleep(2500);
}
const SID = await ev(`fetch('/api/sessions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({backend:'mock',cwd:${JSON.stringify(WORK)}})}).then(r=>r.json()).then(d=>d.id||'')`);
if (!SID) { console.log("could not create mock session"); process.exit(2); }
await ev(`location.href=${JSON.stringify(BASE + "/?session=")} + ${JSON.stringify(SID)}`);
await sleep(2400);
if (!(await until(`Boolean(document.querySelector('.composer'))`, 20000))) { console.log("no composer"); process.exit(2); }

const promptStatus = await ev(`fetch('/api/sessions/' + ${JSON.stringify(SID)} + '/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '[mermaid-stream-probe]' }) }).then(r => r.status)`);
check(promptStatus === 202, "streaming probe accepted", String(promptStatus));

// ---- 1. invalid partial + pause: placeholder, never a parse error -------------------------
check(await until(`Boolean(document.querySelector('.msg.agent .md-mermaid'))`, 8000, 100), "first mermaid block appears while streaming");
check(await until(`(document.querySelector('.msg.agent .md-mermaid .diagram-status')?.textContent || '').includes('still streaming')`, 3000, 80),
  "unfinished half-line shows a streaming placeholder");
check((await ev(`document.querySelectorAll('.msg.agent .md-mermaid .tool-error').length`)) === 0,
  "half-written diagram does not flash a parse error");

// ---- 2. progressive valid preview, no backtick node --------------------------------------
check(await until(`Boolean(document.querySelector('.msg.agent .md-mermaid .file-diagram-img')) && (document.querySelector('.msg.agent .md-mermaid .diagram-status')?.textContent || '').includes('live preview')`, 4000, 100),
  "a valid fragment renders as a progressive preview");
const previewBlob = await ev(`document.querySelector('.msg.agent .md-mermaid .file-diagram-img')?.getAttribute('src') || ''`);
const previewSvg = previewBlob.startsWith("blob:") ? await ev(`fetch(${JSON.stringify(previewBlob)}).then(r=>r.text())`) : "";
check(previewSvg.includes("Alpha") && previewSvg.includes("Beta"), "preview carries the partial diagram labels");

// Watch across the one-backtick-at-a-time closing sequence: no SVG may acquire a backtick node.
const seenSvgs = new Set();
const seenBeforeClose = [];
let closed = false;
const watchEnd = Date.now() + 7000;
while (Date.now() < watchEnd) {
  const state = await ev(`(() => {
    const root = document.querySelector('.msg.agent .md-mermaid');
    if (!root) return JSON.stringify({ exists: false });
    const img = root.querySelector('.file-diagram-img');
    return JSON.stringify({ exists: true, blob: img?.getAttribute('src') || '', status: root.querySelector('.diagram-status')?.textContent || '', text: document.querySelector('.msg.agent .md')?.innerText || '' });
  })()`).then(JSON.parse);
  if (!state.exists) break;
  if (state.blob) {
    const svg = await ev(`fetch(${JSON.stringify(state.blob)}).then(r=>r.text())`).catch(() => "");
    if (svg) {
      seenSvgs.add(svg);
      if (!state.status) closed = true;
      else seenBeforeClose.push(state.text);
    }
  }
  if (!state.status && state.blob && (await ev(`Boolean(document.querySelector('.msg.agent .md-mermaid .file-diagram-img'))`))) {
    // status disappears when the closing fence is real
    const still = await ev(`Boolean(document.querySelector('.msg.agent .md-mermaid .diagram-status'))`);
    if (!still) { closed = true; break; }
  }
  await sleep(140);
}
check(seenSvgs.size > 0 && [...seenSvgs].every((s) => !s.includes("`")), "no backtick becomes a diagram node while the closing fence streams",
  `${seenSvgs.size} SVG snapshot(s)`);
check(closed, "closed fence clears the streaming status before the reply ends");
check((await ev(`document.querySelector('.msg.agent .md')?.innerText || ''`)).includes("stream probe before"),
  "prose before the diagram stays visible");

// ---- 3. finished first diagram happens before later prose, and keeps identity/zoom/pan ------
const early = JSON.parse(await ev(`(() => {
  const root = document.querySelector('.msg.agent .md-mermaid');
  const img = root?.querySelector('.file-diagram-img');
  if (!img) return JSON.stringify({ ready: false });
  img.__e2eFirst = true;
  const r = root.getBoundingClientRect();
  return JSON.stringify({ ready: true, afterText: (document.querySelector('.msg.agent .md')?.innerText || '').includes('after stream prose'), count: document.querySelectorAll('.msg.agent .md-mermaid').length, rect: { x: r.x, y: r.y, w: r.width, h: r.height } });
})()`));
check(early.ready && !early.afterText && early.count === 1,
  "first diagram is readable while later prose and the second diagram are still streaming",
  JSON.stringify({ afterText: early.afterText, count: early.count }));

// zoom twice + drag before the continuation arrives
await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0]?.scrollIntoView({ block: 'center' })`);
await sleep(300);
await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('button[aria-label="zoom in"]')?.click()`);
await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('button[aria-label="zoom in"]')?.click()`);
await sleep(160);
const stageBox = JSON.parse(await ev(`(() => { const r = document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('.file-diagram').getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`));
await drag(stageBox.x, stageBox.y, stageBox.x + 55, stageBox.y + 35);
const preserved = await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('.file-diagram-img')?.style.transform || ''`);
check(preserved.includes("scale(1.5625)") && !/translate\(0px, 0px\)/.test(preserved), "first diagram can be zoomed and panned while streaming pauses", preserved);
check((await ev(`!document.querySelector('.diagram-fullscreen')`)), "dragging the inline diagram does not trigger full-screen");
check((await ev(`getComputedStyle(document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('.file-diagram')).touchAction`)) === "none",
  "inline diagram claims touch drags (single-finger pan), not browser scrolling");

check(await until(`document.querySelectorAll('.msg.agent .md-mermaid').length === 2 && (document.querySelector('.msg.agent .md')?.innerText || '').includes('stream probe end')`, 12000, 150),
  "second diagram and final prose arrive");
await sleep(300);
const after = JSON.parse(await ev(`(() => {
  const root = document.querySelectorAll('.msg.agent .md-mermaid')[0];
  const img = root?.querySelector('.file-diagram-img');
  return JSON.stringify({ same: img?.__e2eFirst === true, transform: img?.style.transform || '', status: root?.querySelector('.diagram-status')?.textContent || '', count: document.querySelectorAll('.msg.agent .md-mermaid').length });
})()`));
check(after.same, "unchanged first diagram is not rebuilt when prose/second diagram append");
check(after.transform === preserved, "zoom and pan of the first diagram survive later streamed blocks", `${preserved} -> ${after.transform}`);
check(after.status === "", "finished first diagram ends in a settled state, not a streaming status");

// single-finger touch drag pans an inline diagram, leaves the chat where it was and must not
// be mistaken for a tap that opens full-screen.
await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0]?.scrollIntoView({ block: 'center' })`);
await sleep(350);
const touchBox = JSON.parse(await ev(`(() => { const r = document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('.file-diagram').getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`));
const touchTransformBefore = await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('.file-diagram-img')?.style.transform || ''`);
const touchScrollBefore = await ev(`document.querySelector('.stream')?.scrollTop || 0`);
await touchDrag(touchBox.x, touchBox.y, touchBox.x + 64, touchBox.y + 42);
const touchTransformAfter = await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('.file-diagram-img')?.style.transform || ''`);
const touchScrollAfter = await ev(`document.querySelector('.stream')?.scrollTop || 0`);
check(touchTransformAfter !== touchTransformBefore && /translate/.test(touchTransformAfter),
  "single-finger touch drag pans the inline diagram", `${touchTransformBefore} -> ${touchTransformAfter}`);
check(!(await ev(`Boolean(document.querySelector('.diagram-fullscreen'))`)),
  "single-finger drag does not open the full-screen reader");
check(Math.abs(touchScrollAfter - touchScrollBefore) <= 2,
  "single-finger inline diagram drag does not scroll the chat", `${touchScrollBefore} -> ${touchScrollAfter}`);
await touchTap(touchBox.x, touchBox.y);
check(await until(`Boolean(document.querySelector('.diagram-fullscreen'))`, 3000, 100),
  "single-finger tap still opens the full-screen reader");
await key("Escape", "Escape", 27);
await sleep(250);

// plain wheel over an inline diagram scrolls the chat, never zooms or blocks the page
await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0]?.scrollIntoView({ block: 'center' })`);
await sleep(350);
const scrollBox = JSON.parse(await ev(`(() => { const r = document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('.file-diagram').getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`));
const scrollTopBefore = await ev(`document.querySelector('.stream')?.scrollTop || 0`);
const transformBeforeWheel = await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('.file-diagram-img')?.style.transform || ''`);
await wheel(scrollBox.x, scrollBox.y, 0, 140);
const scrollTopAfter = await ev(`document.querySelector('.stream')?.scrollTop || 0`);
const transformAfterWheel = await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('.file-diagram-img')?.style.transform || ''`);
check(scrollTopAfter > scrollTopBefore + 20 && transformAfterWheel === transformBeforeWheel && !(await ev(`Boolean(document.querySelector('.diagram-fullscreen'))`)),
  "plain wheel over an inline diagram scrolls the chat instead of zooming", `${scrollTopBefore} -> ${scrollTopAfter}`);

// ---- 4. full-screen reader, gestures, source and scroll position ---------------------------
await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0]?.scrollIntoView({ block: 'center' })`);
await sleep(450);
const chatScrollBefore = await ev(`(() => { const el = document.querySelector('.stream'); return el ? el.scrollTop : 0; })()`);
const clickBox = JSON.parse(await ev(`(() => { const r = document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('.file-diagram').getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2, hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.className || '', y: r.y }); })()`));
await clickAt(clickBox.x, clickBox.y);
check(await until(`Boolean(document.querySelector('.diagram-fullscreen'))`, 3000, 100), "clicking the diagram opens the full-screen reader");
const fsInfo = JSON.parse(await ev(`(() => {
  const el = document.querySelector('.diagram-fullscreen');
  const img = el?.querySelector('.file-diagram-img');
  const r = img?.getBoundingClientRect();
  return JSON.stringify({ parent: el?.parentElement?.tagName || '', pos: el ? getComputedStyle(el).position : '', z: el ? getComputedStyle(el).zIndex : '', bodyOverflow: document.body.style.overflow, w: r?.width || 0, h: r?.height || 0, transform: img?.style.transform || '', imgWidth: img?.style.width || '', buttons: el ? [...el.querySelectorAll('button')].map(b => b.getAttribute('aria-label') || b.textContent.trim()) : [] });
})()`));
check(fsInfo.parent === "BODY" && fsInfo.pos === "fixed" && Number(fsInfo.z) > 10000, "full-screen layer portals to body above the app", JSON.stringify({ parent: fsInfo.parent, pos: fsInfo.pos, z: fsInfo.z }));
check(fsInfo.bodyOverflow === "hidden", "full-screen locks the page behind it");
check(fsInfo.h > 100 && fsInfo.w > 100 && /^[\d.]+px$/.test(fsInfo.imgWidth), "full-screen opens fitted at layout size", fsInfo.imgWidth);
check(fsInfo.buttons.some((b) => /close/i.test(b)) && fsInfo.buttons.some((b) => b === "source") && fsInfo.buttons.some((b) => /zoom in/i.test(b)),
  "full-screen keeps zoom, source and close controls", JSON.stringify(fsInfo.buttons));

const beforeFsZoom = fsInfo.w;
await ev(`document.querySelector('.diagram-fullscreen button[aria-label="fullscreen zoom in"]')?.click()`);
await sleep(200);
const afterFsZoom = JSON.parse(await ev(`(() => { const i = document.querySelector('.diagram-fullscreen .file-diagram-img'); return JSON.stringify({ w: i.getBoundingClientRect().width, style: i.style.width, transform: i.style.transform }); })()`));
check(afterFsZoom.w > beforeFsZoom * 1.1 && /^[\d.]+px$/.test(afterFsZoom.style), "full-screen zoom grows the layout width (vector stays crisp)", `${beforeFsZoom.toFixed(0)} -> ${afterFsZoom.w.toFixed(0)} (${afterFsZoom.style})`);

// ctrl-wheel (Mac trackpad pinch) zooms about the pointer
const fsBox = JSON.parse(await ev(`(() => { const r = document.querySelector('.diagram-fullscreen .file-diagram').getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width * 0.72, y: r.y + r.height * 0.38, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }); })()`));
await wheel(fsBox.x, fsBox.y, 0, -120, 2);
const afterPinch = JSON.parse(await ev(`(() => { const i = document.querySelector('.diagram-fullscreen .file-diagram-img'); const r = i.getBoundingClientRect(); return JSON.stringify({ w: r.width, left: r.left }); })()`));
const fsAfterWheel = await ev(`(() => { const i = document.querySelector('.diagram-fullscreen .file-diagram-img'); return i.getBoundingClientRect().width; })()`);
check(fsAfterWheel > afterFsZoom.w * 1.05, "ctrl-wheel/trackpad pinch zooms the full-screen diagram", `${afterFsZoom.w.toFixed(0)} -> ${fsAfterWheel.toFixed(0)}`);

// two-finger scroll pans in full-screen
const beforePan = await ev(`document.querySelector('.diagram-fullscreen .file-diagram-img').style.transform`);
await wheel(fsBox.x, fsBox.y, 0, 90);
const afterPan = await ev(`document.querySelector('.diagram-fullscreen .file-diagram-img').style.transform`);
check(afterPan !== beforePan, "two-finger scroll pans the full-screen diagram instead of zooming", `${beforePan} -> ${afterPan}`);

// source tab in full-screen
await ev(`([...document.querySelectorAll('.diagram-fullscreen .file-view-toggle .tool-tab')].find(b => /source/i.test(b.textContent)))?.click()`);
check(await until(`(document.querySelector('.diagram-fullscreen .file-source')?.textContent || '').includes('flowchart TD')`, 3000, 100), "full-screen source tab keeps the fence source");
await ev(`([...document.querySelectorAll('.diagram-fullscreen .file-view-toggle .tool-tab')].find(b => /diagram/i.test(b.textContent)))?.click()`);
check(await until(`Boolean(document.querySelector('.diagram-fullscreen .file-diagram-img'))`, 3000, 100), "full-screen diagram tab returns");
await key("Escape", "Escape", 27);
check(await until(`!document.querySelector('.diagram-fullscreen')`, 2000, 100), "Escape closes full-screen");
check((await ev(`document.body.style.overflow`)) === "", "closing full-screen releases the page scroll lock");
const chatScrollAfter = await ev(`(() => { const el = document.querySelector('.stream'); return el ? el.scrollTop : 0; })()`);
check(chatScrollAfter === chatScrollBefore, "closing full-screen returns to the same reading position", `${chatScrollBefore} -> ${chatScrollAfter}`);
check(await ev(`Boolean(document.querySelectorAll('.msg.agent .md-mermaid')[0]?.querySelector('.file-diagram-img'))`), "inline first diagram survives full-screen close");

// best-effort touch pinch in the full-screen reader (pointer events driven by real CDP touch)
let touchOk = false;
try {
  await ev(`document.querySelectorAll('.msg.agent .md-mermaid')[0].querySelector('.file-diagram')?.click()`);
  await sleep(200);
  if (await ev(`Boolean(document.querySelector('.diagram-fullscreen'))`)) {
    await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
    const before = await ev(`(() => { const i = document.querySelector('.diagram-fullscreen .file-diagram-img'); return i.getBoundingClientRect().width; })()`);
    const cx = 640, cy = 430;
    const pts = (a, b) => [{ x: cx - a, y: cy, id: 1 }, { x: cx + b, y: cy, id: 2 }];
    await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pts(40, 40) });
    await sleep(50);
    await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(100, 100) });
    await sleep(50);
    await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(150, 150) });
    await sleep(50);
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(150);
    const afterW = await ev(`(() => { const i = document.querySelector('.diagram-fullscreen .file-diagram-img'); return i.getBoundingClientRect().width; })()`);
    await send("Emulation.setTouchEmulationEnabled", { enabled: false });
    touchOk = afterW > before * 1.1;
    await key("Escape", "Escape", 27);
  }
} catch (e) {
  try { await send("Emulation.setTouchEmulationEnabled", { enabled: false }); } catch { /* ignore */ }
  if (await ev(`Boolean(document.querySelector('.diagram-fullscreen'))`)) await key("Escape", "Escape", 27);
}
check(touchOk, "two-finger pinch zooms the full-screen diagram on touch");

// ---- 5. interrupted unclosed fence: status + source, never final ---------------------------
await ev(`fetch('/api/sessions/' + ${JSON.stringify(SID)} + '/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '[mermaid-interrupt-probe]' }) })`);
check(await until(`document.querySelectorAll('.msg.agent .md-mermaid').length === 3`, 10000, 150), "interrupted probe adds its diagram block");
await sleep(500);
const intr = JSON.parse(await ev(`(() => {
  const roots = [...document.querySelectorAll('.msg.agent .md-mermaid')];
  const root = roots[roots.length - 1];
  const img = root.querySelector('.file-diagram-img');
  return JSON.stringify({ status: root.querySelector('.diagram-status')?.textContent || '', error: root.querySelector('.tool-error')?.textContent || '', hasUrl: Boolean(img), loading: (root.querySelector('.tool-note')?.textContent || '') });
})()`));
check(/generation stopped|stopped before/i.test(intr.status) && !intr.error && !/loading diagram/.test(intr.loading),
  "turn ending mid-fence reports interrupted, not loading or final", JSON.stringify(intr));
await ev(`(() => { const roots = [...document.querySelectorAll('.msg.agent .md-mermaid')]; const root = roots[roots.length - 1]; [...root.querySelectorAll('.file-view-toggle .tool-tab')].find(b => /source/i.test(b.textContent))?.click(); })()`);
check(await until(`(() => { const roots = [...document.querySelectorAll('.msg.agent .md-mermaid')]; return (roots[roots.length - 1]?.querySelector('.file-source')?.textContent || '').includes('Partial'); })()`, 3000, 100),
  "interrupted block retains its source");

// ---- 6. valid streaming preview followed by an invalid final fence must not stay as final ----
await ev(`fetch('/api/sessions/' + ${JSON.stringify(SID)} + '/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '[mermaid-bad-final-probe]' }) })`);
check(await until(`document.querySelectorAll('.msg.agent .md-mermaid').length === 4`, 10000, 150), "bad-final probe adds its diagram block");
check(await until(`(() => { const roots = [...document.querySelectorAll('.msg.agent .md-mermaid')]; const r = roots[roots.length - 1]; return Boolean(r?.querySelector('.tool-error')) && !r.querySelector('.file-diagram-img'); })()`, 8000, 120),
  "closed invalid final fence removes the stale streaming preview");
const bad = JSON.parse(await ev(`(() => { const roots = [...document.querySelectorAll('.msg.agent .md-mermaid')]; const r = roots[roots.length - 1]; const blob = r.querySelector('.file-diagram-img'); return JSON.stringify({ error: r.querySelector('.tool-error')?.textContent || '', hasPreview: Boolean(blob), note: r.querySelector('.md-mermaid-error-note')?.textContent || '', before: (document.querySelector('.msg.agent .md')?.innerText || '').includes('bad final before') }); })()`));
check(bad.error.length > 5 && !bad.hasPreview && /source/i.test(bad.note), "final invalid diagram explains itself and keeps source available", JSON.stringify(bad));
await ev(`(() => { const roots = [...document.querySelectorAll('.msg.agent .md-mermaid')]; const r = roots[roots.length - 1]; [...r.querySelectorAll('.file-view-toggle .tool-tab')].find(b => /source/i.test(b.textContent))?.click(); })()`);
check(await until(`(() => { const roots = [...document.querySelectorAll('.msg.agent .md-mermaid')]; return (roots[roots.length - 1]?.querySelector('.file-source')?.textContent || '').includes('not a diagram line'); })()`, 3000, 100),
  "invalid final block still exposes the exact source");

console.log(`\n${fail ? "FAIL" : "GREEN"} — ${pass} passed, ${fail} failed`);
await ws.close();
process.exit(fail ? 1 : 0);

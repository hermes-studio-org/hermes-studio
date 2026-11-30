import "../../packages/shared/src/env-alias.mjs"; // env-alias: mirror legacy AGENTUS_* -> HERMES_STUDIO_*
// #124 — real-browser sweep for the shared image lightbox.
//
// Proves the two chat/preview entry points actually open ONE viewer, and that the viewer's
// geometry, dismissal, wheel/pointer/keyboard zoom and failure placeholder behave in a real
// browser. Run against an isolated instance, never live:
//   npm run image-lightbox-sweep
//
// Prerequisites (never live :8788): an isolated Studio instance on :8907 with the QA account
// below, and a Chromium/Edge CDP endpoint on :9333. Override with HERMES_STUDIO_BASE / CDP_URL.
// The script refuses to run against the live port so a mistyped env cannot write QA sessions into
// the operator's cockpit.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const CDP = process.env.CDP_URL || "http://127.0.0.1:9333";
const BASE = process.env.HERMES_STUDIO_BASE || "http://127.0.0.1:8907";
if (/(^|:\/\/[^\/]*:)8788(\/|$)/.test(BASE) || BASE.includes(":8788")) {
  console.error(`refusing to run the image-lightbox sweep against the live cockpit: ${BASE}`);
  process.exit(2);
}
const USER = process.env.HERMES_STUDIO_USER || "lightboxqa";
const PASS = process.env.HERMES_STUDIO_PASS || "lightbox-pass-1";
const QA = process.env.LIGHTBOX_QA_DIR || path.join(os.homedir(), ".hermes/cache/scratch/studio-lightbox-qa");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  ok ? pass++ : fail++;
};

// ---- fixtures: real PNG bytes, a real http origin for the remote URL, a missing URL ---------
fs.mkdirSync(QA, { recursive: true });
function writePng(file, w, h, rgb) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(4); head.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE((zlib.crc32 ? zlib.crc32(body) : crc32(body)) >>> 0, 0);
    return Buffer.concat([head, body, crc]);
  };
  function crc32(buf) {
    let c = ~0;
    for (const byte of buf) { c ^= byte; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); }
    return (~c) >>> 0;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3)]);
  for (let x = 0; x < w; x++) { row[x * 3 + 1] = rgb[0]; row[x * 3 + 2] = rgb[1]; row[x * 3 + 3] = rgb[2]; }
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]));
}
const SHOT = path.join(QA, "shot.png");
writePng(SHOT, 320, 200, [32, 130, 210]);
const NOTES = path.join(QA, "notes.md");
fs.writeFileSync(NOTES, `# fixture\n\n![local note image](${SHOT})\n`);
const remotePng = path.join(QA, "remote.png");
writePng(remotePng, 240, 160, [210, 90, 70]);
const remoteBytes = fs.readFileSync(remotePng);
const imageHost = http.createServer((req, res) => {
  if (new URL(req.url, "http://127.0.0.1").pathname === "/remote.png") {
    res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }); res.end(remoteBytes);
  } else {
    res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store" }); res.end("not found");
  }
});
await new Promise((r) => imageHost.listen(9335, "127.0.0.1", r));
// Unique URL per run: Chrome caches a *decoded* broken image against the bare URL, which made
// an earlier fixture's malformed PNG poison later runs even after the bytes were fixed.
const runNonce = Date.now();
const REMOTE = `http://127.0.0.1:9335/remote.png?run=${runNonce}`;
const MISSING = `http://127.0.0.1:9335/missing.png?run=${runNonce}`;

// ---- CDP plumbing --------------------------------------------------------------------------
const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const waiting = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) {
    const x = waiting.get(m.id); waiting.delete(m.id);
    m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result);
  }
};
const send = (method, params = {}) => new Promise((res, rej) => {
  const mid = ++id; waiting.set(mid, { res, rej });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr) => (await send("Runtime.evaluate", {
  expression: expr, returnByValue: true, awaitPromise: true,
})).result.value;
const goto = async (url) => { await send("Page.navigate", { url }); await sleep(2200); };
const clickAt = async (x, y, count = 1) => {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: count });
  await sleep(30);
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: count });
  await sleep(120);
};
const dblclickAt = async (x, y) => {
  // Chrome needs a real 1-then-2 click sequence; a lone clickCount:2 event is not a dblclick.
  await clickAt(x, y, 1);
  await clickAt(x, y, 2);
};
const key = async (name, code, vk, text) => {
  const params = { key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(text ? { text } : {}) };
  await send("Input.dispatchKeyEvent", { type: "keyDown", ...params });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
  await sleep(80);
};
const info = async () => JSON.parse(await ev(`(() => {
  const el = document.querySelector('.studio-lightbox');
  if (!el) return JSON.stringify({ open: false });
  const fig = el.querySelector('.studio-lightbox-figure');
  const stage = el.querySelector('.studio-lightbox-stage');
  const r = stage.getBoundingClientRect();
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  const cs = getComputedStyle(el);
  return JSON.stringify({
    open: true, src: fig?.getAttribute('src') || '', alt: fig?.getAttribute('alt') || '',
    transform: fig?.style.transform || '', natural: [fig?.naturalWidth || 0, fig?.naturalHeight || 0],
    position: cs.position, zIndex: cs.zIndex, background: cs.backgroundColor,
    hitClass: hit ? String(hit.className || hit.tagName) : '', hitInside: !!hit?.closest?.('.studio-lightbox'),
    parent: el.parentElement?.tagName || '',
    error: el.querySelector('.studio-lightbox-error')?.textContent || '',
    actionHref: el.querySelector('.studio-lightbox-bar a')?.getAttribute('href') || '',
  });
})()`));
const scaleOf = (v) => Number(/scale\(([-\d.]+)\)/.exec(v?.transform || "")?.[1] ?? 0);
const offsetOf = (v) => {
  const m = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(v?.transform || "");
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
};
const clickImage = async (predicate) => {
  const box = JSON.parse(await ev(`(() => {
    const img = [...document.querySelectorAll('img[data-lightbox-src]')].find(${predicate});
    if (!img) return JSON.stringify({ found: false });
    img.scrollIntoView({ block: 'center' });
    const r = img.getBoundingClientRect();
    return JSON.stringify({ found: true, x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height });
  })()`));
  if (!box.found) return false;
  await sleep(150);
  const fresh = JSON.parse(await ev(`(() => {
    const img = [...document.querySelectorAll('img[data-lightbox-src]')].find(${predicate});
    const r = img.getBoundingClientRect();
    return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
  })()`));
  await clickAt(fresh.x, fresh.y);
  await sleep(350);
  return true;
};

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1300, height: 900, deviceScaleFactor: 1, mobile: false });
await goto(BASE);

// ---- login + an isolated mock session whose cwd holds the local PNG -------------------------
const loginStatus = await ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},
  body:JSON.stringify({username:${JSON.stringify(USER)},password:${JSON.stringify(PASS)}})}).then(r=>r.status)`);
check("isolated instance login", loginStatus === 200, `status ${loginStatus}`);
const created = await ev(`fetch('/api/sessions',{method:'POST',headers:{'content-type':'application/json'},
  body:JSON.stringify({backend:'mock',cwd:${JSON.stringify(QA)},title:'lightbox sweep'})}).then(r=>r.json())`);
const sid = created?.session?.id ?? created?.id;
check("created mock session in fixture cwd", Boolean(sid), JSON.stringify(created).slice(0, 100));
await goto(BASE);
await ev(`(() => { const row = [...document.querySelectorAll('.session-item')]
  .find(r => (r.textContent || '').includes('lightbox sweep')); if (row) row.click(); return Boolean(row); })()`);
await sleep(1800);

// A real markdown answer gives us a real React <Markdown> node with its delegated handler.
await ev(`window.__cockpit.sendPrompt(${JSON.stringify(sid)}, 'hello lightbox')`);
await sleep(2500);
const mdReady = await ev(`Boolean(document.querySelector('.md'))`);
check("chat rendered a markdown message", mdReady === true);

// The mock answer exercises links / code / tables with NO changes from this issue.
const untouched = JSON.parse(await ev(`(() => { const md = document.querySelector('.md');
  return JSON.stringify({
    link: md?.querySelector('a[href^="https://example.com"]')?.getAttribute('target') || '',
    copy: Boolean(md?.querySelector('.md-code button[data-copy]')),
    table: Boolean(md?.querySelector('.md-table-bar')),
    rows: md?.querySelectorAll('table tr').length || 0,
  }); })()`));
check("markdown link still opens a new tab", untouched.link === "_blank", JSON.stringify(untouched));
check("markdown code block still has its copy button", untouched.copy === true);
check("markdown table still gets its sorter", untouched.table === true && untouched.rows >= 3, JSON.stringify(untouched));

// Swap that node's HTML for the issue fixture. The listener lives on the .md container, so
// this drives the exact chat code path without needing an agent to emit this particular text.
const fixture = [
  `![remote image](${REMOTE})`, "", `![local image](${SHOT})`, "", `![broken image](${MISSING})`, "",
  `[plain link](https://example.com/docs)`, "", "```ts", "const x = 1;", "```", "",
  "| a | b |", "| --- | --- |", "| 1 | 2 |", "",
  `[![linked image](${REMOTE})](https://example.com/target)`,
].join("\n");
const html = await ev(`window.__renderMarkdown(${JSON.stringify(fixture)}, ${JSON.stringify(QA)})`);
const imageShape = JSON.parse(await ev(`(() => {
  const doc = new DOMParser().parseFromString(${JSON.stringify(html)}, 'text/html');
  const remote = [...doc.querySelectorAll('img[data-lightbox-src]')]
    .find(i => i.getAttribute('data-lightbox-src') === ${JSON.stringify(REMOTE)});
  return JSON.stringify({ tagged: Boolean(remote), wrapped: Boolean(remote?.closest('a')),
    local: Boolean(doc.querySelector('img[src^="/api/fs/raw"]')) });
})()`));
check("remote markdown image tagged, not wrapped in an anchor",
  imageShape.tagged && !imageShape.wrapped, JSON.stringify(imageShape));
check("local markdown image uses the byte endpoint, no md-img-link wrapper",
  imageShape.local && !html.includes("md-img-link"), html.slice(0, 180));
check("image inside a real link stays a link",
  /<a[^>]*example\.com\/target[^>]*><img[^>]*data-lightbox-src/.test(html));
await ev(`document.querySelector('.md').innerHTML = ${JSON.stringify(html)}`);
await sleep(250);
await ev(`[...document.querySelectorAll('.md img[data-lightbox-src]')]
  .forEach(i => new Promise(r => { if (i.complete) r(); else { i.onload = r; i.onerror = r; } }))`);
await sleep(300);

// ---- ① remote image in chat -----------------------------------------------------------------
check("clicked remote chat image", await clickImage(`i => i.src === ${JSON.stringify(REMOTE)}`));
let v = await info();
check("remote image opened the lightbox", v.open === true && v.src === REMOTE, JSON.stringify(v).slice(0, 200));
check("viewer portals to body with fixed dark mask above the app",
  v.parent === "BODY" && v.position === "fixed" && Number(v.zIndex) > 10000 && /rgba\(5, 8, 11/.test(v.background),
  `${v.parent}/${v.position}/${v.zIndex}/${v.background}`);
check("image loaded at natural size and centred (centre hit test)",
  v.natural[0] === 240 && v.natural[1] === 160 && v.hitInside === true,
  `${v.natural} hit=${v.hitClass}`);
check("secondary 'open original in a new tab' action present",
  v.actionHref === REMOTE, v.actionHref);
const fitRemote = scaleOf(v);
check("opened at a fit-to-window scale", fitRemote > 1, `scale ${fitRemote}`);
if (process.env.LIGHTBOX_SCREENSHOT) {
  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(process.env.LIGHTBOX_SCREENSHOT, Buffer.from(shot.data, "base64"));
  console.log(`screenshot: ${process.env.LIGHTBOX_SCREENSHOT}`);
}

// wheel zoom about the cursor
await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 650, y: 450, button: "none", buttons: 0 });
await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 650, y: 450, deltaX: 0, deltaY: -240, button: "none", buttons: 0 });
await sleep(150);
const zoomed = await info();
check("wheel zooms in around the pointer", scaleOf(zoomed) > fitRemote * 1.1,
  `${fitRemote.toFixed(2)} -> ${scaleOf(zoomed).toFixed(2)}`);
check("wheel zoom moves the image toward the cursor (offset changed)",
  offsetOf(zoomed).some((n) => Math.abs(n) > 0.5), JSON.stringify(offsetOf(zoomed)));

// drag to pan
const beforePan = offsetOf(zoomed);
await send("Input.dispatchMouseEvent", { type: "mousePressed", x: 650, y: 450, button: "left", buttons: 1, clickCount: 1 });
for (const [x, y] of [[690, 470], [730, 490]]) {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
  await sleep(40);
}
await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 730, y: 490, button: "left", buttons: 0, clickCount: 1 });
await sleep(150);
const panned = offsetOf(await info());
check("drag pans the zoomed image", panned[0] > beforePan[0] + 50 && panned[1] > beforePan[1] + 20,
  `${JSON.stringify(beforePan)} -> ${JSON.stringify(panned)}`);
check("panning does not close the lightbox", (await info()).open === true);

// double-click 1:1 <-> fit (reset first: after wheel+pan we are in neither state)
await key("0", "Digit0", 48, "0");
await dblclickAt(650, 450);
const oneToOne = await info();
check("double-click switches to 1:1", Math.abs(scaleOf(oneToOne) - 1) < 0.01 && offsetOf(oneToOne).every((n) => Math.abs(n) < 1),
  `scale ${scaleOf(oneToOne)} offset ${JSON.stringify(offsetOf(oneToOne))} ${JSON.stringify(oneToOne).slice(0, 200)}`);
await dblclickAt(650, 450);
const backToFit = await info();
check("second double-click returns to fit", Math.abs(scaleOf(backToFit) - fitRemote) < 0.05, `scale ${scaleOf(backToFit)}`);

// keyboard + / - / 0
await key("+", "Equal", 187, "+");
const plus = scaleOf(await info());
check("+ zooms in", plus > fitRemote * 1.1, `${fitRemote.toFixed(2)} -> ${plus.toFixed(2)}`);
await key("-", "Minus", 189, "-");
const minus = scaleOf(await info());
check("- zooms out", minus < plus * 0.9, `${plus.toFixed(2)} -> ${minus.toFixed(2)}`);
await key("0", "Digit0", 48, "0");
const zero = await info();
check("0 resets to fit and centre", Math.abs(scaleOf(zero) - fitRemote) < 0.01 && offsetOf(zero).every((n) => Math.abs(n) < 1),
  `scale ${scaleOf(zero)} offset ${JSON.stringify(offsetOf(zero))}`);

// Esc closes, and the inner capture handler keeps outer layers untouched
await key("Escape", "Escape", 27);
check("Escape closes the viewer", (await info()).open === false);

// ---- ② local image in chat: same viewer, byte-stream src ------------------------------------
check("clicked local chat image", await clickImage(`i => i.src.includes('/api/fs/raw')`));
v = await info();
check("local image opened the SAME viewer with the raw byte URL",
  v.open === true && v.src.includes("/api/fs/raw?path=") && v.natural[0] === 320, JSON.stringify(v).slice(0, 200));
// backdrop dismissal with a real pointer
await clickAt(12, 12);
check("clicking the dark mask closes the viewer", (await info()).open === false);

// ---- ③ loading failure shows a placeholder, never an empty layer ----------------------------
check("clicked failing image", await clickImage(`i => i.src.includes('missing.png')`));
const failed = await info();
check("failed load shows an error placeholder with the original-file link",
  failed.open === true && /couldn't load this image/.test(failed.error) && failed.actionHref === MISSING,
  JSON.stringify(failed).slice(0, 220));
check("failed load does not leave an empty <img> layer",
  await ev(`!document.querySelector('.studio-lightbox-figure')`));
await key("Escape", "Escape", 27);

// ---- ④ FilePreview image opens the same viewer ----------------------------------------------
await ev(`(() => { const b = document.querySelector('.chat-head button[aria-label="file browser"]'); if (b) b.click(); return Boolean(b); })()`);
await sleep(1200);
await ev(`(() => { const b = document.querySelector('.file-bar button[aria-label="refresh"]')
  || [...document.querySelectorAll('.file-bar button')].pop(); if (b) b.click(); return true; })()`);
await sleep(1300);
const openedFile = await ev(`(() => {
  const row = [...document.querySelectorAll('.file-row')].find(r => (r.textContent || '').includes('shot.png'));
  if (!row) return false; row.click(); return true;
})()`);
check("opened shot.png in FilePreview", openedFile === true);
await sleep(1000);
const previewImg = JSON.parse(await ev(`(() => { const i = document.querySelector('.file-image-wrap .file-image');
  if (!i) return JSON.stringify({found:false}); const r = i.getBoundingClientRect();
  return JSON.stringify({found:true,x:r.x+r.width/2,y:r.y+r.height/2}); })()`));
check("FilePreview shows the image", previewImg.found === true);
await clickAt(previewImg.x, previewImg.y);
await sleep(350);
v = await info();
check("FilePreview image opens the shared viewer with its raw byte URL",
  v.open === true && v.src.includes("/api/fs/raw?path=") && v.src.includes("shot.png"), JSON.stringify(v).slice(0, 180));
await key("Escape", "Escape", 27);

// a markdown FILE opened in the panel uses the same renderer + same delegated click handler
const openedNotes = await ev(`(() => {
  const row = [...document.querySelectorAll('.file-row')].find(r => (r.textContent || '').includes('notes.md'));
  if (!row) return false; row.click(); return true;
})()`);
await sleep(900);
const noteClicked = await ev(`(() => { const i = document.querySelector('.file-md img[data-lightbox-src]');
  if (!i) return false; i.click(); return true; })()`);
await sleep(300);
v = await info();
check("image inside a previewed markdown file opens the same viewer",
  openedNotes === true && noteClicked === true && v.open === true && v.src.includes("/api/fs/raw"),
  JSON.stringify(v).slice(0, 180));
await key("Escape", "Escape", 27);

// linked image in a markdown link keeps link behaviour (no lightbox hijack)
check("linked markdown image does not open the viewer", await (async () => {
  const box = await ev(`(() => { const a = [...document.querySelectorAll('.md a')]
    .find(x => (x.getAttribute('href')||'').includes('example.com/target'));
    if (!a) return 'missing'; const img = a.querySelector('img'); if (!img) return 'no img';
    const r = img.getBoundingClientRect(); return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2}); })()`);
  if (box === "missing" || box === "no img") return false;
  const p = JSON.parse(box);
  await clickAt(p.x, p.y);
  return (await info()).open === false;
})());

// ---- ⑤ geometry sweep at desktop / tablet / phone / short window ---------------------------
for (const [label, width, height] of [["desktop", 1300, 900], ["tablet", 800, 600], ["phone", 390, 844], ["short", 900, 420]]) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
  await sleep(200);
  await ev(`(() => { const img = [...document.querySelectorAll('img[data-lightbox-src]')]
    .find(i => i.src.includes('/api/fs/raw')); if (img) img.click(); return Boolean(img); })()`);
  await sleep(250);
  const g = await info();
  const geom = JSON.parse(await ev(`(() => { const s = document.querySelector('.studio-lightbox-stage').getBoundingClientRect();
    const f = document.querySelector('.studio-lightbox-figure');
    if (!f) return JSON.stringify({figureCentre:[-1,-1]});
    const fr = f.getBoundingClientRect();
    return JSON.stringify({stage:[s.x,s.y,s.width,s.height], figureCentre:[fr.x+fr.width/2,fr.y+fr.height/2]}); })()`));
  const [cx, cy] = geom.figureCentre;
  const inside = cx > 0 && cy > 0 && cx < width && cy < height;
  check(`${label} ${width}x${height}: image centred, visible and hit-testable`,
    g.open === true && g.hitInside === true && inside, `centre ${geom.figureCentre} hit=${g.hitClass}`);
  await key("Escape", "Escape", 27);
}
await send("Emulation.setDeviceMetricsOverride", { width: 1300, height: 900, deviceScaleFactor: 1, mobile: false });

// ---- ⑥ Escape closes ONLY the innermost layer -----------------------------------------------
// A real drawer with a real draft is the outer layer. The lightbox registers Escape in the capture
// phase and stops it; a later refactor to bubble registration would close BOTH here and fail.
await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
await sleep(250);
await ev(`(() => { const b = document.querySelector('.menu-btn[aria-label="sessions"]'); if (b) b.click(); return Boolean(b); })()`);
await sleep(350);
check("outer session drawer opened", await ev(`Boolean(document.querySelector('aside.sidebar.open'))`));
const draftMark = `esc-draft-${runNonce}`;
await ev(`(() => {
  const t = document.querySelector('.composer textarea');
  if (!t) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(t, ${JSON.stringify(draftMark)});
  t.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
const draftBefore = await ev(`document.querySelector('.composer textarea')?.value || ''`);
check("draft typed into the outer layer", draftBefore === draftMark, draftBefore);
await ev(`(() => { const img = [...document.querySelectorAll('img[data-lightbox-src]')]
  .find(i => i.src.includes('/api/fs/raw')); if (img) img.click(); return Boolean(img); })()`);
await sleep(300);
check("lightbox opened above the drawer", (await info()).open === true);
await key("Escape", "Escape", 27);
const innerClosed = (await info()).open === false;
const drawerStill = await ev(`Boolean(document.querySelector('aside.sidebar.open'))`);
const draftAfter = await ev(`document.querySelector('.composer textarea')?.value || ''`);
check("Escape closed only the lightbox — drawer and draft survived",
  innerClosed && drawerStill && draftAfter === draftMark,
  `closed=${innerClosed} drawer=${drawerStill} draft=${JSON.stringify(draftAfter)}`);
await key("Escape", "Escape", 27);
check("a second Escape closes the outer drawer", await ev(`!document.querySelector('aside.sidebar.open')`));
await send("Emulation.setDeviceMetricsOverride", { width: 1300, height: 900, deviceScaleFactor: 1, mobile: false });

// ---- ⑦ two-finger pinch via real CDP touch events (best effort) ----------------------------
let touch = "UNVERIFIED";
try {
  await ev(`(() => { const img = [...document.querySelectorAll('img[data-lightbox-src]')]
    .find(i => i.src.includes('/api/fs/raw')); if (img) img.click(); return Boolean(img); })()`);
  await sleep(200);
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
  const before = scaleOf(await info());
  const cx = 650, cy = 430;
  const pts = (a, b) => [{ x: cx - a, y: cy, id: 1 }, { x: cx + b, y: cy, id: 2 }];
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pts(40, 40) });
  await sleep(60);
  await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(120, 120) });
  await sleep(60);
  await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(160, 160) });
  await sleep(60);
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(150);
  const after = scaleOf(await info());
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  if (after > before * 1.2) { check("two-finger pinch zooms in", true, `${before.toFixed(2)} -> ${after.toFixed(2)}`); touch = "VERIFIED"; }
  else { touch = "FAILED"; check("two-finger pinch zooms in", false, `${before.toFixed(2)} -> ${after.toFixed(2)}`); }
} catch (e) {
  try { await send("Emulation.setTouchEmulationEnabled", { enabled: false }); } catch { /* ignore */ }
  // Pinch is a core acceptance item, never an optional skip: an UNVERIFIED run must be RED.
  touch = "FAILED";
  check("two-finger pinch zooms in", false, `CDP touch events could not drive it: ${String(e).slice(0, 160)}`);
}
if ((await info()).open) await key("Escape", "Escape", 27);

console.log(`\n${pass} passed, ${fail} failed · touch: ${touch} · ${BASE} via ${CDP}`);
await ws.close();
imageHost.close();
process.exit(fail ? 1 : 0);

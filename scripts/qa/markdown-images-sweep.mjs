// Chat markdown image layout sweep (#188; real browser via CDP).
// Usage: CDP=http://127.0.0.1:9222 PORT=8901 node scripts/qa/markdown-images-sweep.mjs
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";

const CDP = process.env.CDP || "http://127.0.0.1:9222";
const PORT = Number(process.env.PORT || 8901);
const BASE = `http://127.0.0.1:${PORT}`;
const WORK = process.env.FIXTURE_DIR || "/tmp/agentus-qa-images";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function check(ok, what, detail = "") {
  if (ok) { pass += 1; console.log(`  ok   ${what}${detail ? `  — ${detail}` : ""}`); }
  else { fail += 1; console.log(`  FAIL ${what}${detail ? `  — ${detail}` : ""}`); }
}

// ---- fixtures -----------------------------------------------------------------------------
fs.mkdirSync(WORK, { recursive: true });
function pngBuffer(w, h, rgb) {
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
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3)]);
  for (let x = 0; x < w; x++) { row[x * 3 + 1] = rgb[0]; row[x * 3 + 2] = rgb[1]; row[x * 3 + 3] = rgb[2]; }
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const defs = {
  "img-small.png": [64, 48, [40, 120, 200]],
  "img-wide.png": [1600, 900, [200, 100, 40]],
  "img-portrait.png": [600, 900, [60, 170, 90]],
  "img-long.png": [700, 4000, [130, 70, 190]],
  "img-pair1.png": [200, 150, [210, 60, 110]],
  "img-pair2.png": [220, 160, [50, 160, 170]],
  "img-explained.png": [240, 160, [170, 150, 40]],
  "img-after.png": [240, 160, [90, 90, 190]],
  "img-link.png": [160, 120, [120, 120, 120]],
};
for (const [name, [w, h, rgb]] of Object.entries(defs)) fs.writeFileSync(path.join(WORK, name), pngBuffer(w, h, rgb));
const remoteBytes = pngBuffer(1600, 900, [220, 120, 30]);
const remoteHost = http.createServer((req, res) => {
  if (new URL(req.url, "http://127.0.0.1").pathname === "/remote-wide.png") {
    res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }); res.end(remoteBytes);
  } else { res.writeHead(404); res.end("not found"); }
});
await new Promise((r) => remoteHost.listen(9341, "127.0.0.1", r));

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
    const w = waiting.get(m.id); waiting.delete(m.id);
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
  while (Date.now() < end) { if (await ev(expr).catch(() => false)) return true; await sleep(step); }
  return false;
};
const clickAt = async (x, y) => {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await sleep(30);
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(200);
};
const key = async (name, code, vk) => {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await sleep(80);
};
const wheel = async (x, y, deltaX, deltaY) => {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
  await send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY, button: "none", buttons: 0 });
  await sleep(160);
};
const centreSelector = async (sel) => {
  await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); const s = document.querySelector('.stream'); if (!el || !s) return false; const r = el.getBoundingClientRect(); const sr = s.getBoundingClientRect(); s.scrollTop += (r.top - sr.top) - (sr.height - r.height) / 2; return true; })()`);
  await sleep(220);
  return JSON.parse(await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return JSON.stringify({ found: false }); const r = el.getBoundingClientRect(); return JSON.stringify({ found: true, x: r.x + r.width / 2, y: r.y + r.height / 2, top: r.top, hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.className || '' }); })()`));
};
const lbInfo = async () => JSON.parse(await ev(`(() => {
  const el = document.querySelector('.studio-lightbox');
  if (!el) return JSON.stringify({ open: false });
  const fig = el.querySelector('.studio-lightbox-figure');
  const stage = el.querySelector('.studio-lightbox-stage');
  const fr = fig?.getBoundingClientRect(); const sr = stage?.getBoundingClientRect();
  return JSON.stringify({ open: true, src: fig?.getAttribute('src') || '', transform: fig?.style.transform || '', scale: Number(/scale\\(([-\\d.]+)\\)/.exec(fig?.style.transform || '')?.[1] || 0), x: Number(/translate\\(([-\\d.]+)px/.exec(fig?.style.transform || '')?.[1] || 0), y: Number(/translate\\([^,]+, ([-\\d.]+)px\\)/.exec(fig?.style.transform || '')?.[1] || 0), top: fr ? fr.top : 0, bottom: fr ? fr.bottom : 0, w: fr?.width || 0, h: fr?.height || 0, stageW: sr?.width || 0, stageH: sr?.height || 0, hint: el.querySelector('.studio-lightbox-hint')?.textContent || '', natural: [fig?.naturalWidth || 0, fig?.naturalHeight || 0] });
})()`));

await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
console.log(`== markdown images sweep @ :${PORT} ==`);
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
const promptStatus = await ev(`fetch('/api/sessions/' + ${JSON.stringify(SID)} + '/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '[image-probe]' }) }).then(r => r.status)`);
check(promptStatus === 202, "image probe accepted", String(promptStatus));
check(await until(`(document.querySelector('.msg.agent .md')?.innerText || '').includes('image probe end') && document.querySelectorAll('.msg.agent .md img.md-img').length >= 10`, 15000, 150),
  "image probe reply rendered with all images");
check(await until(`[...document.querySelectorAll('.msg.agent .md img.md-img')].every(i => i.complete && i.naturalWidth > 0)`, 10000, 150),
  "all local and remote images loaded");

const stats = JSON.parse(await ev(`(() => {
  const md = document.querySelector('.msg.agent .md');
  const col = md.getBoundingClientRect().width;
  const rows = [...md.querySelectorAll('img.md-img')].map((img) => {
    const r = img.getBoundingClientRect();
    const note = img.nextElementSibling?.classList?.contains('md-img-long-note') ? img.nextElementSibling : null;
    return { alt: img.alt, natW: img.naturalWidth, natH: img.naturalHeight, w: r.width, h: r.height, x: r.x, y: r.y, dataImage: img.dataset.mdImage || '', dataLong: img.dataset.mdLong || '', inAnchor: Boolean(img.closest('a')), note: note?.textContent || '', group: img.closest('.md-image-group') ? [...img.closest('.md-image-group').querySelectorAll('img')].map(i => i.alt) : null };
  });
  const groups = [...md.querySelectorAll('.md-image-group')].map(g => [...g.querySelectorAll('img')].map(i => i.alt));
  const explainedP = md.querySelector('img[alt="explained"]')?.closest('p');
  const explainedInGroup = Boolean(explainedP?.closest('.md-image-group'));
  return JSON.stringify({ col, vh: innerHeight, rows, groups, explainedInGroup, explainedText: explainedP?.textContent || '' });
})()`));
const byAlt = Object.fromEntries(stats.rows.map((r) => [r.alt, r]));
check(stats.rows.every((r) => r.dataImage === "true"), "every chat image is marked for the new layout, local and remote");
check(byAlt["small"].w <= byAlt["small"].natW + 3 && byAlt["small"].h <= byAlt["small"].natH + 3,
  "small image is not upscaled", `${byAlt["small"].w.toFixed(1)}x${byAlt["small"].h.toFixed(1)} natural ${byAlt["small"].natW}x${byAlt["small"].natH}`);
for (const alt of ["wide", "remote wide"]) {
  const r = byAlt[alt];
  const ratioOk = Math.abs(r.w / r.h - r.natW / r.natH) < 0.05;
  check(r.w <= 482 && r.w <= stats.col + 1 && r.h <= stats.vh * 0.4 + 4 && ratioOk,
    `${alt} image is bounded in width and height without stretching`, `${r.w.toFixed(0)}x${r.h.toFixed(0)} (col ${stats.col.toFixed(0)}, 40vh ${(stats.vh * 0.4).toFixed(0)})`);
}
{
  const r = byAlt["portrait"];
  check(r.h <= stats.vh * 0.4 + 4 && Math.abs(r.w / r.h - r.natW / r.natH) < 0.05 && r.w < r.natW,
    "portrait photo is capped by height, preserving aspect", `${r.w.toFixed(0)}x${r.h.toFixed(0)} natural ${r.natW}x${r.natH}`);
}
{
  const r = byAlt["long screenshot"];
  check(r.h <= stats.vh * 0.4 + 4 && r.w > 300 && r.dataLong === "true" && /查看长图/.test(r.note),
    "long screenshot stays compact, readable-width and carries an explicit 查看长图 hint", `${r.w.toFixed(0)}x${r.h.toFixed(0)} note=${JSON.stringify(r.note)}`);
  check(await ev(`Boolean(document.querySelector('img[alt="long screenshot"]')?.nextElementSibling?.querySelector('button.md-img-long-open'))`),
    "the long-image hint is a real button");
}
check(stats.groups.length === 1 && stats.groups[0].join("|") === "pair one|pair two",
  "only adjacent image-only paragraphs are grouped, in order", JSON.stringify(stats.groups));
check(!stats.groups.flat().includes("explained") && !stats.groups.flat().includes("after caption") && /caption stays with its image/.test(stats.explainedText),
  "prose between/inside images keeps each image with its own paragraph", JSON.stringify({ explainedInGroup: stats.explainedInGroup, text: stats.explainedText }));
check(byAlt["linked image"].inAnchor === true && byAlt["linked image"].note === "",
  "a linked image stays inside its link and gets no long-image button");

// ---- long screenshot opens at top, fit-to-width, can switch modes ---------------------------
await sleep(900);
const hintBox = await centreSelector("button.md-img-long-open");
check(hintBox.found === true && hintBox.y > 80 && hintBox.y < 820, "long-image hint button is visible to click", JSON.stringify(hintBox));
const scrollBefore = await ev(`document.querySelector('.stream')?.scrollTop || 0`);
await clickAt(hintBox.x, hintBox.y);
await sleep(450);
let v = await lbInfo();
check(v.open === true && (v.src || "").includes("img-long.png"), "查看长图 opens the shared lightbox for the long image", JSON.stringify({ open: v.open, src: v.src || "" }));
const widthScale = (v.stageW - 24) / 700;
check(Math.abs(v.scale - widthScale) < widthScale * 0.05, "long image opens fit-to-width", `scale ${v.scale.toFixed(3)} expected ~${widthScale.toFixed(3)}`);
check(v.top >= -2 && v.top <= 24, "long image opens at the top instead of the middle", `top ${v.top.toFixed(1)} (image h ${v.h.toFixed(0)})`);
check(/scroll to read/.test(v.hint), "long-image mode advertises scroll-to-read");

// fit whole
await ev(`document.querySelector('.studio-lightbox button[aria-label="fit whole image"]')?.click()`);
await sleep(200);
v = await lbInfo();
check(v.scale < widthScale * 0.6 && v.top >= -2 && v.bottom <= v.stageH + 2, "fit switches to the whole long image", `scale ${v.scale.toFixed(3)} top ${v.top.toFixed(0)} bottom ${v.bottom.toFixed(0)}`);
// actual size
await ev(`document.querySelector('.studio-lightbox button[aria-label="actual size"]')?.click()`);
await sleep(200);
v = await lbInfo();
check(Math.abs(v.scale - 1) < 0.01, "1:1 switches to original size", `scale ${v.scale}`);
// back to fit-width, then wheel scroll pans down (not zoom)
await ev(`document.querySelector('.studio-lightbox button[aria-label="fit image to width"]')?.click()`);
await sleep(200);
const wv = await lbInfo();
const yBefore = wv.y;
await wheel(640, 450, 0, 260);
const wv2 = await lbInfo();
check(Math.abs(wv2.scale - wv.scale) < 0.01 && wv2.y < yBefore - 50, "wheel scrolls down a fit-width long screenshot instead of zooming", `y ${yBefore.toFixed(0)} -> ${wv2.y.toFixed(0)} scale ${wv2.scale.toFixed(2)}`);
await key("Escape", "Escape", 27);
check((await lbInfo()).open === false, "Escape closes the long-image reader");
const scrollAfter = await ev(`document.querySelector('.stream')?.scrollTop || 0`);
check(scrollAfter === scrollBefore, "closing the long-image reader returns to the same reading position", `${scrollBefore} -> ${scrollAfter}`);

// clicking the image itself also opens fit-width (same path used by normal images)
const imgBox2 = await centreSelector('img[alt="long screenshot"]');
await clickAt(imgBox2.x, imgBox2.y);
await sleep(400);
const v2 = await lbInfo();
check(v2.open && Math.abs(v2.scale - (v2.stageW - 24) / 700) < 0.05 * ((v2.stageW - 24) / 700), "clicking a long screenshot preview also opens fit-width", `open=${v2.open} scale=${v2.scale.toFixed(2)}`);
if (v2.open) { await key("Escape", "Escape", 27); await sleep(150); }

// linked image must not open the viewer
const linked = await ev(`(() => { const a = document.querySelector('.md a[href="https://example.com/target"]'); const img = a?.querySelector('img'); if (!img) return false; img.scrollIntoView({ block: 'center' }); return true; })()`);
if (linked) {
  await sleep(350);
  const beforeOpen = await ev(`Boolean(document.querySelector('.studio-lightbox'))`);
  await ev(`document.querySelector('.md a[href="https://example.com/target"] img')?.click()`);
  await sleep(250);
  const after = await ev(`Boolean(document.querySelector('.studio-lightbox'))`);
  check(beforeOpen === false && after === false, "linked image click does not hijack the link into the lightbox");
}

// ---- mobile height cap ---------------------------------------------------------------------
await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
await sleep(500);
const mobile = JSON.parse(await ev(`(() => {
  const md = document.querySelector('.msg.agent .md');
  const pick = (alt) => { const i = md.querySelector('img[alt="' + alt + '"]'); const r = i.getBoundingClientRect(); return { w: r.width, h: r.height }; };
  return JSON.stringify({ vh: innerHeight, wide: pick("wide"), long: pick("long screenshot"), small: pick("small") });
})()`));
check(mobile.wide.h <= mobile.vh / 3 + 4 && mobile.long.h <= mobile.vh / 3 + 4,
  "on a phone the preview height is capped to ~1/3 viewport", `wide ${mobile.wide.h.toFixed(0)}, long ${mobile.long.h.toFixed(0)}, 1/3=${(mobile.vh / 3).toFixed(0)}`);
check(mobile.small.w <= 70 && mobile.small.h <= 52, "phone layout still does not upscale the small image", `${mobile.small.w.toFixed(0)}x${mobile.small.h.toFixed(0)}`);
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

console.log(`\n${fail ? "FAIL" : "GREEN"} — ${pass} passed, ${fail} failed`);
await ws.close();
remoteHost.close();
process.exit(fail ? 1 : 0);

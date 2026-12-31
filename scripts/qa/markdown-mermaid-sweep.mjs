// Chat markdown mermaid sweep (manual QA; needs a real browser on :9222 or CDP=...).
//
// Covers the two entries that share the renderer:
//   * a ```mermaid fence in an assistant reply renders through DiagramViewer (blob SVG, zoom,
//     fit, source tab), stays out of the visible text, and a bad diagram shows its error while
//     the rest of the reply stays readable;
//   * a ```mermaid fence inside a rendered .md file preview hydrates the same way.
//
// Usage: CDP=http://127.0.0.1:9222 PORT=8901 node scripts/qa/markdown-mermaid-sweep.mjs
import fs from "node:fs";
import path from "node:path";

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
fs.writeFileSync(path.join(WORK, "note.md"), [
  "# mermaid note", "", "```mermaid", "flowchart LR", "  A[开始] --> B[结束]", "```", "", "tail", "",
].join("\n"));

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
const until = async (expr, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ev(expr).catch(() => false)) return true;
    await sleep(300);
  }
  return false;
};

await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
console.log(`== markdown mermaid sweep @ :${PORT} (fixture in ${WORK}) ==`);

const U = process.env.DEV_USER || "scratch";
const P = process.env.DEV_PASS || "scratch-pass-1";
const authed = await ev(`fetch('/api/auth/me',{credentials:'same-origin'}).then(r=>r.json()).then(d=>d.authenticated)`);
if (!authed) {
  const code = await ev(`fetch('/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({username:${JSON.stringify(U)},password:${JSON.stringify(P)}})}).then(r=>r.status)`);
  if (code !== 200) { console.log("login failed"); process.exit(2); }
  await ev("location.reload()");
  await sleep(2500);
}

let SID = "";
for (let i = 0; i < 12 && !SID; i += 1) {
  SID = await ev(`fetch('/api/sessions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({backend:'mock',cwd:${JSON.stringify(WORK)}})}).then(r=>r.json()).then(d=>d.id||'')`);
  if (!SID) await sleep(600);
}
if (!SID) { console.log("could not create mock session"); process.exit(2); }
await ev(`location.href=${JSON.stringify(BASE + "/?session=")} + ${JSON.stringify(SID)}`);
await sleep(2500);
if (!(await until(`Boolean(document.querySelector('.composer'))`, 20000))) { console.log("no composer"); process.exit(2); }

const promptStatus = await ev(`fetch('/api/sessions/' + ${JSON.stringify(SID)} + '/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '[mermaid-probe]' }) }).then(r => r.status)`);
check(promptStatus === 202, "mock prompt accepted", String(promptStatus));
check(await until(`document.querySelectorAll('.msg.agent .md-mermaid').length === 2`, 25000), "both mermaid fences hydrate into diagrams");
check(await until(`Boolean(document.querySelector('.msg.agent .md-mermaid .file-diagram-img'))`, 15000), "valid diagram reaches the rendered image");

const blob = await ev(`document.querySelector('.md-mermaid .file-diagram-img')?.getAttribute('src') || ''`);
check(blob.startsWith("blob:"), "chat mermaid renders from a local blob URL");
const svg = await ev(`fetch(${JSON.stringify(blob)}).then(r => r.text())`);
check(svg.includes("<svg") && svg.includes("开始") && svg.includes("完成"), "SVG carries the rendered labels");
check(!/<script/i.test(svg) && !/onerror\s*=/i.test(svg) && !/<foreignObject/i.test(svg), "SVG has no script, event handler or foreignObject");
const msgText = await ev(`document.querySelector('.msg.agent .md')?.innerText || ''`);
check(!msgText.includes("flowchart TD"), "reply does not dump the mermaid source as visible text");
check(msgText.includes("mermaid probe before") && msgText.includes("mermaid probe after"), "prose around the diagrams stays readable");
check(await ev(`[...document.querySelectorAll('.md-code[data-mermaid]')].every(b => getComputedStyle(b).display === 'none')`), "raw fallback code blocks are hidden after hydration");
check(await ev(`document.querySelectorAll('.msg.agent .md-mermaid .file-preview-tools').length`) === 2, "both diagrams expose the shared toolbar");
check(await ev(`document.querySelectorAll('.msg.agent .md-mermaid .tool-error').length === 1 && document.querySelector('.msg.agent .md-mermaid .tool-error').textContent.length > 10`), "invalid diagram shows its error without breaking the reply");

// Toolbar: zoom / fit / source on the first diagram.
await ev(`document.querySelectorAll('.md-mermaid')[0].querySelector('.file-preview-actions button[aria-label="zoom in"]')?.click()`);
await sleep(200);
check((await ev(`document.querySelectorAll('.md-mermaid')[0].querySelector('.file-diagram-img')?.style.transform || ''`)).includes("scale(1.25)"), "zoom in changes the diagram transform");
await ev(`([...document.querySelectorAll('.md-mermaid')[0].querySelectorAll('.file-preview-actions button')].find(x => /fit/i.test(x.textContent)))?.click()`);
await sleep(200);
check((await ev(`document.querySelectorAll('.md-mermaid')[0].querySelector('.file-diagram-img')?.style.transform || ''`)).includes("scale(1)"), "fit resets the diagram transform");
await ev(`([...document.querySelectorAll('.md-mermaid')[0].querySelectorAll('.file-view-toggle .tool-tab')].find(x => /source/i.test(x.textContent)))?.click()`);
check(await until(`Boolean(document.querySelectorAll('.md-mermaid')[0]?.querySelector('.file-source'))`, 5000), "source tab opens");
check((await ev(`document.querySelectorAll('.md-mermaid')[0].querySelector('.file-source')?.textContent || ''`)).includes("flowchart TD"), "source tab shows the original fence");
await ev(`([...document.querySelectorAll('.md-mermaid')[0].querySelectorAll('.file-view-toggle .tool-tab')].find(x => /diagram/i.test(x.textContent)))?.click()`);
check(await until(`Boolean(document.querySelectorAll('.md-mermaid')[0]?.querySelector('.file-diagram-img'))`, 5000), "diagram tab returns to the rendered view");

// The same fence in a rendered .md file preview.
await ev(`([...document.querySelectorAll('button')].find(b => (b.getAttribute('title') || '').startsWith('文件浏览器')))?.click()`);
check(await until(`document.querySelectorAll('.tool-panel .file-row').length > 0`, 10000), "file panel lists the fixture");
await ev(`([...document.querySelectorAll('.tool-panel .file-row')].find(r => (r.getAttribute('title') || '').endsWith('note.md')))?.click()`);
check(await until(`(document.querySelector('.file-name')?.textContent || '').includes('note.md')`, 12000), "note.md opens in the preview");
check(await until(`Boolean(document.querySelector('.file-md .md-mermaid .file-diagram-img'))`, 15000), "markdown preview hydrates its mermaid fence");
const previewBlob = await ev(`document.querySelector('.file-md .md-mermaid .file-diagram-img')?.getAttribute('src') || ''`);
const previewSvg = await ev(`fetch(${JSON.stringify(previewBlob)}).then(r => r.text())`);
check(previewBlob.startsWith("blob:") && previewSvg.includes("开始") && previewSvg.includes("结束"), "markdown preview renders the same safe blob SVG");

console.log(`\n${fail ? "FAIL" : "GREEN"} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

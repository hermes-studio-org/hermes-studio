// #184 / #185 file-preview sweep (manual QA; needs a real browser on :9222 or CDP=...).
//
// Covers, end to end on the dev instance:
//   #184  static HTML preview (scripts off), explicit isolated Run, Studio isolation,
//         network/parent access blocked, link/form/navigation guards, Stop/Reload/Source/
//         full-screen/Download controls, close/reopen and file-switch ending a Run,
//         truncated HTML source-only fallback, raw endpoint CSP.
//   #185  CSV table/source + bounds, SVG sanitisation + zoom/fit, Mermaid lazy render,
//         XLSX sheets + cached formula values, DOCX pages + warnings, PPTX slides + warnings,
//         corrupt/legacy/oversized fallbacks, non-ASCII paths, and both chat-link and Files
//         entry points for the fixture batch.
//
// Usage: CDP=http://127.0.0.1:9222 PORT=8901 node scripts/qa/file-preview-sweep.mjs
import fs from "node:fs";
import path from "node:path";
import { makePreviewFixtures } from "./file-preview-fixtures.mjs";

const CDP = process.env.CDP || "http://127.0.0.1:9222";
const PORT = Number(process.env.PORT || 8901);
const BASE = `http://127.0.0.1:${PORT}`;
const WORK = process.env.FIXTURE_DIR || "/tmp/agentus-qa-preview";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function check(ok, what, detail = "") {
  if (ok) { pass += 1; console.log(`  ok   ${what}${detail ? `  — ${detail}` : ""}`); }
  else { fail += 1; console.log(`  FAIL ${what}${detail ? `  — ${detail}` : ""}`); }
}

await makePreviewFixtures(WORK);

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
const send = (method, params = {}, timeout = 30000, sessionId) => new Promise((res, rej) => {
  const mid = ++id;
  const t = setTimeout(() => { waiting.delete(mid); rej(new Error("TIMEOUT " + method)); }, timeout);
  waiting.set(mid, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
  const msg = { id: mid, method, params };
  if (sessionId) msg.sessionId = sessionId;
  ws.send(JSON.stringify(msg));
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
const frameEval = async (sessionId, expr, timeout = 30000) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, timeout, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails));
  return r.result.value;
};
const waitFrame = async (sessionId, expr, ms = 12000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await frameEval(sessionId, expr).catch(() => false)) return true;
    await sleep(250);
  }
  return false;
};
const topFrame = async () => (await send("Page.getFrameTree")).frameTree.frame.id;
const iframeTargets = async () => {
  const top = await topFrame();
  const infos = (await send("Target.getTargets")).targetInfos;
  return infos.filter((t) => t.type === "iframe" && t.parentFrameId === top);
};
const attachFrame = async (preferUrl = "about:srcdoc") => {
  for (let i = 0; i < 40; i += 1) {
    const targets = await iframeTargets();
    const t = targets.find((x) => x.url === preferUrl) || targets[0];
    if (t) {
      const { sessionId } = await send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
      return { sessionId, targetId: t.targetId };
    }
    await sleep(200);
  }
  throw new Error("no preview iframe target");
};
const detachFrame = async (f) => { await send("Target.detachFromTarget", { sessionId: f.sessionId }).catch(() => {}); };

await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await sleep(300);
console.log(`== file-preview sweep #184/#185 @ :${PORT} (fixtures in ${WORK}) ==`);

const U = process.env.DEV_USER || "scratch";
const P = process.env.DEV_PASS || "scratch-pass-1";
const authed = await ev(`fetch('/api/auth/me',{credentials:'same-origin'}).then(r=>r.json()).then(d=>d.authenticated)`);
if (!authed) {
  const code = await ev(`fetch('/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({username:${JSON.stringify(U)},password:${JSON.stringify(P)}})}).then(r=>r.status)`);
  console.log(`logged in as ${U} (${code})`);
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

// Open the Files panel once; file rows stay reachable in the other column on desktop.
await ev(`([...document.querySelectorAll('button')].find(b => (b.getAttribute('title')||'').startsWith('文件浏览器')))?.click()`);
await until(`document.querySelectorAll('.tool-panel .file-row').length > 0`, 10000);

const openRow = async (name) => {
  const ok = await ev(`(() => {
    const row = [...document.querySelectorAll('.tool-panel .file-row')].find(r => (r.getAttribute('title') || '').endsWith(${JSON.stringify(name)}));
    if (!row) return false;
    row.click();
    return true;
  })()`);
  if (ok) await until(`(document.querySelector('.file-name')?.textContent || '').includes(${JSON.stringify(name)})`, 12000);
  return ok;
};
const closePreview = async () => {
  await ev(`document.querySelector('.file-preview-head button[aria-label="close preview"]')?.click()`);
  await sleep(400);
};
const openPanelIfNeeded = async () => {
  if (!(await ev(`Boolean(document.querySelector('.tool-panel'))`))) {
    await ev(`([...document.querySelectorAll('button')].find(b => (b.getAttribute('title')||'').startsWith('文件浏览器')))?.click()`);
    await sleep(500);
  }
};

// ---- chat entry point: a real agent bubble carrying local links ---------------------------
await ev(`fetch('/api/sessions/' + ${JSON.stringify(SID)} + '/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'preview sweep warmup' }) }).then(r => r.status)`);
await until(`Boolean(document.querySelector('.msg.agent .md'))`, 25000);
// Let the mock turn finish rendering before we inject; a streaming re-render would replace
// injected nodes between the count check and the first click.
await sleep(2500);
const fixtureNames = ["chart.html", "销售 数据.csv", "销售表.xlsx", "季度报告.docx", "演示文稿.pptx", "diagram.svg", "flow.mmd"];
const linkMd = fixtureNames.map((n) => `- [${n}](file://${encodeURI(path.join(WORK, n))})`).join("\n") + `\n- [chart line](file://${encodeURI(path.join(WORK, "chart.html"))}#L4)`;
const injected = await ev(`(() => {
  const md = document.querySelector('.msg.agent .md');
  if (!md) return false;
  md.insertAdjacentHTML('beforeend', '<div id="qa-preview-links">' + window.__renderMarkdown(${JSON.stringify(linkMd)}, ${JSON.stringify(WORK)}) + '</div>');
  return document.querySelectorAll('#qa-preview-links a.md-file-link').length;
})()`);
check(injected >= fixtureNames.length, "chat fixture links injected into a real agent bubble", String(injected));

console.log("== entry points: every fixture from chat and from Files ==");
for (const name of fixtureNames) {
  const clicked = await ev(`(() => {
    const a = [...document.querySelectorAll('#qa-preview-links a.md-file-link')].find(x => (x.getAttribute('data-file-path') || '').endsWith(${JSON.stringify(name)}));
    if (!a) return false;
    a.click();
    return true;
  })()`);
  const shown = clicked && await until(`(document.querySelector('.file-name')?.textContent || '').includes(${JSON.stringify(name)})`, 12000);
  check(shown, `chat link opens ${name}`, await ev(`document.querySelector('.file-name')?.textContent || ''`));
  await sleep(500);
}
// A chat line link must land in source with that line highlighted.
await ev(`(() => { const a = [...document.querySelectorAll('#qa-preview-links a.md-file-link')].find(x => (x.getAttribute('data-file-path') || '').endsWith('chart.html') && (x.getAttribute('data-file-line') || '') === '4'); a?.click(); })()`);
await until(`Boolean(document.querySelector('.file-source .file-line.hit'))`, 10000);
check(await ev(`Boolean(document.querySelector('.file-source .file-line.hit[data-line="4"]'))`), "chat #L link opens the HTML source at the pointed line");
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools button')].find(x=>/source/i.test(x.textContent)); })()`);

for (const name of fixtureNames) {
  await openPanelIfNeeded();
  const ok = await openRow(name);
  check(ok, `Files row opens ${name}`, await ev(`document.querySelector('.file-name')?.textContent || ''`));
}

// ---- #184 HTML preview --------------------------------------------------------------------
console.log("== #184 static HTML, explicit Run, isolation, controls ==");
await openRow("chart.html");
await until(`Boolean(document.querySelector('.file-html-frame'))`, 10000);
const staticFrame = await attachFrame();
await waitFrame(staticFrame.sessionId, `document.readyState === 'complete'`);
check(await frameEval(staticFrame.sessionId, `document.getElementById('status')?.textContent`) === "static", "static preview shows the styled page without running scripts");
check(await frameEval(staticFrame.sessionId, `Boolean(document.querySelector('h1')) && getComputedStyle(document.body).backgroundColor !== 'rgba(0, 0, 0, 0)'`), "static preview keeps the page styling");
check(await frameEval(staticFrame.sessionId, `!document.getElementById('chart-svg') && document.querySelectorAll('script').length === 0`), "static preview has no script element and no script chart");
check(await ev(`document.querySelector('.file-html-frame')?.getAttribute('sandbox')`) === "", "static preview iframe is sandboxed without scripts");
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes('scripts are off')`), "the toolbar explains scripts are off");
check(await frameEval(staticFrame.sessionId, `!document.getElementById('escape').getAttribute('href') && !document.querySelector('img').getAttribute('src') && !document.querySelector('form').getAttribute('action')`), "sanitised static page has no external href/src/action");
const rawCsp = await ev(`fetch(document.querySelector('.file-preview-head a[aria-label="open raw"]').getAttribute('href')).then(r => r.headers.get('content-security-policy') || '')`);
check(/sandbox/.test(rawCsp) && /default-src 'none'/.test(rawCsp), "open-raw HTML response is sandboxed and script-less", rawCsp.slice(0, 80));
const svgzProbe = await ev(`fetch('/api/fs/raw?path=' + encodeURIComponent(${JSON.stringify(path.join(WORK, "fake.svgz"))})).then(r => ({ ct: r.headers.get('content-type') || '', csp: r.headers.get('content-security-policy') || '' }))`);
check(/^application\/octet-stream/i.test(svgzProbe.ct), "a .svgz is never served as executable SVG", svgzProbe.ct);
const downloadHref = await ev(`document.querySelector('.file-preview-head a[aria-label="download file"]')?.getAttribute('href') || ''`);
check(downloadHref.includes("download=1") && downloadHref.includes("path="), "Download control points at the attachment URL");
await detachFrame(staticFrame);

// Run: explicit, isolated, interactive.
check(await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools button')].find(x=>/run scripts/i.test(x.textContent)); if(!b) return false; b.click(); return true; })()`), "Run scripts control exists and clicks");
await until(`document.querySelector('.file-preview-tools')?.textContent?.includes('scripts are running')`, 8000);
check(await ev(`document.querySelector('.file-html-frame')?.getAttribute('sandbox')`) === "allow-scripts", "Run iframe is sandboxed with allow-scripts only");
const runFrame = await attachFrame();
const ran = await waitFrame(runFrame.sessionId, `document.getElementById('status')?.textContent === 'scripted'`);
check(ran, "Run executes the page script");
check(await frameEval(runFrame.sessionId, `Boolean(document.getElementById('chart-svg')) && document.querySelectorAll('#chart-svg rect').length >= 4`), "Run draws the inline-script chart");
check(await frameEval(runFrame.sessionId, `window.origin`) === "null", "Run document has an opaque origin");
check(await frameEval(runFrame.sessionId, `(() => { try { return window.parent.document ? 'leaked' : 'no-parent-doc'; } catch (e) { return 'blocked'; } })()`) === "blocked", "Run script cannot reach the Studio parent document");
await waitFrame(runFrame.sessionId, `document.getElementById('probe')?.textContent === 'network-blocked'`, 6000);
check(await frameEval(runFrame.sessionId, `document.getElementById('probe')?.textContent`) === "network-blocked", "Run script cannot fetch the Studio API (CSP connect-src none)");
check(await frameEval(runFrame.sessionId, `(() => { document.getElementById('inc').click(); return document.getElementById('count').textContent; })()`) === "1", "interactive counter works in Run");
check(await frameEval(runFrame.sessionId, `(() => { document.getElementById('escape').click(); return location.href; })()`) === "about:srcdoc", "external link click is vetoed inside Run");
await frameEval(runFrame.sessionId, `document.getElementById('submit').click()`);
await sleep(300);
check(await frameEval(runFrame.sessionId, `location.href === 'about:srcdoc' && Boolean(document.getElementById('status'))`), "form submit is vetoed inside Run");
check(await frameEval(runFrame.sessionId, `(() => { try { return String(window.open('https://example.com/')); } catch (e) { return 'err'; } })()`) === "null", "window.open is neutralised inside Run");
const cspMeta = await frameEval(runFrame.sessionId, `document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || ''`);
check(/connect-src 'none'/.test(cspMeta) && /frame-src 'none'/.test(cspMeta) && /object-src 'none'/.test(cspMeta), "Run CSP denies network, frames and plugins");
await detachFrame(runFrame);

// Reload while running restarts the Run; Stop returns to static; Source unmounts the frame.
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools button')].find(x=>/reload/i.test(x.textContent)); b?.click(); })()`);
await sleep(700);
const reloadFrame = await attachFrame();
check(await waitFrame(reloadFrame.sessionId, `document.getElementById('status')?.textContent === 'scripted'`), "Reload reruns the isolated page");
await detachFrame(reloadFrame);
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools button')].find(x=>/^stop$/i.test(x.textContent)); b?.click(); })()`);
await until(`document.querySelector('.file-preview-tools')?.textContent?.includes('scripts are off')`, 6000);
check(await ev(`document.querySelector('.file-html-frame')?.getAttribute('sandbox')`) === "", "Stop returns the preview to static mode");
const stopFrame = await attachFrame();
check(await waitFrame(stopFrame.sessionId, `document.getElementById('status')?.textContent === 'static'`), "Stop removed the running document");
await detachFrame(stopFrame);
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools button')].find(x=>/^source$/i.test(x.textContent) && x.closest('.file-preview-tools')); b?.click(); })()`);
await until(`Boolean(document.querySelector('.file-source'))`, 6000);
check(await ev(`!document.querySelector('.file-html-frame')`), "Source unmounts the HTML frame");
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools button')].find(x=>/^preview$/i.test(x.textContent)); b?.click(); })()`);
await until(`Boolean(document.querySelector('.file-html-frame'))`, 6000);
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes('scripts are off')`), "returning to Preview after Source is static (Run not remembered)");

// Full screen is a real viewport-filling overlay, and exits cleanly.
await ev(`document.querySelector('.file-preview-head button[aria-label="full screen"]')?.click()`);
await sleep(300);
check(await ev(`document.querySelector('.file-preview')?.classList.contains('is-expanded')`), "full screen control expands the preview");
check(await ev(`(() => { const r=document.querySelector('.file-preview')?.getBoundingClientRect(); return r && r.width >= innerWidth - 2 && r.height >= innerHeight - 2; })()`), "full screen preview covers the viewport");
await ev(`document.querySelector('.file-preview-head button[aria-label="exit full screen"]')?.click()`);
await sleep(200);
check(!(await ev(`document.querySelector('.file-preview')?.classList.contains('is-expanded')`)), "full screen exits back to the panel");

// Closing ends the frame; reopening is static (never auto-runs).
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools button')].find(x=>/run scripts/i.test(x.textContent)); b?.click(); })()`);
await until(`document.querySelector('.file-preview-tools')?.textContent?.includes('scripts are running')`, 6000);
const beforeClose = await attachFrame();
await detachFrame(beforeClose);
await closePreview();
await sleep(500);
check((await iframeTargets()).length === 0, "closing the preview removes the HTML frame");
await openPanelIfNeeded();
await openRow("chart.html");
await until(`Boolean(document.querySelector('.file-html-frame'))`, 8000);
const reopened = await attachFrame();
check(await waitFrame(reopened.sessionId, `document.getElementById('status')?.textContent === 'static'`), "reopening a previously run HTML file starts static (no auto-Run)");
await detachFrame(reopened);

// Replacing the file on disk while running must end the Run on the next content refresh.
const chartPath = path.join(WORK, "chart.html");
const chartOriginal = fs.readFileSync(chartPath, "utf8");
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools button')].find(x=>/run scripts/i.test(x.textContent)); b?.click(); })()`);
await until(`document.querySelector('.file-preview-tools')?.textContent?.includes('scripts are running')`, 6000);
fs.writeFileSync(chartPath, `${chartOriginal}\n<!-- replaced while running -->\n`);
const replacedStatic = await until(`document.querySelector('.file-preview')?.textContent?.includes('scripts are off in this static preview')`, 15000);
check(replacedStatic, "replacing the file content ends the Run and returns to static");
const replaced = await attachFrame();
check(await waitFrame(replaced.sessionId, `document.getElementById('status')?.textContent === 'static'`), "the frame after replacement is static");
await detachFrame(replaced);
fs.writeFileSync(chartPath, chartOriginal);
await until(`document.querySelector('.file-preview')?.textContent?.includes('scripts are off in this static preview')`, 8000);
await sleep(300);

// Switching files while running must end the Run.
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools button')].find(x=>/run scripts/i.test(x.textContent)); b?.click(); })()`);
await until(`document.querySelector('.file-preview-tools')?.textContent?.includes('scripts are running')`, 6000);
await openRow("diagram.svg");
await until(`Boolean(document.querySelector('.file-diagram-img'))`, 12000);
check((await iframeTargets()).length === 0, "switching files ends the HTML Run (iframe unmounted)");

// A page whose scripts could navigate the frame must not offer Run at all (Chromium has no
// navigate-to implementation); the static preview remains available.
await openRow("nav.html");
await until(`Boolean(document.querySelector('.file-html-frame'))`, 8000);
check(!(await ev(`Boolean([...document.querySelectorAll('.file-preview-tools button')].find(x=>/run scripts/i.test(x.textContent)))`)), "a page whose scripts can navigate the frame offers no Run");
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes("Run is unavailable because this page's scripts can navigate the frame")`), "the static preview explains why Run is unavailable");
const navFrame = await attachFrame();
check(await waitFrame(navFrame.sessionId, `document.body?.innerText?.includes('nav test')`), "the navigation-capable page stays on the static document");
await detachFrame(navFrame);
await openRow("obf.html");
await until(`Boolean(document.querySelector('.file-html-frame'))`, 8000);
check(!(await ev(`Boolean([...document.querySelectorAll('.file-preview-tools button')].find(x=>/run scripts/i.test(x.textContent)))`)), "bracket-obfuscated navigation also keeps Run unavailable");

// Regression for the DOM-injection bug: attributes containing `>` must not swallow the CSP
// meta or guard, in either static or Run mode. The fixture also exercises the load handshake.
await openRow("attr.html");
await until(`Boolean(document.querySelector('.file-html-frame'))`, 8000);
const attrStatic = await attachFrame();
check(await waitFrame(attrStatic.sessionId, `document.head.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content.includes("default-src 'none'")`), "static preview inserts the CSP meta as a head child even when an attribute contains >");
check(await frameEval(attrStatic.sessionId, `document.body?.innerText?.trim() === 'static'`), "static preview removes the script from the attribute-bearing page");
await detachFrame(attrStatic);
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools button')].find(x=>/run scripts/i.test(x.textContent)); b?.click(); })()`);
await until(`document.querySelector('.file-preview')?.textContent?.includes('scripts are running')`, 6000);
const attrRun = await attachFrame();
check(await waitFrame(attrRun.sessionId, `document.getElementById('probe')?.textContent === 'ran'`), "Run executes the trusted page after the load handshake");
check(await frameEval(attrRun.sessionId, `document.head.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content.includes("connect-src 'none'")`), "Run inserts the full CSP meta as a head child even when an attribute contains >");
check(await ev(`getComputedStyle(document.querySelector('.file-html-frame')).visibility !== 'hidden'`), "Run iframe is revealed after the handshake");
check(await frameEval(attrRun.sessionId, `!document.documentElement.outerHTML.includes('__studioHtmlReady') && !document.head.querySelector('script')`), "Run guard removes its script and nonce from the document");
await detachFrame(attrRun);
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools button')].find(x=>/stop/i.test(x.textContent)); b?.click(); })()`);
await sleep(300);

// Truncated HTML: no partial preview, no Run, source remains.
await openRow("big.html");
await until(`Boolean(document.querySelector('.file-source'))`, 12000);
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes('HTML preview limit')`), "oversized HTML explains the source-only fallback");
check(await ev(`!document.querySelector('.file-html-frame')`), "oversized HTML does not mount an iframe");
check(!(await ev(`Boolean([...document.querySelectorAll('.file-preview-tools button')].find(x=>/run scripts/i.test(x.textContent)))`)), "oversized HTML offers no Run");
check(await ev(`document.querySelectorAll('.file-source .file-line').length`) > 0, "oversized HTML still exposes the source it read");

// ---- #185 CSV, diagrams, Office -----------------------------------------------------------
console.log("== #185 CSV table/source and bounds ==");
await openRow("销售 数据.csv");
await until(`Boolean(document.querySelector('.file-table'))`, 10000);
check(await ev(`document.querySelectorAll('.file-table tbody tr').length`) === 3, "CSV table shows three data rows");
check(await ev(`document.querySelector('.file-table td')?.textContent`) === "杭州店", "CSV table preserves Unicode text");
check(await ev(`document.querySelectorAll('.file-table td')[1]?.textContent`) === "苹果, 红富士", "CSV quoted comma stays in one cell");
check(await ev(`[...document.querySelectorAll('.file-table td')].some(td => td.textContent.includes('含 "引号" 与换行'))`), "CSV escaped quotes and embedded newline stay in one cell");
check(await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools .tool-tab')].find(x=>/source/i.test(x.textContent)); b?.click(); return true; })()`), "CSV has a source toggle");
await until(`Boolean(document.querySelector('.file-source'))`, 6000);
check(await ev(`document.querySelectorAll('.file-source .file-line').length`) >= 4, "CSV source view exists");
await openRow("big.csv");
await until(`Boolean(document.querySelector('.file-table'))`, 10000);
check(await ev(`document.querySelectorAll('.file-table tbody tr').length`) === 2000, "CSV row cap shows 2000 data rows", String(await ev(`document.querySelectorAll('.file-table tbody tr').length`)));
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes('showing 2000 rows')`), "CSV row cap is disclosed");

console.log("== #185 SVG / Mermaid zoom, fit and sanitisation ==");
await openRow("diagram.svg");
await until(`Boolean(document.querySelector('.file-diagram-img'))`, 12000);
const svgBlob = await ev(`document.querySelector('.file-diagram-img')?.getAttribute('src') || ''`);
check(svgBlob.startsWith("blob:"), "SVG is rendered from a local blob URL");
const svgText = await ev(`fetch(document.querySelector('.file-diagram-img').getAttribute('src')).then(r=>r.text())`);
check(svgText.includes("SVG 图形") && !/<script/i.test(svgText) && !svgText.includes("example.com"), "SVG output has no script and no external image reference");
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes('SVG 图形 — 中文') === false`), "SVG viewer itself does not dump raw text");
await ev(`document.querySelector('.file-preview-actions button[aria-label="zoom in"]')?.click()`);
check((await ev(`document.querySelector('.file-diagram-img')?.style.transform || ''`)).includes("scale(1.25)"), "SVG zoom in changes the transform");
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-actions button')].find(x=>/fit/i.test(x.textContent)); b?.click(); })()`);
check((await ev(`document.querySelector('.file-diagram-img')?.style.transform || ''`)).includes("scale(1)"), "SVG fit resets the transform");
// Real pointer drag on the stage.
{
  const box = await ev(`(() => { const r=document.querySelector('.file-diagram').getBoundingClientRect(); return {x:r.x + r.width/2, y:r.y + r.height/2}; })()`);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 30, y: box.y + 20, button: "left" });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x + 30, y: box.y + 20, button: "left", clickCount: 1 });
  await sleep(200);
}
check(/translate\((?!0px, 0px)/.test(await ev(`document.querySelector('.file-diagram-img')?.style.transform || ''`)), "SVG pan drag changes the translation");
await openRow("flow.mmd");
await until(`Boolean(document.querySelector('.file-diagram-img'))`, 15000);
const mermaidBlob = await ev(`document.querySelector('.file-diagram-img')?.getAttribute('src') || ''`);
check(mermaidBlob.startsWith("blob:"), "Mermaid diagram is rendered to a local blob URL");
const mermaidText = await ev(`fetch(document.querySelector('.file-diagram-img').getAttribute('src')).then(r=>r.text())`);
check(mermaidText.includes("<svg") && mermaidText.includes("开始") && !/<script/i.test(mermaidText), "Mermaid output contains the rendered labels and no script");
check(await ev(`document.querySelector('.file-preview-actions button[aria-label="zoom in"]') !== null`), "Mermaid shares zoom/fit controls");
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-tools .tool-tab')].find(x=>/source/i.test(x.textContent)); b?.click(); })()`);
await until(`Boolean(document.querySelector('.file-source'))`, 5000);
check(await ev(`document.querySelector('.file-source')?.textContent?.includes('flowchart TD')`), "Mermaid source stays one click away");

console.log("== #185 XLSX sheets, cached values and errors ==");
await openRow("销售表.xlsx");
await until(`Boolean(document.querySelector('.file-xlsx'))`, 15000);
check(await ev(`document.querySelector('.file-xlsx thead th')?.textContent`) === "商品", "XLSX shows the first sheet header");
check(await ev(`[...document.querySelectorAll('.file-xlsx tbody tr')].some(r => [...r.querySelectorAll('td')][3]?.textContent === '15')`), "XLSX shows cached formula values (15/14), not re-evaluated 2/4");
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes('formulas are not executed')`), "XLSX explains formulas are not executed");
await ev(`(() => { const s=document.querySelector('.file-sheet-picker select'); const set=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set; set.call(s,'门店'); s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
await until(`document.querySelector('.file-xlsx thead th')?.textContent === '地区'`, 5000);
check(await ev(`document.querySelector('.file-xlsx thead th')?.textContent`) === "地区", "XLSX sheet dropdown switches sheets");
await ev(`(() => { const b=[...document.querySelectorAll('.file-preview-head a[aria-label="download file"]')]; return b.length })()`);
check(await ev(`document.querySelector('.file-preview-head a[aria-label="download file"]')?.getAttribute('href')?.includes('download=1')`), "XLSX download control is present");

console.log("== #185 DOCX pages and warnings ==");
await openRow("季度报告.docx");
await until(`Boolean(document.querySelector('.file-docx-host .docx-wrapper section.docx'))`, 15000);
check(await ev(`document.querySelectorAll('.file-docx-host .docx-wrapper > section.docx').length`) === 2, "DOCX renders two pages");
const visiblePageText = () => ev(`(() => { const pages=[...document.querySelectorAll('.file-docx-host .docx-wrapper > section.docx')]; return pages.filter(p=>getComputedStyle(p).display!=='none').map(p=>p.innerText).join(' '); })()`);
check((await visiblePageText()).includes("季度报告") && (await visiblePageText()).includes("120 万"), "DOCX page 1 shows heading, text and table");
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes('equations')`), "DOCX warns that equations are not rendered");
await ev(`document.querySelector('button[aria-label="next page"]')?.click()`);
await sleep(500);
check((await visiblePageText()).includes("第二页") && !(await visiblePageText()).includes("120 万"), "DOCX page navigation shows page 2 only");
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes('page 2 / 2')`), "DOCX page counter follows navigation");
// A direct DOCX -> corrupt DOCX switch must remove the previously rendered document.
await openRow("corrupt.docx");
await until(`Boolean(document.querySelector('.file-preview .tool-error'))`, 10000);
check(await ev(`!document.querySelector('.file-docx-host .docx-wrapper')`), "DOCX failure clears the previously rendered document");

console.log("== #185 PPTX slides, images, tables and warnings ==");
await openRow("演示文稿.pptx");
await until(`Boolean(document.querySelector('.pptx-slide'))`, 15000);
check(await ev(`document.querySelector('.pptx-slide')?.innerText?.includes('季度汇报')`), "PPTX slide 1 shows the title");
check(await ev(`document.querySelector('.pptx-slide')?.innerText?.includes('第一点：收入增长')`), "PPTX slide 1 shows bullet text");
check(await ev(`document.querySelector('.pptx-slide')?.innerText?.includes('120 万')`), "PPTX slide 1 shows the table");
check(await ev(`document.querySelector('.pptx-image')?.getAttribute('src')?.startsWith('data:image/png;base64,')`), "PPTX embeds the image from the package");
check(await ev(`document.querySelector('.pptx-slide')?.textContent?.includes('<不是标签>') && document.querySelectorAll('.pptx-slide *').length < 40`), "PPTX text is escaped as text (no injected markup)");
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes('animations/transitions') && document.querySelector('.file-preview')?.textContent?.includes('charts are not rendered')`), "PPTX warns about animations and charts");
await ev(`document.querySelector('button[aria-label="next slide"]')?.click()`);
await sleep(400);
check(await ev(`document.querySelector('.pptx-slide')?.innerText?.includes('第二页')`), "PPTX slide navigation shows slide 2");
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes('slide 2 / 2')`), "PPTX slide counter follows navigation");

console.log("== #185 corrupt / legacy / oversized fallbacks ==");
for (const [name, kind] of [["corrupt.xlsx", "spreadsheet"], ["corrupt.docx", "document"], ["corrupt.pptx", "presentation"]]) {
  await openRow(name);
  await until(`Boolean(document.querySelector('.file-preview .tool-error'))`, 10000);
  check(await ev(`document.querySelector('.file-preview .tool-error')?.textContent?.includes('preview unavailable')`), `${name} falls back to an error instead of crashing (${kind})`);
  check(await ev(`Boolean(document.querySelector('.composer'))`), `chat remains mounted after ${name}`);
}
await openRow("legacy.doc");
await until(`document.querySelector('.file-preview')?.textContent?.includes('older Office format')`, 10000);
check(await ev(`document.querySelector('.file-preview')?.textContent?.includes('older Office format is not supported')`), "legacy .doc explains the unsupported format");
await openRow("huge.xlsx");
await until(`document.querySelector('.file-preview .tool-error')?.textContent?.includes('too large')`, 12000);
check(await ev(`document.querySelector('.file-preview .tool-error')?.textContent?.includes('too large for preview')`), "oversized XLSX is refused before previewing");
check(await ev(`Boolean(document.querySelector('.composer'))`), "chat remains usable after an oversized file");

// ---- mobile/narrow viewport ----------------------------------------------------------------
console.log("== #185 narrow viewport ==");
await openRow("销售 数据.csv");
await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
await sleep(500);
check(await ev(`(() => { const r=document.querySelector('.file-preview')?.getBoundingClientRect(); return r && r.width <= innerWidth + 1; })()`), "narrow viewport keeps the preview within the screen");
check(await ev(`Boolean(document.querySelector('.file-table'))`), "CSV table remains available on a narrow viewport");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await sleep(300);

await send("Target.closeTarget", { targetId: tab.id }).catch(() => {});
console.log(`\n${pass} ok, ${fail} failed`);
process.exit(fail ? 1 : 0);

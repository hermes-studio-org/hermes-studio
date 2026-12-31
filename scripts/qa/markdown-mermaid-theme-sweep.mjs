// Chat mermaid theme sweep (issue #189; real browser on :9222, dev instance on :8901).
//
// The bug: Mermaid used the "default" (light) theme whenever data-theme wasn't the literal
// "dark" — so "系统" on a dark OS drew dark-navy edges on Studio's dark panel. It also did
// not re-render diagrams when the Studio theme changed. This sweep checks:
//   * system-dark resolves to Mermaid dark: default edges/labels are readable;
//   * explicit node styles and linkStyle survive;
//   * sequence / class / state diagrams get readable default lines and labels too;
//   * switching Studio theme without reload re-renders every diagram with matching contrast;
//   * changing the OS preference while on "system" does the same.
//
// Usage: CDP_URL=http://127.0.0.1:9222 HERMES_STUDIO_BASE=http://127.0.0.1:8901 \
//   DEV_USER=scratch DEV_PASS=... node scripts/qa/markdown-mermaid-theme-sweep.mjs
import fs from "node:fs";

const CDP = process.env.CDP_URL || "http://127.0.0.1:9222";
const BASE = process.env.HERMES_STUDIO_BASE || "http://127.0.0.1:8901";
const WORK = process.env.FIXTURE_DIR || "/tmp/agentus-qa-mermaid-theme";
const U = process.env.DEV_USER || "scratch";
const P = process.env.DEV_PASS || "scratch-pass-1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(WORK, { recursive: true });

let pass = 0;
let fail = 0;
function check(ok, what, detail = "") {
  if (ok) { pass += 1; console.log(`  ok   ${what}${detail ? `  — ${detail}` : ""}`); }
  else { fail += 1; console.log(`  FAIL ${what}${detail ? `  — ${detail}` : ""}`); }
}

function parseColor(c) {
  if (!c) return null;
  let m = /^rgba?\(([^)]+)\)/.exec(c.trim());
  if (m) {
    const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    return p.length >= 3 ? p.slice(0, 3) : null;
  }
  m = /^color\(srgb\s+([^)]+)\)/.exec(c.trim());
  if (m) {
    const p = m[1].trim().split(/\s+/).map(Number);
    return p.length >= 3 ? p.slice(0, 3).map((v) => Math.round(v * 255)) : null;
  }
  return null;
}
function lum(rgb) {
  const lin = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}
function contrast(a, b) {
  const x = parseColor(a);
  const y = parseColor(b);
  if (!x || !y) return 0;
  const la = lum(x);
  const lb = lum(y);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
const sameRgb = (a, b) => {
  const x = parseColor(a);
  const y = parseColor(b);
  return Boolean(x && y && x.every((v, i) => Math.abs(v - y[i]) <= 2));
};

// ---- CDP harness ---------------------------------------------------------------------------
const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
const tabId = tab.id;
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
    await sleep(250);
  }
  return false;
};

const setMedia = async (value) => {
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
  await until(`matchMedia('(prefers-color-scheme: dark)').matches === ${value === "dark"}`, 5000);
};
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
await setMedia("dark");

console.log(`== mermaid theme sweep @ ${BASE} (fixture in ${WORK}) ==`);
const authed = await ev(`fetch('/api/auth/me',{credentials:'same-origin'}).then(r=>r.json()).then(d=>d.authenticated)`);
if (!authed) {
  const code = await ev(`fetch('/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({username:${JSON.stringify(U)},password:${JSON.stringify(P)}})}).then(r=>r.status)`);
  if (code !== 200) { console.log("login failed"); process.exit(2); }
  await ev("location.reload()");
  await sleep(2500);
}
const originalTheme = await ev(`fetch('/api/settings',{credentials:'same-origin'}).then(r=>r.json()).then(d=>d.theme)`);

let SID = "";
for (let i = 0; i < 12 && !SID; i += 1) {
  SID = await ev(`fetch('/api/sessions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({backend:'mock',cwd:${JSON.stringify(WORK)}})}).then(r=>r.json()).then(d=>d.id||'')`);
  if (!SID) await sleep(600);
}
if (!SID) { console.log("could not create mock session"); process.exit(2); }
await ev(`location.href=${JSON.stringify(BASE + "/?session=")} + ${JSON.stringify(SID)}`);
await sleep(2500);
if (!(await until(`Boolean(document.querySelector('.composer'))`, 20000))) { console.log("no composer"); process.exit(2); }

// Install the in-page inspector once: it reads each rendered blob SVG in a hidden host so the
// browser resolves the same CSS variables the <img> rasterises.
await ev(`(() => {
  const raw = (() => {
    const parse = (s) => {
      if (!s) return null;
      let m = /^rgba?\\(([^)]+)\\)/.exec(s.trim());
      if (m) { const p = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number); return p.length >= 3 ? p.slice(0, 3) : null; }
      m = /^color\\(srgb\\s+([^)]+)\\)/.exec(s.trim());
      if (m) { const p = m[1].trim().split(/\\s+/).map(Number); return p.length >= 3 ? p.slice(0, 3).map((v) => Math.round(v * 255)) : null; }
      return null;
    };
    const lum = (rgb) => { const lin = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]; };
    return { parse, lum };
  })();
  window.__qaDiag = async () => {
    const wraps = [...document.querySelectorAll('.msg.agent .md-mermaid')];
    const out = [];
    for (let i = 0; i < wraps.length; i += 1) {
      const wrap = wraps[i];
      const img = wrap.querySelector('.file-diagram-img');
      const url = img?.getAttribute('src') || '';
      const bg = getComputedStyle(wrap).backgroundColor;
      if (!url.startsWith('blob:')) { out.push({ i, url, bg, missing: true }); continue; }
      const text = await fetch(url).then((r) => r.text());
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:-99999px;top:0;width:900px;visibility:hidden;pointer-events:none';
      host.innerHTML = text;
      document.body.appendChild(host);
      try {
        const svg = host.querySelector('svg');
        const cs = (el, prop) => (el ? getComputedStyle(el)[prop] : null);
        const strokeOf = (sel, pathFirst = true) => {
          const el = svg?.querySelector(sel);
          if (!el) return null;
          const target = pathFirst ? (el.querySelector('path, line') || el) : el;
          return cs(target, 'stroke');
        };
        const flowLinks = [...(svg?.querySelectorAll('.flowchart-link') || [])].map((g) => cs(g.querySelector('path') || g, 'stroke'));
        const firstFlow = svg?.querySelector('.flowchart-link');
        const flowLabel = svg?.querySelector('.edgeLabel text, .edgeLabel span') || svg?.querySelector('.edgeLabel');
        let explicit = null;
        for (const t of [...(svg?.querySelectorAll('text') || [])]) {
          if ((t.textContent || '').trim() !== '开始') continue;
          const node = t.closest('.node') || t.parentElement;
          const shape = node?.querySelector('rect, polygon, path');
          explicit = { fill: cs(shape, 'fill'), stroke: cs(shape, 'stroke'), text: cs(t, 'fill') };
          break;
        }
        const seqLine = svg?.querySelector('.messageLine0, .messageLine1');
        const seqText = svg?.querySelector('.messageText');
        const classLine = svg?.querySelector('.relation');
        const classText = svg?.querySelector('.title');
        const stateLine = svg?.querySelector('.transition');
        const stateText = svg?.querySelector('.stateLabel, .nodeLabel, text');
        out.push({
          i, url, bg,
          kind: svg?.getAttribute('class') || '',
          flowLinks,
          flowLabel: cs(flowLabel, 'fill'),
          explicit,
          linkStyle: firstFlow ? cs(firstFlow.querySelector('path') || firstFlow, 'stroke') : null,
          linkStyleWidth: firstFlow ? cs(firstFlow.querySelector('path') || firstFlow, 'strokeWidth') : null,
          seqLine: cs(seqLine, 'stroke'),
          seqText: cs(seqText, 'fill'),
          classLine: strokeOf('.relation'),
          classText: cs(classText, 'fill'),
          stateLine: strokeOf('.transition'),
          stateText: cs(stateText, 'fill'),
        });
      } finally {
        host.remove();
      }
    }
    return out;
  };
  return true;
})()`);

const openSettings = async () => {
  await ev(`document.querySelector('button[aria-label="settings"]')?.click(), true`);
  await until(`Boolean(document.querySelector('#set-theme [aria-label="theme mode"]'))`, 10000);
};
const closeSettings = async () => {
  const back = await ev(`(() => { const b = document.querySelector('button[aria-label="back"]'); if (!b) return false; b.click(); return true; })()`);
  if (!back) throw new Error('settings back button not found');
  await until(`Boolean(document.querySelector('.composer'))`, 10000);
};
const pickMode = async (label, prev = []) => {
  await openSettings();
  await clickMode(label);
  await closeSettings();
  return waitDiagrams(prev);
};
const clickMode = async (label) => {
  const ok = await ev(`(() => {
    const seg = document.querySelector('#set-theme [aria-label="theme mode"]');
    const b = [...(seg?.querySelectorAll('button') || [])].find((x) => x.textContent.trim() === ${JSON.stringify(label)});
    if (!b) return false;
    b.click();
    return true;
  })()`);
  if (!ok) throw new Error(`theme button not found: ${label}`);
};
const blobUrls = () => ev(`[...document.querySelectorAll('.msg.agent .md-mermaid .file-diagram-img')].map(i => i.getAttribute('src') || '')`);
const waitDiagrams = async (prev = []) => {
  const changed = await until(`(() => {
    const imgs = [...document.querySelectorAll('.msg.agent .md-mermaid .file-diagram-img')];
    if (imgs.length !== 5) return false;
    if (!imgs.every((i) => i.complete && i.naturalWidth > 0)) return false;
    const urls = imgs.map((i) => i.getAttribute('src') || '');
    const prev = ${JSON.stringify(prev)};
    return prev.length !== urls.length || prev.some((u, idx) => u !== urls[idx]);
  })()`, 20000);
  await sleep(250);
  return changed;
};

const waitLineTheme = (theme) => {
  const expected = theme === "dark" ? "rgb(232, 233, 247)" : "rgb(31, 34, 64)";
  return until(`(async () => {
    const rows = await window.__qaDiag();
    if (rows.length !== 5) return false;
    const want = ${JSON.stringify(expected)}.replace(/\\s+/g, '');
    const same = (c) => String(c || '').replace(/\\s+/g, '') === want;
    return rows[0].flowLinks.length >= 2 && rows[0].flowLinks.every(same)
      && rows[1].flowLinks.length >= 2 && same(rows[1].flowLinks[1])
      && same(rows[3].classLine) && same(rows[4].stateLine);
  })()`, 12000);
};

let failed = false;
try {
  await openSettings();
  await clickMode("跟随系统");
  check(await until(`document.documentElement.getAttribute('data-theme') === 'system'`, 8000), 'theme mode switched to 跟随系统');
  check(await ev(`matchMedia('(prefers-color-scheme: dark)').matches === true`), 'OS preference is dark while theme mode is 跟随系统');
  await closeSettings();

  const promptStatus = await ev(`fetch('/api/sessions/' + ${JSON.stringify(SID)} + '/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '[mermaid-theme-probe]' }) }).then(r => r.status)`);
  check(promptStatus === 202, 'mock prompt accepted', String(promptStatus));
  check(await waitDiagrams(), 'five diagrams render (flow, linkStyle flow, sequence, class, state)', '5');

  const inspect = async (tag) => {
    const rows = await ev('window.__qaDiag()');
    const flow = rows[0], flowLink = rows[1], seq = rows[2], klass = rows[3], state = rows[4];
    console.log(`  -- ${tag}: bg=${flow?.bg} line=${flow?.flowLinks?.[0]}`);
    check(rows.length === 5, `${tag}: five diagram blobs inspected`, String(rows.length));
    check(flow?.flowLinks?.length >= 2 && flow.flowLinks.every((c) => contrast(c, flow.bg) >= 3),
      `${tag}: flowchart default edges have >= 3:1 contrast`, `${flow?.flowLinks?.map((c) => `${c} (${contrast(c, flow.bg).toFixed(1)}:1)`).join(', ')}`);
    check(contrast(flow?.flowLabel, flow?.bg) >= 3, `${tag}: flowchart edge label is readable`,
      `${flow?.flowLabel} (${contrast(flow?.flowLabel, flow?.bg).toFixed(1)}:1)`);
    check(flow?.explicit?.fill && sameRgb(flow.explicit.fill, 'rgb(219, 234, 254)'), `${tag}: explicit node fill is preserved`, flow?.explicit?.fill);
    check(flow?.explicit?.stroke && sameRgb(flow.explicit.stroke, 'rgb(37, 99, 235)'), `${tag}: explicit node stroke is preserved`, flow?.explicit?.stroke);
    check(flow?.explicit?.text && sameRgb(flow.explicit.text, 'rgb(17, 24, 39)'), `${tag}: explicit node text colour is preserved`, flow?.explicit?.text);
    check(flowLink?.linkStyle && sameRgb(flowLink.linkStyle, 'rgb(255, 0, 0)'), `${tag}: explicit linkStyle colour is preserved`, flowLink?.linkStyle);
    check(flowLink?.linkStyleWidth === '3px', `${tag}: explicit linkStyle width is preserved`, flowLink?.linkStyleWidth);
    check(flowLink?.flowLinks?.length >= 2 && contrast(flowLink.flowLinks[1], flowLink.bg) >= 3,
      `${tag}: unstyled edge beside linkStyle stays readable`, `${flowLink?.flowLinks?.[1]} (${contrast(flowLink?.flowLinks?.[1], flowLink?.bg).toFixed(1)}:1)`);
    check(seq?.seqLine && contrast(seq.seqLine, seq.bg) >= 3, `${tag}: sequence message line is readable`, `${seq?.seqLine} (${contrast(seq?.seqLine, seq?.bg).toFixed(1)}:1)`);
    check(seq?.seqText && contrast(seq.seqText, seq.bg) >= 3, `${tag}: sequence message text is readable`, `${seq?.seqText} (${contrast(seq?.seqText, seq?.bg).toFixed(1)}:1)`);
    check(klass?.classLine && contrast(klass.classLine, klass.bg) >= 3, `${tag}: class relation line is readable`, `${klass?.classLine} (${contrast(klass?.classLine, klass?.bg).toFixed(1)}:1)`);
    check(klass?.classText && contrast(klass.classText, klass.bg) >= 3, `${tag}: class title is readable`, `${klass?.classText} (${contrast(klass?.classText, klass?.bg).toFixed(1)}:1)`);
    check(state?.stateLine && contrast(state.stateLine, state.bg) >= 3, `${tag}: state transition line is readable`, `${state?.stateLine} (${contrast(state?.stateLine, state?.bg).toFixed(1)}:1)`);
    check(state?.stateText && contrast(state.stateText, state.bg) >= 3, `${tag}: state label is readable`, `${state?.stateText} (${contrast(state?.stateText, state?.bg).toFixed(1)}:1)`);
    return rows;
  };

  // 1) The exact #189 shape: system + dark OS must use Mermaid dark, not default.
  await waitLineTheme('dark');
  await inspect('system-dark');

  // 2) Switch to light: same page, no reload, every diagram re-rendered.
  const beforeLight = await blobUrls();
  await ev(`window.__qaThemeMarker = 'still-here'`);
  check(await pickMode("亮", beforeLight), 'all diagrams re-render after switching to 亮');
  check(await until(`document.documentElement.getAttribute('data-theme') === 'light'`, 5000), 'theme is light after switching to 亮');
  check(await waitLineTheme('light'), 'every diagram uses light-theme default edges');
  check(await ev(`window.__qaThemeMarker === 'still-here'`), 'theme switch did not reload the page');
  await inspect('light');

  // 3) Back to explicit dark.
  const beforeDark = await blobUrls();
  check(await pickMode("暗", beforeDark), 'all diagrams re-render after switching to 暗');
  check(await until(`document.documentElement.getAttribute('data-theme') === 'dark'`, 5000), 'theme is dark after switching to 暗');
  check(await waitLineTheme('dark'), 'every diagram uses dark-theme default edges');
  await inspect('explicit-dark');

  // 4) System + light OS, then OS flips to dark while mode stays "system".
  await setMedia("light");
  const beforeSystemLight = await blobUrls();
  check(await pickMode("跟随系统", beforeSystemLight), 'all diagrams re-render for system-light');
  check(await until(`document.documentElement.getAttribute('data-theme') === 'system' && !matchMedia('(prefers-color-scheme: dark)').matches`, 5000), 'system mode sees a light OS');
  check(await waitLineTheme('light'), 'every diagram uses light-theme default edges for system-light');
  await inspect('system-light');
  const beforeOsFlip = await blobUrls();
  await setMedia("dark");
  check(await until(`matchMedia('(prefers-color-scheme: dark)').matches === true`, 5000), 'emulated OS flips to dark');
  check(await waitDiagrams(beforeOsFlip), 'all diagrams re-render when the OS palette flips');
  check(await waitLineTheme('dark'), 'every diagram uses dark-theme default edges after the OS flip');
  await inspect('system-dark-after-os-flip');
} catch (e) {
  failed = true;
  check(false, 'sweep completed without exception', String(e?.message || e));
} finally {
  // Restore the operator/dev account's original theme and browser preference.
  try {
    await ev(`fetch('/api/settings',{method:'PUT',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({theme:${JSON.stringify(originalTheme)}})}).then(r=>r.status)`);
    await ev(`localStorage.setItem('hermes-studio.theme', ${JSON.stringify(JSON.stringify(originalTheme))})`);
  } catch { /* best effort */ }
  await send("Emulation.setEmulatedMedia", { features: [] }).catch(() => {});
  try { await fetch(`${CDP}/json/close/${tabId}`); } catch { /* tab already gone */ }
  ws.close();
}

console.log(`\n${fail ? "FAIL" : "GREEN"} — ${pass} passed, ${fail} failed`);
process.exit(fail || failed ? 1 : 0);

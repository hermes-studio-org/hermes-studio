// QA: Main Bot is a pinned, always-visible control above New Session — not a row in the scrolling
// session list. The 「常驻总控」 hint lives on the SAME line, to the right of the name; it must not
// add a second row of height. Three postures: wide expanded, wide compact (60px), phone drawer.
//
//   CDP=http://127.0.0.1:9223 BASE=http://127.0.0.1:8901 node scripts/qa/main-bot-pin-dom.mjs
import { readFileSync } from "node:fs";
import path from "node:path";

const CDP = process.env.CDP || "http://127.0.0.1:9223";
const BASE = process.env.BASE || "http://127.0.0.1:8901";
const U = process.env.QA_USER || "scratch";
const P = process.env.QA_PASS || process.env.HERMES_STUDIO_PASS || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  ok ? pass++ : fail++;
};

// Static source guard: the pinned block must be an <aside> child before .new-btn, and the hint must
// be inside the row (inline), not a separate line above it.
{
  const app = readFileSync(path.join(import.meta.dirname, "../../packages/web/src/App.tsx"), "utf8");
  const css = readFileSync(path.join(import.meta.dirname, "../../packages/web/src/theme.css"), "utf8");
  const pinnedAt = app.indexOf('className="rail-pinned"');
  const newAt = app.indexOf('className="new-btn"');
  const listAt = app.indexOf('className={`session-list');
  check("source: rail-pinned is an aside child before new-btn and session-list",
    pinnedAt > 0 && newAt > pinnedAt && listAt > newAt);
  check("source: inline role hint is data-rail-main-role, not a standalone label",
    app.includes('data-rail-main-role="1"') && !app.includes('rail-pinned-label'));
  check("source: pinned container is flex-none (not sticky)",
    /\.rail-pinned\s*\{[^}]*flex:\s*0\s+0\s+auto/.test(css) && !/\.rail-pinned\s*\{[^}]*position:\s*sticky/.test(css));
}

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
  const mid = ++id;
  const timer = setTimeout(() => { waiting.delete(mid); rej(new Error("TIMEOUT " + method)); }, 25000);
  waiting.set(mid, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval failed");
  return r.result.value;
};
const close = async () => {
  try { ws.close(); } catch { /* gone */ }
  try { await fetch(`${CDP}/json/close/${tab.id}`); } catch { /* gone */ }
};

try {
  await send("Runtime.enable"); await send("Page.enable");
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 820, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: BASE });
  await sleep(1800);
  const login = await ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({username:${JSON.stringify(U)},password:${JSON.stringify(P)}})}).then(r=>r.status)`);
  check("logged in", login === 200, `status ${login}`);
  // Fixtures: a Main Bot and one ordinary session for the row-height comparison.
  const ids = await ev(`(async () => {
    const main = await fetch('/api/main-bot',{method:'POST'}).then(r=>r.json());
    const other = await fetch('/api/sessions',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({backend:'mock',cwd:'/tmp'})}).then(r=>r.json());
    return {main: main.session?.id, other: other.id};
  })()`);
  check("fixtures: main + ordinary session", Boolean(ids.main && ids.other), JSON.stringify(ids));

  const reload = async (mode, mobile = false) => {
    await ev(`localStorage.setItem('hermes-studio.rail-mode','${mode}')`);
    await send("Page.reload"); await sleep(2200);
    await ev(`(() => { if(document.getElementById('qa-no-anim')) return true;
      const s=document.createElement('style'); s.id='qa-no-anim';
      s.textContent='*,*::before,*::after{transition:none !important;animation:none !important}';
      document.head.appendChild(s); return true; })()`);
    for (let i = 0; i < 30; i++) {
      if (await ev(`!!document.querySelector('.rail-pinned')`)) break;
      await sleep(150);
    }
  };

  // ---- ① wide / expanded -------------------------------------------------------------------
  await reload("expanded");
  const dom = await ev(`(() => {
    const q = s => document.querySelector(s);
    const aside = q('.sidebar'), pinned = q('.rail-pinned'), list = q('.session-list');
    const row = pinned?.querySelector('.session-item');
    const hint = pinned?.querySelector('[data-rail-main-role]');
    const title = pinned?.querySelector('.session-item .title');
    const normal = list?.querySelector('.session-item');
    const nameEl = pinned?.querySelector('.rail-main-name');
    const nameBox = nameEl ? (() => { const rg=document.createRange(); rg.selectNodeContents(nameEl);
      const x=rg.getBoundingClientRect(); return {left:+x.left.toFixed(1),right:+x.right.toFixed(1)}; })() : null;
    const r = e => e ? (({top,left,right,bottom,width,height})=>({top:+top.toFixed(1),left:+left.toFixed(1),right:+right.toFixed(1),bottom:+bottom.toFixed(1),width:+width.toFixed(1),height:+height.toFixed(1)}))(e.getBoundingClientRect()) : null;
    return {
      directChild: pinned?.parentElement === aside,
      beforeNew: pinned && q('.new-btn') ? pinned.compareDocumentPosition(q('.new-btn')) & Node.DOCUMENT_POSITION_FOLLOWING : 0,
      afterNav: pinned && q('.rail-nav-divider') ? pinned.compareDocumentPosition(q('.rail-nav-divider')) & Node.DOCUMENT_POSITION_PRECEDING : 0,
      inList: !!list?.contains(row), rowData: row?.getAttribute('data-session'),
      row: r(row), title: r(title), hint: r(hint), normal: r(normal), name: nameBox,
      hintText: hint?.textContent || '', hintTag: hint?.tagName || '',
      hintInTitle: !!title?.contains(hint)
    };
  })()`);
  check("wide: pinned is a direct aside child between nav divider and new-btn",
    dom.directChild && Boolean(dom.beforeNew) && Boolean(dom.afterNav), JSON.stringify(dom));
  check("wide: Main Bot row is NOT inside .session-list", !dom.inList && dom.rowData === ids.main, String(dom.rowData));
  check("wide: hint is to the right of the name, on the same line, inside the row",
    Boolean(dom.hint) && !dom.hintInTitle && dom.hint.left >= dom.title.right - 1
      && dom.hint.top >= dom.row.top - 1 && dom.hint.bottom <= dom.row.bottom + 1,
    `title=${JSON.stringify(dom.title)} hint=${JSON.stringify(dom.hint)}`);
  check("wide: inline hint adds no row height (<= ordinary session row + 2px)",
    dom.row && dom.normal && dom.row.height <= dom.normal.height + 2,
    `pinned=${dom.row?.height} normal=${dom.normal?.height}`);
  check("wide: hint text is 常驻总控", dom.hintText === "常驻总控", dom.hintText);
  const hintPaint = await ev(`(() => {
    const h = document.querySelector('[data-rail-main-role]'); if (!h) return null;
    // Build the completion-card role line in place so we compare the REAL resolved colours,
    // not a guess about which token each selector uses.
    const wrap = document.createElement('div');
    wrap.className = 'msg user completion-msg';
    const role = document.createElement('span'); role.className = 'role'; role.textContent = 'x';
    wrap.appendChild(role); document.body.appendChild(wrap);
    const card = getComputedStyle(role).color; wrap.remove();
    const cs = getComputedStyle(h);
    return { color: cs.color, card, shrink: cs.flexShrink, ws: cs.whiteSpace, size: cs.fontSize };
  })()`);
  check("wide: hint is exactly the completion card role blue (var(--accent))",
    Boolean(hintPaint) && hintPaint.color === hintPaint.card, JSON.stringify(hintPaint));
  check("wide: hint never shrinks or wraps", Boolean(hintPaint) && hintPaint.shrink === "0" && hintPaint.ws === "nowrap",
    JSON.stringify(hintPaint));
  check("wide: Main Bot name is not clipped by the inline hint",
    Boolean(dom.name) && dom.name.right <= dom.title.right + 1,
    `name=${JSON.stringify(dom.name)} title=${JSON.stringify(dom.title)}`);

  const scroll = await ev(`(() => {
    const q = s => document.querySelector(s);
    const list = q('.session-list');
    const y = e => e ? +e.getBoundingClientRect().top.toFixed(1) : null;
    const fixed = () => ({pinned:y(q('.rail-pinned')), next: y(q('.new-btn')), search: y(q('.rail-search-wrap')), list: y(list)});
    const inner = () => y(document.querySelector('.session-list .session-item, .session-list .rail-group'));
    list.scrollTop = 0; const a = fixed(), ia = inner();
    list.scrollTop = 160;
    const b = fixed(), ib = inner();
    return {a,b,ia,ib,scrollTop:list.scrollTop};
  })()`);
  const stable = ["pinned", "next", "search"].every((k) => Math.abs(scroll.a[k] - scroll.b[k]) <= 1);
  check("scroll: pinned / new-btn / search do not move", stable, JSON.stringify(scroll));
  check("scroll: session list content actually moved", Math.abs((scroll.ia ?? 0) - (scroll.ib ?? 0)) > 20,
    `${scroll.ia} -> ${scroll.ib}`);

  // Search-miss guard: an existing Main Bot that does not match must NOT show the create button.
  const searchMiss = await ev(`(async () => {
    const input = document.querySelector('.rail-search');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'zzz-no-match-zzz');
    input.dispatchEvent(new Event('input', {bubbles:true}));
    await new Promise(r=>setTimeout(r,350));
    return {pinned:!!document.querySelector('.rail-pinned'), create:!!document.querySelector('[data-main-create]')};
  })()`);
  check("search miss hides pinned block and never shows create", searchMiss.pinned === false && searchMiss.create === false,
    JSON.stringify(searchMiss));

  // Compact: 60px strip, no text overflow, star still visible, hint hidden.
  await ev(`localStorage.setItem('hermes-studio.rail-mode','compact')`);
  await send("Page.reload"); await sleep(2200);
  await ev(`(() => { const s=document.createElement('style'); s.id='qa-no-anim';
    s.textContent='*,*::before,*::after{transition:none !important;animation:none !important}'; document.head.appendChild(s); return true; })()`);
  const compact = await ev(`(() => {
    const side=document.querySelector('.sidebar'), pin=document.querySelector('.rail-pinned');
    if(!side||!pin) return {err:'missing'};
    const star=pin.querySelector('.main-star'), hint=pin.querySelector('[data-rail-main-role]');
    return {mode:side.className, pinnedW:+pin.getBoundingClientRect().width.toFixed(1),
      sideW:+side.getBoundingClientRect().width.toFixed(1),
      overflow:side.scrollWidth>side.clientWidth+1,
      starVisible:!!star && getComputedStyle(star).display!=='none',
      hintVisible:!!hint && getComputedStyle(hint).display!=='none'};
  })()`);
  check("compact: pinned fits 60px strip without horizontal overflow",
    compact.mode?.includes('compact') && !compact.overflow && compact.pinnedW <= compact.sideW,
    JSON.stringify(compact));
  check("compact: star stays visible, inline hint hidden", compact.starVisible && !compact.hintVisible, JSON.stringify(compact));

  // Phone drawer: rail is fixed/translated; pinned stays at its top while the list scrolls.
  await send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 760, deviceScaleFactor: 1, mobile: true });
  await ev(`localStorage.setItem('hermes-studio.rail-mode','expanded')`);
  await send("Page.reload"); await sleep(2200);
  await ev(`document.querySelector('.menu-btn')?.click()`); await sleep(400);
  await ev(`(() => { const s=document.createElement('style'); s.id='qa-no-anim';
    s.textContent='*,*::before,*::after{transition:none !important;animation:none !important}'; document.head.appendChild(s); return true; })()`);
  const phone = await ev(`(() => {
    const q=s=>document.querySelector(s), side=q('.sidebar'), pin=q('.rail-pinned'), list=q('.session-list');
    const y=e=>e?+e.getBoundingClientRect().top.toFixed(1):null;
    const r=e=>e?(({top,left,right,bottom})=>({top:+top.toFixed(1),left:+left.toFixed(1),right:+right.toFixed(1),bottom:+bottom.toFixed(1)}))(e.getBoundingClientRect()):null;
    if(!side||!pin||!list) return {err:'missing'};
    const before=y(pin), hint=q('[data-rail-main-role]'), hintEl=hint, row=pin?.querySelector('.session-item');
    list.scrollTop=160;
    return {open:side.classList.contains('open'), before, after:y(pin),
      inList:list.contains(pin), hintVisible:!!hint&&getComputedStyle(hint).display!=='none',
      hintText:hint?.textContent||'', hint:hintEl?r(hintEl):null, row:row?r(row):null,
      listH:+list.getBoundingClientRect().height.toFixed(1)};
  })()`);
  check("phone: drawer open, pinned visible at top and outside the scroller",
    phone.open && !phone.inList && phone.before > 0 && phone.listH > 40, JSON.stringify(phone));
  check("phone: pinned top unchanged when the list scrolls", Math.abs(phone.before - phone.after) <= 1, JSON.stringify(phone));
  check("phone: inline hint is visible on the same row as Main Bot",
    phone.hintVisible === true && phone.hintText === "常驻总控" && Boolean(phone.hint) && Boolean(phone.row)
      && phone.hint.top >= phone.row.top - 1 && phone.hint.bottom <= phone.row.bottom + 1
      && phone.hint.left >= phone.row.left, JSON.stringify(phone));
} finally {
  await close();
}

console.log(`\nmain-bot-pin-dom: ${pass}/${pass + fail} assertions passed`);
process.exit(fail ? 1 : 0);

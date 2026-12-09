// QA: the rail's incremental recent-N rule. A workspace group starts at five sessions; each
// 「再显示 N 条」 click doubles the absolute limit (10 / 20 / 40 / 80 / 100) instead of showing
// everything at once. A search still shows every match; a pinned active/approval row is never lost.
//
// Drives the user's Edge over raw CDP against the scratch instance on :8901.
//   node scripts/qa/rail-recent-sweep.mjs        (CDP/BASE/QA_USER/QA_PASS overridable)
const CDP = process.env.CDP ?? "http://127.0.0.1:9222";
const BASE = process.env.BASE ?? "http://127.0.0.1:8901";
const U = process.env.QA_USER ?? "scratch", P = process.env.QA_PASS ?? "scratch-pass-1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const t = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
await sleep(2600);
const ws = new WebSocket(t.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const w = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && w.has(m.id)) { const x = w.get(m.id); w.delete(m.id); m.error ? x.rej(new Error(JSON.stringify(m.error))) : x.res(m.result); } };
const send = (m, p = {}, to = 25000) => new Promise((res, rej) => {
  const mid = ++id; const timer = setTimeout(() => { w.delete(mid); rej(new Error("TIMEOUT " + m)); }, to);
  w.set(mid, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
  ws.send(JSON.stringify({ id: mid, method: m, params: p }));
});
const ev = async (x, to = 25000) => {
  const r = await send("Runtime.evaluate", { expression: x, returnByValue: true, awaitPromise: true }, to);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval failed");
  return r.result.value;
};
await send("Page.enable"); await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await sleep(400);

const DIR = `/tmp/as-recent-${Date.now() % 100000}`;
const N = 45; // enough for 5 → 10 → 20 → 40 → 45
await (await import("node:fs/promises")).mkdir(DIR, { recursive: true });

// --- fixture: 45 sessions in ONE directory; the last one gets a turn so ordering is deterministic
const seeded = await ev(`(async () => {
  await fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({username:${JSON.stringify(U)},password:${JSON.stringify(P)}})}).then((r)=>r.status);
  localStorage.removeItem('hermes-studio.railMore');
  localStorage.removeItem('hermes-studio.railClosed');
  localStorage.removeItem('hermes-studio.railSections');
  localStorage.setItem('hermes-studio.railGroup','workspace');
  localStorage.removeItem('hermes-studio.active');
  const out = [];
  for (let i = 0; i < ${N}; i++) {
    const s = await fetch('/api/sessions',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({backend:'mock',cwd:${JSON.stringify(DIR)}})}).then((r)=>r.json());
    out.push(s.id);
  }
  await fetch('/api/sessions/'+out[out.length-1]+'/prompt',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({text:'喂'})});
  return out;
})()`);
console.log(`fixture: ${N} sessions in ${DIR}`);

const reload = async () => { await send("Page.reload", { ignoreCache: true }); await sleep(3800); };
await reload();

const rootSel = (section) => section === "arch" ? "#rail-archived" : "#rail-workspaces";
const readGroup = (dir, section = "ws") => ev(`(() => {
  const root = document.querySelector(${JSON.stringify(rootSel(section))});
  const g = [...(root?.querySelectorAll('.rail-group') ?? [])].find((x) =>
    x.querySelector('.rail-group-head')?.dataset.workspace === ${JSON.stringify(dir)});
  if (!g) return { missing: true,
    have: [...document.querySelectorAll('.rail-group-head')].map((h) => h.dataset.workspace) };
  return {
    rows: [...g.querySelectorAll('.session-item')].map((r) => r.dataset.session),
    count: g.querySelector('.rail-group-count')?.textContent?.trim() ?? '',
    more: g.querySelector('.rail-more')?.textContent?.trim() ?? '',
    moreOpen: g.querySelector('.rail-more')?.getAttribute('aria-expanded') ?? '',
    stored: JSON.parse(localStorage.getItem('hermes-studio.railMore') ?? '{}'),
  }; })()`);
const clickMore = (dir, section = "ws") => ev(`(async () => {
  const pick = () => {
    const root = document.querySelector(${JSON.stringify(rootSel(section))});
    return [...(root?.querySelectorAll('.rail-group') ?? [])].find((x) =>
      x.querySelector('.rail-group-head')?.dataset.workspace === ${JSON.stringify(dir)});
  };
  const g = pick(); if (!g?.querySelector('.rail-more')) return { missing: true };
  g.querySelector('.rail-more').click();
  await new Promise((r) => setTimeout(r, 600));
  const g2 = pick();
  return { rows: [...g2.querySelectorAll('.session-item')].map((r) => r.dataset.session),
    more: g2.querySelector('.rail-more')?.textContent?.trim() ?? '',
    stored: JSON.parse(localStorage.getItem('hermes-studio.railMore') ?? '{}') };
})()`);
const setStored = (obj) => ev(`(() => { localStorage.setItem('hermes-studio.railMore', ${JSON.stringify(JSON.stringify(obj))}); return true; })()`);
const expected = (limit) => seeded.slice(N - limit).reverse();

// --- default: five rows, and the label names the real delta -----------------------------------
const collapsed = await readGroup(DIR);
check("the group renders and is open by default", !collapsed.missing && collapsed.rows.length > 0, JSON.stringify(collapsed));
check("…showing only the newest five", collapsed.rows.length === 5, `rows=${collapsed.rows.length}`);
check("…with a short 再显示 5 条 label (not 展开其余 N 条)", /再显示\s*5\s*条/.test(collapsed.more), JSON.stringify(collapsed.more));
check("…and the count badge reports the whole group", collapsed.count.startsWith(String(N)), JSON.stringify(collapsed.count));
check("…newest-first", collapsed.rows.join(",") === expected(5).join(","), JSON.stringify(collapsed.rows));

// --- a folded group must not keep the incremental affordance ----------------------------------
// The group head and the 再显示 row live in the same .rail-group. Folding the head hid the body
// but left the button behind (operator report), so assert BOTH the empty body and no affordance.
const folded = await ev(`(async () => {
  const pick = () => {
    const root = document.querySelector('#rail-workspaces');
    return [...(root?.querySelectorAll('.rail-group') ?? [])].find((x) =>
      x.querySelector('.rail-group-head')?.dataset.workspace === ${JSON.stringify(DIR)});
  };
  const g = pick(); if (!g) return { missing: true };
  g.querySelector('.rail-group-head').click();
  await new Promise((r) => setTimeout(r, 500));
  const f = pick();
  return {
    expanded: f?.querySelector('.rail-group-head')?.getAttribute('aria-expanded') ?? '',
    body: !!f?.querySelector('.rail-group-body'),
    more: !!f?.querySelector('.rail-more'),
    moreRow: !!f?.querySelector('.rail-more-row'),
    moreText: f?.querySelector('.rail-more')?.textContent?.trim() ?? '',
  };
})()`);
check("a folded group shows no 再显示 affordance (not even an empty slot)",
  folded.expanded === "false" && !folded.body && !folded.more && !folded.moreRow, JSON.stringify(folded));
// reopen so every later assertion measures the expanded progression
await ev(`(async () => {
  const root = document.querySelector('#rail-workspaces');
  const g = [...(root?.querySelectorAll('.rail-group') ?? [])].find((x) =>
    x.querySelector('.rail-group-head')?.dataset.workspace === ${JSON.stringify(DIR)});
  g?.querySelector('.rail-group-head')?.click();
  await new Promise((r) => setTimeout(r, 500));
  return true;
})()`);
const reopened = await readGroup(DIR);
check("…reopening restores the five-row window and its affordance",
  reopened.rows.length === 5 && /再显示\s*5\s*条/.test(reopened.more), JSON.stringify(reopened));

// --- four clicks: 5 → 10 → 20 → 40 → 45 -------------------------------------------------------
const steps = [];
for (let i = 0; i < 4; i++) steps.push(await clickMore(DIR));
check("click 1 shows 10 rows and promises 10 more", steps[0].rows.length === 10 && /再显示\s*10\s*条/.test(steps[0].more),
  JSON.stringify({ rows: steps[0].rows.length, more: steps[0].more }));
check("click 2 shows 20 rows and promises 20 more", steps[1].rows.length === 20 && /再显示\s*20\s*条/.test(steps[1].more),
  JSON.stringify({ rows: steps[1].rows.length, more: steps[1].more }));
check("click 3 shows 40 rows and promises the remaining 5", steps[2].rows.length === 40 && /再显示\s*5\s*条/.test(steps[2].more),
  JSON.stringify({ rows: steps[2].rows.length, more: steps[2].more }));
check("click 4 shows all 45 and flips to 收起", steps[3].rows.length === N && /收起/.test(steps[3].more),
  JSON.stringify({ rows: steps[3].rows.length, more: steps[3].more }));
check("…the whole progression keeps the newest-first order",
  steps[2].rows.join(",") === expected(40).join(","), JSON.stringify(steps[2].rows.slice(0, 3)));
check("…the persisted value is the absolute limit, not a boolean", steps[2].stored[`ws:${DIR}`] === 40,
  JSON.stringify(steps[2].stored));
const recol = await clickMore(DIR);
check("「收起」 folds back to five and clears the stored limit", recol.rows.length === 5 &&
  /再显示\s*5\s*条/.test(recol.more) && recol.stored[`ws:${DIR}`] === 0, JSON.stringify(recol.stored));

// --- persistence: a reload (or a new turn/session switch) never resets ------------------------
await clickMore(DIR);
await reload();
const persisted = await readGroup(DIR);
check("an incremental limit survives a full reload", persisted.rows.length === 10 && /再显示\s*10\s*条/.test(persisted.more),
  JSON.stringify({ rows: persisted.rows.length, more: persisted.more, stored: persisted.stored }));

// --- cap 100 ----------------------------------------------------------------------------------
await setStored({ [`ws:${DIR}`]: 100 });
await reload();
const capped = await readGroup(DIR);
check("the 100-row ceiling shows the whole fixture and offers only 收起",
  capped.rows.length === N && /已到上限/.test(capped.more), JSON.stringify({ rows: capped.rows.length, more: capped.more }));
await clickMore(DIR);

// --- legacy migration: true → -1 (全展开), not a silent shrink ------------------------------
await setStored({ [`ws:${DIR}`]: true });
await reload();
const legacy = await readGroup(DIR);
check("an old boolean true still shows every row", legacy.rows.length === N && /收起/.test(legacy.more),
  JSON.stringify({ rows: legacy.rows.length, more: legacy.more }));
const migrated = await clickMore(DIR);
check("clicking 收起 migrates the stored value to 0", migrated.rows.length === 5 && migrated.stored[`ws:${DIR}`] === 0,
  JSON.stringify(migrated.stored));

// --- pinned active row: it stays visible, and the label still counts the true delta -----------
await ev(`(async () => {
  const oldest = ${JSON.stringify(seeded[0])};
  await fetch('/api/sessions/'+oldest+'/resume',{method:'POST'});
  localStorage.setItem('hermes-studio.active', oldest); return true;
})()`);
await reload();
const activeView = await readGroup(DIR);
check("the group holding the ACTIVE session still folds to five", activeView.rows.length === 5,
  `rows=${activeView.rows.length}`);
check("…and the row you are IN is pinned inside them", activeView.rows.includes(seeded[0]),
  JSON.stringify({ rows: activeView.rows, active: seeded[0] }));
check("…and the label is still the hidden delta, not a stale row count", /再显示\s*5\s*条/.test(activeView.more),
  JSON.stringify(activeView.more));
const afterPin = await clickMore(DIR);
check("…one click adds five rows even with a pinned row", afterPin.rows.length === 10 && afterPin.rows.includes(seeded[0]),
  JSON.stringify({ rows: afterPin.rows.length, more: afterPin.more }));

// --- search still shows every match and hides the affordance ----------------------------------
const searched = await ev(`(async () => {
  const box = document.querySelector('.rail-search');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(box, ${JSON.stringify(`as-recent-${String(DIR).split("-").pop()}`)});
  box.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 800));
  const root = document.querySelector('#rail-workspaces');
  const g = [...root.querySelectorAll('.rail-group')].find((x) =>
    x.querySelector('.rail-group-head')?.dataset.workspace === ${JSON.stringify(DIR)});
  return { rows: g ? g.querySelectorAll('.session-item').length : -1, more: Boolean(g?.querySelector('.rail-more')) };
})()`);
check("a search shows every match and hides 再显示", searched.rows === N && !searched.more, JSON.stringify(searched));
const cleared = await ev(`(async () => {
  const box = document.querySelector('.rail-search');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(box, ''); box.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 700)); return true;
})()`);
const afterSearch = await readGroup(DIR);
check("clearing a search restores the stored incremental limit (10)", afterSearch.rows.length === 10,
  JSON.stringify({ rows: afterSearch.rows.length }));

// --- ws:/arch: and stage: keys do not collide ------------------------------------------------
await ev(`(async () => { await fetch('/api/sessions/${seeded[0]}/archive',{method:'POST'}); return true; })()`);
await setStored({ [`ws:${DIR}`]: 10 });
await reload();
const wsGroup = await readGroup(DIR, "ws");
const archGroup = await readGroup(DIR, "arch");
check("archiving a session does not change the workspace's stored limit",
  wsGroup.rows.length >= 10 && wsGroup.stored[`ws:${DIR}`] === 10, JSON.stringify({ rows: wsGroup.rows.length, stored: wsGroup.stored }));
check("the archived section uses its own key (no arch: value leaked in)",
  !archGroup.missing && archGroup.stored[`arch:${DIR}`] === undefined, JSON.stringify({ missing: archGroup.missing, stored: archGroup.stored }));
await ev(`(() => {
  localStorage.setItem('hermes-studio.railGroup','stage');
  const m = JSON.parse(localStorage.getItem('hermes-studio.railMore') ?? '{}');
  m['ws:stage:unclassified'] = 10;
  localStorage.setItem('hermes-studio.railMore', JSON.stringify(m));
  return true;
})()`);
await reload();
const stageGroup = await readGroup("stage:unclassified", "ws");
check("a stage group keeps a separate absolute limit", stageGroup.rows.length === 10,
  JSON.stringify({ rows: stageGroup.rows.length, more: stageGroup.more }));
await ev(`(() => { localStorage.setItem('hermes-studio.railGroup','workspace'); return true; })()`);
await reload();
const backToWs = await readGroup(DIR, "ws");
check("switching grouping modes does not prune the workspace's stored limit",
  backToWs.rows.length >= 10 && backToWs.stored[`ws:${DIR}`] === 10,
  JSON.stringify({ rows: backToWs.rows.length, stored: backToWs.stored }));

// --- phone drawer: the short label must not wrap ---------------------------------------------
await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
await sleep(700);
const phone = await ev(`(() => {
  const b = document.querySelector('#rail-workspaces .rail-more');
  if (!b) return { missing: true };
  const r = b.getBoundingClientRect();
  return { w: r.width, h: r.height, vw: innerWidth, ws: getComputedStyle(b).whiteSpace,
    overflow: b.scrollWidth - b.clientWidth };
})()`);
check("the 再显示 label stays on one line in a 390px drawer",
  !phone.missing && phone.ws === "nowrap" && phone.h <= 40 && phone.w <= phone.vw && phone.overflow <= 1,
  JSON.stringify(phone));
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} ok, ${fail} failed`);
try { await fetch(`${CDP}/json/close/${t.id}`); } catch { /* tab already gone */ }
process.exit(fail === 0 ? 0 : 1);

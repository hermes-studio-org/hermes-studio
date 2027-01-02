// Composer skills, measured on the real page: `/` puts installed skills in their own group below
// the transport commands, the toolbar star opens the same picker as a searchable list, selecting
// one or more builds the `/skill-a /skill-b task` prompt, and sent messages render skill chips
// instead of spelling the invocation out as prose. Uses the mock backend so CI needs no Hermes.
//
//   CDP=http://127.0.0.1:9223 PORT=8901 node scripts/qa/skill-slash-sweep.mjs
const CDP = process.env.CDP ?? "http://127.0.0.1:9222";
const BASE = process.env.BASE ?? `http://127.0.0.1:${process.env.PORT ?? 8901}`;
const U = process.env.QA_USER ?? "scratch", P = process.env.QA_PASS ?? "scratch-pass-1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const t = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
await sleep(2000);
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
const closeTab = async () => { await fetch(`${CDP}/json/close/${t.id}`).catch(() => {}); };
const waitFor = async (expr, ms = 15_000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await ev(expr).catch(() => 0)) return true; await sleep(200); }
  return false;
};
/** Type into the composer the way a person does (a real input event, so React sees it). */
const typeInto = async (text, selector = ".composer textarea") => {
  await ev(`(document.querySelector(${JSON.stringify(selector)}).focus(), 1)`);
  await send("Input.insertText", { text });
};
/** Replace the composer value (used to change a slash query between steps). */
const setComposer = async (value, selector = ".composer textarea") => ev(`(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.focus();
  return el.value;
})()`);
const key = async (k, selector = ".composer textarea") => ev(`(async () => {
  const el = document.querySelector(${JSON.stringify(selector)});
  const e = new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, code: ${JSON.stringify(k)}, bubbles: true, cancelable: true });
  el.dispatchEvent(e);
  await new Promise((r) => setTimeout(r, 120));
  return { prevented: e.defaultPrevented };
})()`);
const chips = async () => ev(`[...document.querySelectorAll('.skill-row .skill-chip')].map(e => e.innerText.trim())`);
const paletteRows = async () => ev(`[...document.querySelectorAll('.slash-palette .slash-item')].map(e => e.querySelector('.cmd')?.textContent || e.innerText)`);
const clickSkillRow = async (name) => ev(`(() => {
  const row = [...document.querySelectorAll('.slash-palette .slash-item')]
    .find(e => e.querySelector('.cmd')?.textContent === ${JSON.stringify("/" + name)});
  if (!row) return false;
  row.click();
  return true;
})()`);

let chat = null;

try {
  const login = await ev(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:${JSON.stringify(U)},password:${JSON.stringify(P)}})}).then(r=>r.status)`);
  if (login !== 200) throw new Error(`QA login returned ${login} — wrong instance (HERMES_STUDIO_DATA?)`);
  const api = async (path, init = {}) => ev(`(async () => {
    const r = await fetch(${JSON.stringify(path)}, ${JSON.stringify({ headers: { "content-type": "application/json" }, ...init })});
    const body = await r.text();
    try { return { status: r.status, body: JSON.parse(body) }; } catch { return { status: r.status, body }; }
  })()`);

  chat = (await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "skill slash sweep（自动删除）" }) })).body?.id;
  if (!chat) throw new Error("could not create the probe session");
  await ev(`location.href = ${JSON.stringify(BASE)} + '/?session=' + ${JSON.stringify(chat)}`);
  if (!(await waitFor(`document.querySelector('.composer textarea') && document.querySelector('[data-testid=tb-skills]') ? 1 : 0`))) {
    throw new Error("the skill button never appeared (mock must advertise skills)");
  }
  await sleep(500);

  const composerPlaceholder = await ev(`document.querySelector('.composer textarea')?.placeholder || ''`);
  check("the composer placeholder is the minimal invitation", composerPlaceholder === "Ask anything…", composerPlaceholder);
  const composerTitle = await ev(`document.querySelector('.composer textarea')?.getAttribute('title') || ''`);
  check("the composer tooltip names commands, skills and @ hand off",
    /\/ commands & skills/.test(composerTitle) && /@ hand off/.test(composerTitle), composerTitle);

  // ---- `/` palette: Commands group stays first, Skills group below it ----
  await typeInto("/");
  check("typing `/` opens the palette", await waitFor(`document.querySelector('.slash-palette') ? 1 : 0`, 4000));
  const groups = await ev(`[...document.querySelectorAll('.slash-palette .slash-group')].map(e => e.textContent.trim())`);
  check("the palette labels Commands and Skills", groups.join(",") === "Commands,Skills", groups.join(","));
  const allRows = await paletteRows();
  check("a transport command is still in Commands", allRows.includes("/help"), allRows.slice(0, 3).join(" "));
  check("mock skills are listed below the commands", allRows.includes("/research") && allRows.includes("/review"));

  await setComposer("/research");
  const filtered = await paletteRows();
  check("a skill-only query narrows to the skill", filtered.join(",") === "/research", filtered.join(","));
  const src = await ev(`document.querySelector('.slash-palette .slash-item .src')?.innerText || ''`);
  check("the skill row shows provenance and usage", /agent/.test(src) && /7×/.test(src), src);
  await key("Enter");
  check("Enter selects the skill as a chip and clears the slash query",
    (await chips()).join(",") === "/research" && (await ev(`document.querySelector('.composer textarea').value`)) === "");
  check("selecting a skill closes the palette", !(await ev(`document.querySelector('.slash-palette') ? 1 : 0`)));

  // ---- toolbar star: searchable picker that leaves the task text intact ----
  await typeInto("analyze the cache");
  await ev(`(document.querySelector('[data-testid=tb-skills]').click(), 1)`);
  check("the toolbar star opens the skill picker", await waitFor(`document.querySelector('.slash-search') ? 1 : 0`, 4000));
  check("the toolbar picker is labelled and searches", await ev(`document.querySelector('.slash-palette')?.getAttribute('aria-label') === 'skills'`));
  const beforeSearch = await paletteRows();
  check("the toolbar picker lists skills without transport commands",
    beforeSearch.includes("/review") && !beforeSearch.includes("/help"), beforeSearch.join(","));
  await typeInto("review", ".slash-search");
  const searched = await paletteRows();
  check("the picker search narrows by name", searched.join(",") === "/review", searched.join(","));
  check("picking from the toolbar adds a second chip without touching the task text",
    await clickSkillRow("review") && await waitFor(`document.querySelectorAll('.skill-row .skill-chip').length === 2 ? 1 : 0`, 3000)
      && (await ev(`document.querySelector('.composer textarea').value`)) === "analyze the cache");
  check("chips keep selection order", (await chips()).join(",") === "/research,/review", (await chips()).join(","));

  // ---- remove + re-add from the toolbar, then send the stacked invocation ----
  await ev(`(document.querySelector('[aria-label="remove skill review"]').click(), 1)`);
  await waitFor(`document.querySelectorAll('.skill-row .skill-chip').length === 1 ? 1 : 0`, 2000);
  check("removing a chip leaves the other skill and the task text",
    (await chips()).join(",") === "/research" && (await ev(`document.querySelector('.composer textarea').value`)) === "analyze the cache");
  await ev(`(document.querySelector('[data-testid=tb-skills]').click(), 1)`);
  await waitFor(`document.querySelector('.slash-search') ? 1 : 0`, 3000);
  await typeInto("review", ".slash-search");
  await clickSkillRow("review");
  check("re-adding from the toolbar restores both chips",
    await waitFor(`document.querySelectorAll('.skill-row .skill-chip').length === 2 ? 1 : 0`, 3000));

  await ev(`(document.querySelector('.composer textarea').focus(), 1)`);
  await key("Enter");
  check("sending clears the chip row", await waitFor(`document.querySelectorAll('.skill-row .skill-chip').length === 0 ? 1 : 0`, 3000));
  const latest = await ev(`(async () => {
    const r = await fetch(${JSON.stringify(`/api/sessions/${chat}/messages`)});
    const j = await r.json();
    const rows = (j.messages ?? []).filter(m => m.kind === 'user');
    return rows.length ? rows[rows.length - 1].payload?.text : null;
  })()`);
  check("the prompt sent to the agent carries both skill tokens and the task",
    latest === "/research /review analyze the cache", JSON.stringify(latest));
  check("the transcript renders the sent skills as chips",
    await waitFor(`(() => { const b = [...document.querySelectorAll('.msg.user .bubble')].pop(); return b && b.querySelectorAll('.skill-chip').length === 2 && b.innerText.includes('analyze the cache'); })() ? 1 : 0`, 6000));
  const bubbleChips = await ev(`(() => { const b = [...document.querySelectorAll('.msg.user .bubble')].pop(); return b ? [...b.querySelectorAll('.skill-chip')].map(e => e.innerText.trim()) : []; })()`);
  check("the sent bubble shows /research and /review", bubbleChips.join(",") === "/research,/review", bubbleChips.join(","));
} catch (e) {
  fail++;
  console.log(`FAIL  harness error: ${e?.message ?? e}`);
} finally {
  if (chat) await ev(`fetch(${JSON.stringify(`/api/sessions/${chat}`)},{method:'DELETE'})`).catch(() => {});
  await closeTab();
}

console.log(`\n${fail === 0 ? "GREEN" : "RED"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

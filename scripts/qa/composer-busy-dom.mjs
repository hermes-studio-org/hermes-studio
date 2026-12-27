// DOM/browser regression for the single adaptive composer button.
//
//   cold / resuming / non-ready + text  → SEND is enabled; clicking wakes + files a queue row
//   busy + text                         → the SAME button becomes SEND; clicking queues, does NOT cancel
//   busy + empty (cleared)              → the button goes back to STOP
//   empty input                         → SEND is disabled
//
// Usage (needs a real browser with a remote-debugging port and the dev QA account):
//   PORT=8901 node scripts/qa/composer-busy-dom.mjs
// Env: CDP_URL (default http://127.0.0.1:9222), PORT (default 8901), HERMES_STUDIO_QA_USER/PASS.
const CDP = process.env.CDP_URL || "http://127.0.0.1:9222";
const PORT = Number(process.env.PORT || 8901);
const BASE = process.env.HERMES_STUDIO_BASE || `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (ok, what, detail = "") => {
  if (ok) { pass++; console.log(`  ok   ${what}${detail ? `  — ${detail}` : ""}`); }
  else { fail++; console.log(`  FAIL ${what}${detail ? `  — ${detail}` : ""}`); }
};

const tab = await (await fetch(`${CDP}/json/new?${encodeURIComponent(BASE)}`, { method: "PUT" })).json();
await sleep(2600);
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const waiting = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) {
    const w = waiting.get(m.id); waiting.delete(m.id);
    m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result);
  }
};
const send = (method, params = {}, timeout = 20000) => new Promise((res, rej) => {
  const mid = ++id; const t = setTimeout(() => { waiting.delete(mid); rej(new Error("TIMEOUT " + method)); }, timeout);
  waiting.set(mid, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr, timeout = 20000) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, timeout);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || "eval err");
  return r.result.value;
};
const until = async (expr, ms = 20000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await ev(expr)) return true; await sleep(250); }
  return false;
};
const apiJson = async (path, init) => ev(`(async () => await fetch(${JSON.stringify(path)}, ${JSON.stringify({
  ...init, credentials: "same-origin", headers: { "content-type": "application/json", ...(init?.headers || {}) },
})}).then((r) => r.json()))()`);
const purge = (sid) => ev(`(async () => { await fetch('/api/sessions/' + ${JSON.stringify(sid)}, {method:'DELETE', credentials:'same-origin'}); return true })()`);
const QA_USER = process.env.HERMES_STUDIO_QA_USER || "scratch";
const QA_PASS = process.env.HERMES_STUDIO_QA_PASS || "scratch-pass-1";
const authed = () => ev(`fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json()).then((x) => x.authenticated)`);
if (!(await authed())) {
  const code = await ev(`fetch('/api/auth/login', { method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: ${JSON.stringify(QA_USER)}, password: ${JSON.stringify(QA_PASS)} }) }).then((r) => r.status)`);
  await ev(`location.reload()`);
  await sleep(3000);
  console.log(`  (signed in as ${QA_USER}: HTTP ${code})`);
}
check(await until(`Boolean(document.querySelector('.sidebar') && document.querySelector('.session-item'))`, 25000), "the cockpit rendered");
const who = await apiJson("/api/auth/me");
check(who?.authenticated === true, "the browser is signed in to this instance");

const btn = async () => JSON.parse(await ev(`JSON.stringify((() => {
  const all = [...document.querySelectorAll('.send-btn')].filter((b) => b.closest('.composer'));
  const b = all[0];
  return b ? { count: all.length, disabled: b.disabled, action: b.getAttribute('data-action'),
    cls: b.className, aria: b.getAttribute('aria-label'), title: b.getAttribute('title') || '' } : null;
})())`) || "null");
const setText = async (text) => ev(`(() => {
  const ta = document.querySelector('.composer-box textarea');
  if (!ta) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(ta, ${JSON.stringify(text)});
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.focus();
  return ta.value === ${JSON.stringify(text)};
})()`);
const clickSend = () => ev(`(() => {
  const b = [...document.querySelectorAll('.send-btn')].find((x) => x.closest('.composer'));
  if (!b) return 'no button';
  b.click();
  return 'clicked';
})()`);
const boxValue = () => ev(`document.querySelector('.composer-box textarea')?.value || ''`);
const queueRows = async () => JSON.parse(await ev(`JSON.stringify(
  [...document.querySelectorAll('.queue-row')].map((r) => ({
    text: ((r.querySelector('.queue-text') || {}).textContent || '').trim(),
    hint: ((document.querySelector('.queue-hint') || {}).textContent || '').trim(),
  })))`) || "[]");
const placeholder = () => ev(`document.querySelector('.composer-box textarea')?.placeholder || ''`);

const RUN = Math.random().toString(36).slice(2, 7);
const cold = await (async () => {
  const created = await apiJson("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: `composer-btn-cold-${RUN}` }) });
  if (!created?.id) throw new Error("create cold failed: " + JSON.stringify(created));
  await purge(created.id);
  return created.id;
})();
const openCold = async (sid) => {
  await ev(`location.href = ${JSON.stringify(`${BASE}/?session=`)} + ${JSON.stringify(sid)}`);
  await sleep(3200);
  return until(`/no ACP process|无 ACP 进程|回车唤醒/.test(document.querySelector('.composer-box textarea')?.placeholder || '') || /唤醒会话/.test(document.querySelector('.composer .send-btn')?.getAttribute('title') || '')`, 25000);
};

console.log("== 1. cold + empty = disabled send; + text = enabled send; click wakes + queues ==");
check(await openCold(cold), "a cold slot is open (no ACP process)");
{
  const b0 = await btn();
  check(b0 && b0.count === 1, "there is exactly one composer action button (old dual-button gone)", JSON.stringify(b0));
  check(b0 && b0.action === "send" && b0.disabled === true && !/stop/.test(b0.cls),
    "cold + empty: send is disabled", JSON.stringify(b0));
  const TEXT = `冷会话按钮唤醒-${RUN}：请只回复两个字`;
  check(await setText(TEXT), "typed text into the cold composer");
  await sleep(250);
  const b1 = await btn();
  check(b1 && b1.action === "send" && b1.disabled === false && !/stop/.test(b1.cls),
    "cold/resuming + text: the send button is enabled (not grayed out)", JSON.stringify(b1));
  check((await clickSend()) === "clicked", "clicked the send button");
  const filed = await until(`document.querySelectorAll('.queue-row').length === 1`, 6000);
  const rows = await queueRows();
  check(filed, "clicking in a cold session wakes + files the message in the queue", JSON.stringify(rows));
  check(rows[0]?.text === TEXT, "…the queued row carries exactly the typed text", rows[0]?.text ?? "(none)");
  check((await boxValue()) === "", "…and the composer clears");
  check(await until(`/正在唤醒|waking the agent|waking the agent…/.test(document.querySelector('.composer-box textarea')?.placeholder || '')`, 8000),
    "…while the wake is visible", String(await placeholder()));
  check(await until(`document.querySelectorAll('.stream-inner .msg.user').length > 0`, 120000),
    "…then the queue drains and the prompt reaches the transcript by itself");
  await purge(cold);
}

console.log("== 2. busy: empty=STOP, text=SEND (queues, does not cancel), clear→STOP again ==");
const live = await (async () => {
  const created = await apiJson("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: `composer-btn-busy-${RUN}` }) });
  if (!created?.id) throw new Error("create busy failed: " + JSON.stringify(created));
  return created.id;
})();
{
  await ev(`location.href = ${JSON.stringify(`${BASE}/?session=`)} + ${JSON.stringify(live)}`);
  await sleep(3200);
  check(await until(`Boolean(document.querySelector('.composer-box textarea'))`, 20000), "a live session composer is open");
  check(await until(`!document.querySelector('.send-btn.stop')`, 120000), "the session starts idle");
  // Kick off a real long (held) turn through the composer itself.
  check(await setText(`[hold:20000] busy-button-${RUN}`), "typed a long-running prompt");
  await sleep(200);
  check((await clickSend()) === "clicked", "sent it to start a busy turn");
  check(await until(`Boolean(document.querySelector('.send-btn.stop'))`, 15000),
    "busy + empty: the single button is RED STOP", JSON.stringify(await btn()));
  const bStop = await btn();
  check(bStop && bStop.action === "stop" && bStop.disabled === false && /stop/.test(bStop.cls), "stop state is enabled");
  check((await boxValue()) === "", "composer is empty while the turn runs");

  const QUEUED = `忙时按钮排队-${RUN}`;
  check(await setText(QUEUED), "typed text while busy");
  await sleep(250);
  const bSend = await btn();
  check(bSend && bSend.action === "send" && bSend.disabled === false && !/stop/.test(bSend.cls),
    "busy + text: the SAME button became SEND (not STOP)", JSON.stringify(bSend));
  check(bSend && bSend.count === 1, "still exactly one button");
  // Clear it again before clicking: it must return to STOP.
  check(await setText(""), "cleared the text");
  await sleep(250);
  const bCleared = await btn();
  check(bCleared && bCleared.action === "stop" && /stop/.test(bCleared.cls),
    "clearing the text returns the button to STOP", JSON.stringify(bCleared));

  // Now type again and click SEND: must queue, not cancel the running turn.
  check(await setText(QUEUED), "typed the busy-time text again");
  await sleep(250);
  check((await clickSend()) === "clicked", "clicked SEND while the turn was running");
  const queuedOk = await until(`document.querySelectorAll('.queue-row').length === 1`, 5000);
  const rows = await queueRows();
  check(queuedOk && rows[0]?.text === QUEUED, "click SEND files a queue row with the text", JSON.stringify(rows));
  check((await boxValue()) === "", "and clears the composer");
  await sleep(600);
  const bAfter = await btn();
  check(bAfter && bAfter.action === "stop",
    "composer cleared → button is STOP again (the turn is still running)", JSON.stringify(bAfter));
  const stillBusy = await apiJson("/api/sessions");
  const rowNow = (stillBusy?.live || []).find((s) => s.id === live);
  check(rowNow?.status === "running",
    "the running turn was NOT cancelled by clicking SEND (status still running)", rowNow?.status ?? "(gone)");
  check((await queueRows()).length === 1,
    "the queued prompt is still waiting (it did not get forced through by a cancel)");
  await purge(live);
}

console.log(`\n${fail ? "FAIL" : "PASS"} composer-busy-dom: ${pass} passed, ${fail} failed`);
try { await fetch(`${CDP}/json/close/${tab.id}`); } catch {}
ws.close();
process.exit(fail ? 1 : 0);

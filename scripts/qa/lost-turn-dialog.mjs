import "../../packages/shared/src/env-alias.mjs"; // env-alias: mirror legacy AGENTUS_* -> HERMES_STUDIO_*
// QA (2026-11-09): #96 — a turn the last restart lost must be a BUTTON, not a 500.
//
// Hermes 0.23 fences a turn interrupted by a restart as `unknown` and refuses every idle-only
// control for that session until someone acknowledges it. The cockpit used to read the refusal
// ("Internal error" + details `unknown_execution`) as transient: three 5 s retries, then a bare
// 500 and nothing clickable in the page.
//
// What this pins, in a real browser against a real server + mock backend:
//   ① recovering a cold session whose turn was lost shows the 「上一轮在重启时丢了」 dialog — not a toast;
//   ② it offers exactly one action, 「丢弃上一轮并继续」, and no delete;
//   ③ pressing it acknowledges the lost turn through the backend's own CLI and the slot comes back
//      ready, with the mode the row asks for.
//   ④ SENDING to a live slot whose turn was lost does NOT dialog any more (#123): the server discards
//      the lost turn and re-sends once, leaving a non-blocking meta notice in the stream; the words
//      are delivered once with no red bubble and no orphaned queue row.
//   (Resume/restart keep the dialog — that is an explicit recovery action, not a send. The dialog is
//    also the fallback if auto-discard itself fails.)
//
// Usage: PORT=8957 CDP_URL=http://127.0.0.1:9222 node scripts/qa/lost-turn-dialog.mjs
// (needs a server on PORT whose mock backend carries MOCK_LOST_TURN_FILE, and an Edge/Chrome with
// remote debugging — CMD in the header of scripts/qa/bg-batch-card.mjs)
const CDP = process.env.CDP_URL || "http://127.0.0.1:9222";
const PORT = Number(process.env.PORT || 8957);
const BASE = process.env.HERMES_STUDIO_BASE || `http://127.0.0.1:${PORT}`;
const MARKER = process.env.MOCK_LOST_TURN_FILE || "/tmp/agentus-96-markers/lost.marker";
const fs = await import("node:fs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (ok, what, detail = "") => {
  if (ok) { pass++; console.log(`  ok   ${what}${detail ? `  — ${detail}` : ""}`); }
  else { fail++; console.log(`  FAIL ${what}${detail ? `  — ${detail}` : ""}`); }
};

// A single global lost-turn marker file means stale tabs from an earlier run are live landmines:
// each one still holds a WS subscription and its own queued prompt on an old session, so when this
// run arms the marker those old tabs fire prompts that re-open the OLD dialog and race ④. Close
// every tab pointed at this server before opening ours.
for (const t of await (await fetch(`${CDP}/json/list`)).json()) {
  if ((t.url || "").includes(BASE)) await fetch(`${CDP}/json/close/${t.id}`).catch(() => {});
}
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
const until = async (expr, ms = 25000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await ev(expr)) return true; await sleep(250); }
  return false;
};
// Stale queue rows from an earlier run in this browser profile must not race this one.
await ev(`Object.keys(localStorage).filter((k) => k.startsWith('hermes-studio.queue.')).forEach((k) => localStorage.removeItem(k)); true`);

const QA_USER = process.env.HERMES_STUDIO_QA_USER || "admin";
const QA_PASS = process.env.HERMES_STUDIO_QA_PASS || "123456";
const authed = () => ev(`fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json()).then((x) => x.authenticated)`);
if (!(await authed())) {
  const code = await ev(`fetch('/api/auth/login', { method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: ${JSON.stringify(QA_USER)}, password: ${JSON.stringify(QA_PASS)} }) }).then((r) => r.status)`);
  check(code === 200, "QA login", `status ${code}`);
}

// A session on the mock backend that carries MOCK_LOST_TURN_FILE, created while nothing is lost.
fs.mkdirSync(MARKER.replace(/\/[^/]+$/, ""), { recursive: true });
fs.rmSync(MARKER, { force: true });
const made = await ev(`fetch('/api/sessions', { method: 'POST', credentials: 'same-origin',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ backend: 'mock', cwd: '/tmp', title: '丢失的一轮（自动删除）' }) })
  .then(async (r) => r.status + ' ' + await r.text())`);
const sid = JSON.parse(String(made).slice(4))?.id;
check(Boolean(sid), "created a mock session", String(made).slice(0, 120));
if (!sid) process.exit(1);
await until(`fetch('/api/sessions', { credentials: 'same-origin' }).then((r) => r.json())
  .then((x) => (x.live || []).some((s) => s.id === ${JSON.stringify(sid)} && s.status === 'ready'))`, 25000);

// Cold, then fence a lost turn the way a restart does.
await ev(`fetch('/api/sessions/${sid}', { method: 'DELETE', credentials: 'same-origin' }).then((r) => r.status)`);
await sleep(1200);
fs.writeFileSync(MARKER, "unknown\n");
await ev(`location.reload(); true`);
await sleep(2400);

// The operator's path: open the cold slot from the rail, press 恢复.
const opened = await until(`(() => {
  const row = document.querySelector('.session-item[data-session=' + JSON.stringify(${JSON.stringify(sid)}) + ']');
  if (row) { row.click(); return true; }
  return false;
})()`, 15000);
check(opened, "the cold slot is in the rail — opening it resumes it");

// ① the refusal is a decision, not a toast: the dialog owns the screen and says what happened.
const dialog = await until(`document.body.innerText.includes('上一轮在重启时丢了')`, 15000);
check(dialog, "① a lost turn opens the 「上一轮在重启时丢了」 dialog");
const body = dialog ? await ev(`document.querySelector('.modal')?.innerText || ''`) : "";
check(/挡住/.test(body) && /不会重放/.test(body),
  "① …and names the consequence (the agent blocks the conversation until someone decides)",
  body.replace(/\s+/g, " ").slice(0, 120));

// ② one action, and it is not 「删除会话」.
const buttons = dialog ? await ev(`[...document.querySelectorAll('.modal button')].map((b) => b.textContent.trim())`) : [];
check(Array.isArray(buttons) && buttons.includes("丢弃上一轮并继续") && !buttons.some((b) => /删除/.test(b)),
  "② the only action offered is 「丢弃上一轮并继续」", JSON.stringify(buttons));

// ③ pressing it discards through the agent's own CLI and the slot comes back ready in dont_ask.
const early = await ev(`document.body.innerText.includes('丢弃上一轮并继续')`);
check(early, "③ the button is still there before pressing");
await ev(`(() => {
  const b = [...document.querySelectorAll('.modal button')].find((x) => /丢弃上一轮并继续/.test(x.textContent || ''));
  if (b) b.click();
  return true;
})()`);
const gone = await until(`!document.body.innerText.includes('上一轮在重启时丢了')`, 20000);
check(gone, "③ the dialog closes once the turn is discarded");
const modalGone = await until(`!document.querySelector('.modal')`, 10000);
check(modalGone, "③ …and the dialog element is gone before the next scenario");
const ready = await until(`fetch('/api/sessions', { credentials: 'same-origin' }).then((r) => r.json())
  .then((x) => {
    const s = [...(x.live || []), ...(x.cold || [])].find((y) => y.id === ${JSON.stringify(sid)});
    return Boolean(s && s.status === 'ready' && ["dont_ask", "default"].includes((s.modes || {}).currentModeId));
  })`, 30000);
const finalState = await ev(`fetch('/api/sessions', { credentials: 'same-origin' }).then((r) => r.json())
  .then((x) => { const s = [...(x.live || []), ...(x.cold || [])].find((y) => y.id === ${JSON.stringify(sid)}); return s ? s.status + '/' + (s.modes || {}).currentModeId : 'gone'; })`);
check(ready, "③ …and the session is ready in the mode the row asks for", String(finalState));

const noStaleModal = await until(`!document.querySelector('.modal')`, 10000);
check(noStaleModal, "④ the first dialog is fully closed before the prompt scenario");

// ---- #122: the SAME state reached through the editor's prompt, not the rail's 恢复 ----
// A live slot whose next prompt is refused with `unknown_execution` used to show a red
// `Internal error — {…}` and nothing clickable. It must now open the same dialog, keep the
// refused sentence in the queue, and send it once the operator discards.
const made2 = await ev(`fetch('/api/sessions', { method: 'POST', credentials: 'same-origin',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ backend: 'mock', cwd: '/tmp', title: 'prompt 路径（自动删除）' }) })
  .then(async (r) => r.status + ' ' + await r.text())`);
const sid2 = JSON.parse(String(made2).slice(4))?.id;
check(Boolean(sid2), "created a second mock session for the prompt path", String(made2).slice(0, 120));
if (!sid2) process.exit(1);
const live2 = await until(`fetch('/api/sessions', { credentials: 'same-origin' }).then((r) => r.json())
  .then((x) => (x.live || []).some((s) => s.id === ${JSON.stringify(sid2)} && s.status === 'ready'))`, 25000);
check(live2, "the prompt-path fixture is live before fencing it");
// Arm the marker ONLY once sid2 is the active session. The marker is a single global file; if it
// is written while ①'s sid is still active, a late drain/resume on sid reads it and re-opens the
// OLD dialog (with the resume path's raw `Internal error` message), which then wins over ④'s.
await send("Page.bringToFront");
await until(`(() => {
  const row = document.querySelector('.session-item[data-session=' + JSON.stringify(${JSON.stringify(sid2)}) + ']');
  if (row) { row.click(); return true; }
  return false;
})()`, 15000);
const activeSid2 = await until(`(() => {
  const active = document.querySelector('.session-item.active');
  return active?.getAttribute('data-session') === ${JSON.stringify(sid2)} && !!document.querySelector('.composer textarea');
})()`, 15000);
check(activeSid2, "the composer is up with sid2 truly ACTIVE (not just in URL) before the marker is armed");
// Let any in-flight send on the PREVIOUS active session finish before arming the global marker —
// a late prompt on the old sid would read it and re-open the old dialog, racing ④.
await sleep(1200);
const cleanBeforeFence = await until(`!document.querySelector('.modal')`, 10000);
check(cleanBeforeFence, "④ no stale dialog is open at the moment the marker is armed");
fs.writeFileSync(MARKER, "unknown\n");
const liveAfterMarker = await until(`fetch('/api/sessions', { credentials: 'same-origin' }).then((r) => r.json())
  .then((x) => (x.live || []).some((s) => s.id === ${JSON.stringify(sid2)} && s.status === 'ready' && s.pid))`, 15000);
check(liveAfterMarker, "④ the fixture is still a LIVE slot after fencing (so this is the prompt path)");
await ev(`(document.querySelector('.composer textarea').focus(), 1)`);
await send("Input.insertText", { text: "撞上丢失的一轮" });
const typed = await ev(`document.querySelector('.composer textarea')?.value || ''`);
check(typed.includes("撞上丢失的一轮"), "④ the sentence entered the composer", JSON.stringify(typed));
const enter = { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
await send("Input.dispatchKeyEvent", enter);
await send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
// #123: a send into a lost turn recovers silently — a non-blocking meta notice, NO dialog.
const notice = await until(`document.body.innerText.includes('已自动丢弃并继续')`, 20000);
check(notice, "④ send into a lost turn leaves a non-blocking auto-recover notice (no dialog)");
const anyModal = await ev(`document.querySelector('.modal')?.innerText || ''`);
check(!/上一轮在重启时丢了|丢弃上一轮并继续/.test(anyModal),
  "④ …and does NOT open the discard dialog", JSON.stringify(anyModal).slice(0, 160));
const redText = await ev(`[...document.querySelectorAll('.msg.meta .bubble')].map((x) => x.innerText)
  .filter((t) => /Internal error|turn failed:/.test(t))`);
check(redText.length === 0,
  "④ …with no raw `Internal error` / `turn failed` red bubble", JSON.stringify(redText).slice(0, 200));
// The server re-sent the words, so the client must NOT leave an orphaned unsure queue row.
const qkey = JSON.stringify(`hermes-studio.queue.${sid2}`);
const queued = await ev(`JSON.parse(localStorage.getItem(${qkey}) || '[]')
  .map((r) => String(r.text || ''))`);
check(!queued.some((t) => t.includes('撞上丢失的一轮')),
  "④ …and the auto-resent sentence is not left in the queue", JSON.stringify(queued).slice(0, 160));
const echo = await until(`document.body.innerText.includes('撞上丢失的一轮')`, 25000);
check(echo, "⑤ the new words are delivered once with no manual Discard (auto-resend)");
const ready2 = await until(`fetch('/api/sessions', { credentials: 'same-origin' }).then((r) => r.json())
  .then((x) => [...(x.live || []), ...(x.cold || [])].some((s) => s.id === ${JSON.stringify(sid2)} && s.status === 'ready'))`, 25000);
check(ready2, "⑤ …and the session stays ready");

// #123: a SECOND lost turn on the same live slot also recovers automatically — the retry budget is
// per-send, so a fresh message gets a fresh discard+resend. No dialog, no orphaned queue row, and
// the words land. (The dialog's 取消 button is still pinned by ①②③ above, on the resume path.)
fs.writeFileSync(MARKER, "unknown\n");
await send("Page.bringToFront");
await ev(`(document.querySelector('.composer textarea').focus(), 1)`);
await send("Input.insertText", { text: "连续第二条" });
await send("Input.dispatchKeyEvent", enter);
await send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
const secondNotice = await until(`document.body.innerText.includes('已自动丢弃并继续')`, 20000);
check(secondNotice, "⑥ a second lost turn also recovers automatically (fresh send, fresh budget)");
const secondEcho = await until(`document.body.textContent.includes('连续第二条')`, 25000);
check(secondEcho, "⑥ …and the second message is delivered with no manual Discard");
const secondNoModal = await ev(`document.querySelector('.modal')?.innerText || ''`);
check(!/上一轮在重启时丢了/.test(secondNoModal), "⑥ …and still no dialog", JSON.stringify(secondNoModal).slice(0, 160));
fs.rmSync(MARKER, { force: true });

// cleanup
await ev(`fetch('/api/sessions/${sid}', { method: 'DELETE', credentials: 'same-origin' }).then((r) => r.status)`);
await ev(`fetch('/api/sessions/${sid2}', { method: 'DELETE', credentials: 'same-origin' }).then((r) => r.status)`);
fs.rmSync(MARKER, { force: true });
await fetch(`${CDP}/json/close/${tab.id}`).catch(() => {});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

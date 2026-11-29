// #123: lost-turn AUTO recovery — no dialog, no permanent stall.
//
//   1. editor / REST prompt (`mode:"resend"`): the server discards the lost turn and re-sends the
//      operator's words ONCE; the page gets a `session-auto-recover{resend}` notice (no dialog), the
//      words land exactly once in the transcript, and the marker is gone.
//   2. cross-session dispatch (`mode:"settle"`): the server discards the lost turn and sends the
//      waiter a not-delivered receipt; the words are NOT silently re-sent into the target.
//   3. `session discard-lost-turn <id>`: the explicit/scriptable form returns 200 and clears the fence.
//
// Real server, real mock agent (its `sessions discard` removes the marker), real CLI processes.
// Run: node scripts/qa/auto-recover.mjs
import { execFileSync, spawn } from "node:child_process";
import { createServer as createTcp } from "node:net";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";

const ROOT = path.resolve(import.meta.dirname, "../..");
const BIN = path.join(ROOT, "bin/hermes-studio.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass += 1; console.log(`  ok   ${name}`); }
  else { fail += 1; console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const freePort = () => new Promise((res, rej) => {
  const s = createTcp();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});

const PORT = await freePort();
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-autorecover-"));
const MARKER = path.join(DATA, "lost.marker");
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true, cwd: ROOT,
  env: { ...process.env, NODE_ENV: "development", HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA,
    MOCK_LOST_TURN_FILE: MARKER, MOCK_SLOW_MS: "40" },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += String(d); });
proc.stderr.on("data", (d) => { log += String(d); });
const BASE = `http://127.0.0.1:${PORT}`;
for (let i = 0; i < 120 && !log.includes(`0.0.0.0:${PORT}`); i += 1) await sleep(150);
const token = () => readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const api = async (p, init = {}) => {
  const r = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const mkSession = async (title) => {
  const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title }) });
  const id = made.body?.id;
  if (!id) throw new Error(`could not create ${title}: ${JSON.stringify(made.body)}`);
  for (let i = 0; i < 80; i += 1) {
    const row = ((await api("/api/sessions")).body?.live ?? []).find((s) => s.id === id);
    if (row?.status === "ready" && row.pid) return row;
    await sleep(300);
  }
  throw new Error(`${title} never reached ready`);
};
const messages = async (id) => (await api(`/api/cockpit/messages?id=${id}&tail=80`)).body?.messages ?? [];
const textOf = (m) => String(m?.payload ?? m?.text ?? m?.content ?? "");
const identityOf = (pid) => {
  const env = execFileSync("ps", ["eww", "-p", String(pid)], { encoding: "utf8" });
  const found = {};
  for (const kv of env.split(/\s+/)) {
    const at = kv.indexOf("=");
    if (at > 0 && kv.startsWith("HERMES_STUDIO_COCKPIT_")) found[kv.slice(0, at)] = kv.slice(at + 1);
  }
  return found;
};
const cli = (env, args) => {
  try {
    const out = execFileSync(process.execPath, [BIN, ...args], {
      cwd: ROOT, env: { ...process.env, HERMES_STUDIO_ENDPOINT: BASE, HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_PORT: String(PORT), ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, doc: JSON.parse(out) };
  } catch (e) {
    const out = String(e.stdout ?? "");
    return { code: e.status ?? -1, doc: out ? JSON.parse(out) : null };
  }
};
/** Watch cockpit events over a script-authenticated WS socket. */
const watch = async (id) => {
  const frames = [];
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(token())}`);
  await new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });
  ws.on("message", (d) => { try { frames.push(JSON.parse(String(d))); } catch {} });
  return { frames, close: () => ws.close() };
};
const arm = () => writeFileSync(MARKER, "unknown\n");
const until = async (fn, ms = 12000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(120); }
  return false;
};

try {
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });

  // ---- 1. editor / REST prompt: resend -------------------------------------------------------
  const editor = await mkSession("编辑器");
  const w1 = await watch(editor.id);
  arm();
  const unique = "AUTO-RESEND-一次就够-" + Date.now();
  const prompted = await api(`/api/sessions/${editor.id}/prompt`, {
    method: "POST", body: JSON.stringify({ text: unique }),
  });
  check("editor: prompt accepted (fire-and-forget)", prompted.status === 202, JSON.stringify(prompted.body));
  const recover1 = await until(() => w1.frames.some((f) => f.t === "session-auto-recover" && f.sessionId === editor.id && f.mode === "resend"));
  check("editor: session-auto-recover{resend} emitted (no dialog)", recover1, JSON.stringify(w1.frames.filter((f) => f.t === "session-auto-recover" || f.t === "session-blocked")).slice(0, 3));
  const noDialog = await until(() => !w1.frames.some((f) => f.t === "session-blocked" && f.sessionId === editor.id));
  check("editor: no session-blocked dialog frame", noDialog);
  const markerGone = await until(() => !existsSync(MARKER));
  check("editor: the lost-turn fence was discarded automatically", markerGone);
  const echoed = await until(async () => (await messages(editor.id)).some((m) => m.kind === "agent" && textOf(m).includes(unique)));
  check("editor: the operator's words were delivered", echoed);
  const deliveredRows = (await messages(editor.id)).filter((m) => textOf(m).includes(unique));
  const userRows = deliveredRows.filter((m) => m.kind === "user");
  const agentRows = deliveredRows.filter((m) => m.kind === "agent");
  check("editor: logged once as user, echoed once as agent (no duplicate resend)",
    userRows.length === 1 && agentRows.length === 1,
    `user=${userRows.length}, agent=${agentRows.length}`);
  check("editor: exactly one resend notice (retry capped at 1)",
    w1.frames.filter((f) => f.t === "session-auto-recover" && f.sessionId === editor.id).length === 1);
  w1.close();

  // ---- 2. cross-session dispatch: settle -----------------------------------------------------
  const A = await mkSession("派活方");
  const B = await mkSession("干活方");
  const asA = identityOf(A.pid);
  const w2 = await watch(B.id);
  arm();
  const job = "DISPATCH-未送达-" + Date.now();
  const sent = cli(asA, ["session", "send", B.id, job, "--reply-on-done"]);
  // `send` is fire-and-forget: it answers as soon as the target's turn starts (turn-start fires
  // before the ACP submit). The settle is reported by the receipt, not by this immediate answer.
  check("dispatch: send answered promptly", sent.code === 0, JSON.stringify(sent.doc));
  const recover2 = await until(() => w2.frames.some((f) => f.t === "session-auto-recover" && f.sessionId === B.id && f.mode === "settle"));
  check("dispatch: session-auto-recover{settle} emitted", recover2);
  check("dispatch: fence cleared", await until(() => !existsSync(MARKER)));
  // The user row is logged before the ACP submit (existing #122 behaviour); what must NOT happen is
  // a silent re-send — i.e. no agent echo of the words in the target.
  await sleep(400);
  check("dispatch: never silently re-sent into the target (no agent echo)",
    !(await messages(B.id)).some((m) => m.kind === "agent" && textOf(m).includes(job)));
  const reply = await until(async () => (await messages(A.id)).some((m) => /未送达|没送进去|lost|失败|中断/.test(textOf(m))));
  check("dispatch: waiter got a not-delivered receipt", reply, JSON.stringify((await messages(A.id)).slice(-3).map((m) => textOf(m))));
  w2.close();

  // ---- 3. explicit CLI discard-lost-turn -----------------------------------------------------
  const C = await mkSession("排障");
  arm();
  // Simulate a human at a terminal: clear the agent-turn markers so the CLI's #106 fail-closed
  // switch lets it use the operator credential from <data>/auth.token.
  const terminalEnv = { HERMES_SESSION_CHAT_ID: "", HERMES_SESSION_ID: "", HERMES_STUDIO_SESSION_ROLE: "", HERMES_STUDIO_COCKPIT_TOKEN: "", HERMES_STUDIO_COCKPIT_SESSION: "" };
  const disc = cli(terminalEnv, ["session", "discard-lost-turn", C.id]);
  check("cli: discard-lost-turn answered 200", disc.code === 0 && disc.doc?.success === true, JSON.stringify(disc.doc));
  check("cli: fence cleared", !existsSync(MARKER));

  // ---- 4. review MAJOR M2: a same-row redelivery after auto-recover must NOT double-send --------
  // The first delivery logs the user row and lands via the resend; the #104 idempotency key must stay
  // registered so a duplicated frame (dead-socket replay / double drain) is dropped, not sent twice.
  const dup = await mkSession("去重");
  const w3 = await watch(dup.id);
  arm();
  const rowId = "qa-row-" + Date.now();
  const dupText = "DEDUP-只发一次-" + Date.now();
  await api(`/api/sessions/${dup.id}/prompt`, { method: "POST", body: JSON.stringify({ text: dupText, rowId }) });
  const dupRecovered = await until(async () => (await messages(dup.id)).some((m) => m.kind === "agent" && textOf(m).includes(dupText)));
  check("dedup: first delivery auto-recovered and delivered", dupRecovered);
  // Wait for the turn to fully settle so the slot is idle — a busy slot would gate the replay and
  // mask the idempotency behaviour we are pinning here.
  await until(async () => ((await api("/api/sessions")).body?.live ?? []).some((r) => r.id === dup.id && r.status === "ready"), 10000);
  // Replay the SAME rowId within the window. It must be refused as a duplicate, not sent again.
  await api(`/api/sessions/${dup.id}/prompt`, { method: "POST", body: JSON.stringify({ text: dupText, rowId }) });
  await sleep(1500);
  const dupUserRows = (await messages(dup.id)).filter((m) => m.kind === "user" && textOf(m).includes(dupText)).length;
  check("dedup: replayed rowId did NOT create a second user row", dupUserRows === 1, `user rows=${dupUserRows}`);
  const dupNotices = w3.frames.filter((f) => f.t === "session-auto-recover" && f.sessionId === dup.id).length;
  check("dedup: replayed rowId did NOT trigger a second recovery", dupNotices === 1, `recover notices=${dupNotices}`);
  w3.close();

  console.log(`\nAUTO RECOVER: ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
} catch (e) {
  console.error("HARNESS ERROR", e);
  process.exitCode = 2;
} finally {
  try { process.kill(-proc.pid, "SIGTERM"); } catch {}
  try { rmSync(DATA, { recursive: true, force: true }); } catch {}
}

// QA #166: a completion wake that lands while an existing session is still in `session/load`
// must not close the replay window and persist the historical transcript as a new answer.
//
// Red on v0.62.7: the resumed slot is inserted into the live map before loadSession returns; the
// completion delivery sees it (busy=false), calls prompt(), prompt() sets replaying=false, and the
// delayed replay frames that arrive afterwards are appended to the new turn's assistant row
// (historical answers concatenated into one brand-new message).
//
// Fixture: mock `MOCK_REPLAY=1` + `MOCK_REPLAY_BLOCKS=6` + `MOCK_REPLAY_DELAY_MS=5000`.
//   A has a transcript and is closed (cold). B is holding a turn with `--reply-on-done` from A.
//   Resume A, and B's completion lands during A's load delay.
// Assertions:
//   1. resume completes and A is ready;
//   2. the completion receipt lands in A (delivery itself is NOT dropped);
//   3. NO message added after the resume contains "replayed answer" / "replayed ask" (history
//      was not persisted as new output);
//   4. A still gets the real answer to the completion wake ("Mock echo" after the resume);
//   5. the in-process path is unchanged: a normal prompt after resume still records its real turn.
// Run: node scripts/qa/cold-restore-replay-race.mjs
import { execFileSync, spawn } from "node:child_process";
import { createServer as createTcp } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-cold-restore-"));
const TIMING = {
  HERMES_STUDIO_REPLY_QUIET_MS: "500",
  HERMES_STUDIO_COMPLETION_GRACE_MS: "600",
  HERMES_STUDIO_REPLY_NEUTRAL_MS: "60000",
  HERMES_STUDIO_REPLY_HARD_MS: "120000",
};
const cleanEnv = (base = process.env) => {
  const env = { ...base };
  for (const k of [
    "STUDIO_COCKPIT_ENDPOINT", "STUDIO_COCKPIT_TOKEN", "STUDIO_COCKPIT_SESSION", "STUDIO_COCKPIT_BIN",
    "HERMES_STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION",
    "HERMES_STUDIO_COCKPIT_BIN",
  ]) delete env[k];
  return env;
};
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true, cwd: ROOT,
  env: {
    ...cleanEnv(), NODE_ENV: "development", HERMES_STUDIO_PORT: String(PORT),
    HERMES_STUDIO_DATA: DATA, MOCK_SLOW_MS: "1", ...TIMING,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += String(d); });
proc.stderr.on("data", (d) => { log += String(d); });
for (let i = 0; i < 160 && !log.includes(`0.0.0.0:${PORT}`); i += 1) await sleep(150);
if (!log.includes(`0.0.0.0:${PORT}`)) {
  console.error("server did not start:\n" + log.slice(-1500));
  process.exit(1);
}
const token = () => readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const api = async (p, init = {}) => {
  const r = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: r.status, body };
};
const cli = (env, args) => {
  try {
    const out = execFileSync(process.execPath, [BIN, ...args], {
      cwd: ROOT, env: { ...cleanEnv(), ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, doc: JSON.parse(out), stderr: "" };
  } catch (e) {
    const out = String(e.stdout ?? "");
    let doc = null;
    try { doc = out ? JSON.parse(out) : null; } catch { doc = out; }
    return { code: e.status ?? -1, doc, stderr: String(e.stderr ?? "") };
  }
};
const identityOf = (pid) => {
  const env = execFileSync("ps", ["eww", "-p", String(pid)], { encoding: "utf8" });
  const found = {};
  for (const kv of env.split(/\s+/)) {
    const at = kv.indexOf("=");
    if (at > 0 && kv.startsWith("HERMES_STUDIO_COCKPIT_")) found[kv.slice(0, at)] = kv.slice(at + 1);
  }
  return found;
};
const liveRow = async (id) => ((await api("/api/sessions")).body?.live ?? []).find((s) => s.id === id) ?? null;
const waitLive = async (id, pred, ms = 10000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const row = await liveRow(id);
    if (row && (!pred || pred(row))) return row;
    await sleep(120);
  }
  return null;
};
const messages = async (id) => (await api(`/api/sessions/${id}/messages?tail=250`)).body?.messages ?? [];
const textOf = (m) => {
  const p = m?.payload ?? {};
  if (typeof p.text === "string") return p.text;
  if (typeof p.content === "string") return p.content;
  return JSON.stringify(p);
};
const mkSession = async (backend, title) => {
  const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend, cwd: "/tmp", title }) });
  const id = made.body?.id;
  if (!id) throw new Error(`create session failed: ${made.status} ${JSON.stringify(made.body)}`);
  const row = await waitLive(id, (s) => s.status === "ready" && Boolean(s.pid), 12000);
  if (!row) throw new Error(`${title} never reached ready`);
  return row;
};

const BACKEND_ID = "qa-cold-restore-replay";
const BACKEND_ROW = {
  id: BACKEND_ID, label: "QA cold restore replay", kind: "mock",
  cmd: process.execPath, args: path.join(ROOT, "packages/server/mock/agent.mjs"),
  env: {
    MOCK_REPLAY: "1", MOCK_REPLAY_BLOCKS: "6", MOCK_REPLAY_DELAY_MS: "7000", MOCK_SLOW_MS: "1",
  },
  home: "", profile: "",
  notes: "QA #166: delayed session/load replay during a cold resume",
};

let A = null, B = null;
try {
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });
  let created = await api("/api/backends", { method: "POST", body: JSON.stringify(BACKEND_ROW) });
  if (created.status === 409) {
    await api(`/api/backends/${BACKEND_ID}`, { method: "PATCH", body: JSON.stringify(BACKEND_ROW) });
  }

  // ---- fixture: A has a transcript + a live identity to dispatch from -------------------------
  const aRow = await mkSession(BACKEND_ID, "QA 冷恢复 A");
  A = aRow.id;
  const asA = identityOf(aRow.pid);
  await api(`/api/sessions/${A}/prompt`, { method: "POST", body: JSON.stringify({ text: "seed history turn" }) });
  for (let i = 0; i < 120; i += 1) {
    const ms = await messages(A);
    if (ms.some((m) => m.kind === "agent") && (await liveRow(A))?.status === "ready") break;
    await sleep(100);
  }
  const beforeClose = await messages(A);
  const baseSeq = Math.max(0, ...beforeClose.map((m) => Number(m.seq) || 0));
  check("fixture: A has a stored transcript before it goes cold",
    beforeClose.some((m) => m.kind === "user") && beforeClose.some((m) => m.kind === "agent"),
    `rows=${beforeClose.length}`);
  check("fixture: A's agent identity is captured for the cross-session dispatch",
    Boolean(asA.HERMES_STUDIO_COCKPIT_TOKEN && asA.HERMES_STUDIO_COCKPIT_SESSION),
    JSON.stringify(Object.keys(asA)));

  // ---- B: holds a turn; A registers reply-on-done on B, then A is closed ----------------------
  const bRow = await mkSession("mock", "QA 冷恢复 B");
  B = bRow.id;
  const brief = "冷恢复时到达的完成回推";
  const sent = cli(asA, ["session", "send", B, `[hold:3000] ${brief}`, "--reply-on-done"]);
  check("dispatch with --reply-on-done accepted (origin A, target B)",
    sent.code === 0 && sent.doc?.data?.reply_on_done === true,
    sent.stderr || JSON.stringify(sent.doc?.data));
  await api(`/api/sessions/${A}`, { method: "DELETE" });
  const cold = await (async () => {
    for (let i = 0; i < 80; i += 1) {
      const d = (await api("/api/sessions")).body ?? {};
      if ((d.cold ?? []).some((s) => s.id === A) && !(d.live ?? []).some((s) => s.id === A)) return true;
      await sleep(100);
    }
    return false;
  })();
  check("fixture: A is cold (no process, transcript stays in the store)", cold);

  // ---- the race: resume A while B's completion lands during A's delayed session/load ---------
  const resumeStarted = Date.now();
  const resumePromise = fetch(`${BASE}/api/sessions/${A}/resume`, {
    method: "POST", headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" },
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const starting = await waitLive(A, (s) => s.status === "starting", 5000);
  check("resume puts A live in status=starting before loadSession returns", Boolean(starting));
  // B's completion is due while the delayed load is still in flight. While loadSession has not
  // returned, neither a completion wake nor a direct operator prompt may be written/prompted: the
  // old code accepted both mid-load, which cleared replaying and persisted the history frames.
  await api(`/api/sessions/${A}/prompt`, { method: "POST", body: JSON.stringify({ text: "mid-load operator prompt" }) });
  let earlyWrite = null;
  while (Date.now() - resumeStarted < 6000) {
    const ms = (await messages(A)).filter((m) => (Number(m.seq) || 0) > baseSeq);
    const hit = ms.find((m) => m.kind === "user"
      && (/【完成回推】|冷恢复时到达的完成回推/.test(textOf(m)) || textOf(m).includes("mid-load operator prompt")));
    if (hit) { earlyWrite = hit; break; }
    await sleep(150);
  }
  check("nothing is prompted/written while session/load is in flight (completion + direct prompt held or refused)",
    !earlyWrite, earlyWrite ? `seq=${earlyWrite.seq} at ${Date.now() - resumeStarted}ms: ${textOf(earlyWrite).slice(0, 80)}` : "");
  const resume = await resumePromise;
  const resumeMs = Date.now() - resumeStarted;
  check("cold resume succeeds after loadSession + replay",
    resume.status === 200 && resume.body?.status === "ready",
    `HTTP ${resume.status} status=${resume.body?.status ?? "?"} after ${resumeMs}ms`);

  // Wait for the held completion wake's own turn to settle before sending the follow-up prompt.
  let deliveredBeforeFollowUp = null;
  for (let i = 0; i < 160; i += 1) {
    const row = await liveRow(A);
    const ms = ((await messages(A)).filter((m) => (Number(m.seq) || 0) > baseSeq))
      .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    const idx = ms.findIndex((m) => m.kind === "user" && /【完成回推】|冷恢复时到达的完成回推/.test(textOf(m)));
    const answered = idx >= 0 && ms.slice(idx + 1).some((m) => m.kind === "agent");
    if (idx >= 0 && answered && row?.status === "ready") { deliveredBeforeFollowUp = ms[idx]; break; }
    await sleep(100);
  }
  check("held completion is delivered after resume returns (before any follow-up prompt)",
    Boolean(deliveredBeforeFollowUp), "no completion receipt arrived after resume ready");
  await api(`/api/sessions/${A}/prompt`, { method: "POST", body: JSON.stringify({ text: "after-resume normal turn" }) });
  for (let i = 0; i < 120; i += 1) {
    const row = await liveRow(A);
    const ms = await messages(A);
    if (row?.status === "ready" && ms.some((m) => textOf(m).includes("after-resume normal turn") && m.kind === "agent")) break;
    await sleep(100);
  }
  await sleep(400);

  const after = (await messages(A)).filter((m) => (Number(m.seq) || 0) > baseSeq);
  const allText = after.map((m) => `${m.kind}:${textOf(m)}`).join("\n");
  const replayed = after.filter((m) => /replayed (answer|ask|thought)/.test(textOf(m)));
  check("RED-证: historical replay frames are NOT persisted as new rows/content (no replayed answer/ask)",
    replayed.length === 0,
    replayed.map((m) => `${m.kind}:${textOf(m).slice(0, 120)}`).join(" | "));
  check("operator prompt sent while still loading was refused, not silently recorded",
    !after.some((m) => m.kind === "user" && textOf(m).includes("mid-load operator prompt")),
    allText.slice(0, 260));
  const completion = after.find((m) => m.kind === "user" && /【完成回推】|冷恢复时到达的完成回推/.test(textOf(m)));
  check("the completion receipt still lands in A (delivery is delayed, not dropped)",
    Boolean(completion), allText.slice(0, 360));
  check("…and A's real answer to the completion wake is recorded (Mock echo)",
    after.some((m) => m.kind === "agent" && /Mock echo/.test(textOf(m))),
    after.filter((m) => m.kind === "agent").map((m) => textOf(m).slice(0, 90)).join(" | "));
  check("a normal prompt AFTER the resume still records its real turn",
    after.some((m) => m.kind === "user" && textOf(m).includes("after-resume normal turn"))
      && after.some((m) => m.kind === "agent" && textOf(m).includes("after-resume normal turn")),
    allText.slice(-300));

  // The delayed replay really did happen after prompt() in the old code; log the fact for the evidence.
  const replayLog = log.split("\n").filter((l) => /replaying|delaying session\/load|turn reply|completion/.test(l)).slice(-12);
  console.log(replayLog.length ? `\nserver log notes:\n${replayLog.join("\n")}` : "");
} catch (err) {
  fail += 1;
  console.error(`FATAL: ${String(err?.stack ?? err)}`);
  console.error(`--- server log tail ---\n${log.slice(-2400)}`);
} finally {
  try { process.kill(-proc.pid, "SIGTERM"); } catch { /* gone */ }
  await sleep(300);
  try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ }
}
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} ok, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

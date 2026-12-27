// Duplicate completion-push merge for one origin→target→turn.
//
//   1. three --reply-on-done for the SAME turn (the 2nd/3rd via --steer) → ONE registration, ONE delivery,
//      with both/three briefs carried on that single receipt (no "one single + one ×2").
//   2. two DIFFERENT turns, one registration each → both delivered separately (not merged).
//   3. same-turn duplicates while the dispatcher is BUSY → one queued notice after it goes idle.
//
// Run: node scripts/qa/reply-merge-same-turn.mjs
import { execFileSync, spawn } from "node:child_process";
import { pickDbFile, readPayloadRows, readRows } from "./lib/qa-db.mjs";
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
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-reply-merge-"));
const TIMING = {
  HERMES_STUDIO_REPLY_QUIET_MS: "300",
  HERMES_STUDIO_COMPLETION_GRACE_MS: "500",
  HERMES_STUDIO_REPLY_NEUTRAL_MS: "30000",
  HERMES_STUDIO_REPLY_HARD_MS: "60000",
};
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true, cwd: ROOT,
  env: { ...process.env, NODE_ENV: "development", HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA, ...TIMING },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += String(d); });
proc.stderr.on("data", (d) => { log += String(d); });
const BASE = `http://127.0.0.1:${PORT}`;
for (let i = 0; i < 120 && !log.includes(`0.0.0.0:${PORT}`); i += 1) await sleep(150);
if (!log.includes(`0.0.0.0:${PORT}`)) throw new Error(`server never came up:\n${log.slice(-1200)}`);
const DB = pickDbFile(DATA);
const token = () => readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const api = async (p, init = {}) => {
  const r = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const cleanEnv = () => {
  const e = { ...process.env };
  for (const k of Object.keys(e)) {
    if (k.startsWith("STUDIO_COCKPIT_") || k.startsWith("HERMES_STUDIO_COCKPIT_")
      || k === "HERMES_STUDIO_ENDPOINT" || k === "HERMES_STUDIO_DATA" || k === "HERMES_STUDIO_PORT") delete e[k];
  }
  return e;
};
const cli = (env, args) => {
  try {
    const out = execFileSync(process.execPath, [BIN, ...args], {
      cwd: ROOT, env: { ...cleanEnv(), ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, doc: JSON.parse(out), stderr: "" };
  } catch (e) {
    const out = String(e.stdout ?? "");
    return { code: e.status ?? -1, doc: out ? JSON.parse(out) : null, stderr: String(e.stderr ?? "") };
  }
};
const identityOf = (pid) => {
  const env = execFileSync("ps", ["eww", "-p", String(pid)], { encoding: "utf8" });
  const found = {};
  for (const kv of env.split(/\s+/)) {
    const at = kv.indexOf("=");
    if (at > 0 && /^(STUDIO_COCKPIT_|HERMES_STUDIO_COCKPIT_)/.test(kv)) found[kv.slice(0, at)] = kv.slice(at + 1);
  }
  return found;
};
const mkSession = async (title) => {
  const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title }) });
  const id = made.body?.id;
  if (!id) throw new Error(`could not create ${title}: ${JSON.stringify(made.body)}`);
  for (let i = 0; i < 100; i += 1) {
    const row = ((await api("/api/sessions")).body?.live ?? []).find((s) => s.id === id);
    if (row?.status === "ready" && row.pid) return row;
    await sleep(250);
  }
  throw new Error(`${title} never reached ready`);
};
const waitIdle = async (id, ms = 20000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const row = ((await api("/api/sessions")).body?.live ?? []).find((s) => s.id === id);
    if (row?.status === "ready") return true;
    await sleep(150);
  }
  return false;
};
const sqlq = (s) => String(s).replace(/'/g, "''");
const noticePayloads = (sessionId, needle) => readPayloadRows(DB,
  `select seq, payload from messages where session_id='${sqlq(sessionId)}' and kind='user'
     and payload like '%${sqlq(needle)}%' order by seq asc`).rows
  .map((r) => r.payload ?? {})
  .filter((p) => typeof p.text === "string" && p.text.startsWith("【完成回推】"));
const notices = (sessionId, needle) => noticePayloads(sessionId, needle).map((p) => p.text);
const waitFor = async (fn, ms, step = 150) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(step);
  }
  return null;
};
const listReplies = (env) => cli(env, ["session", "replies", "list"]).doc?.data?.replies ?? [];
const rowsFor = (target, origin) => readRows(DB,
  `select id, brief, phase, turn_seq, body from turn_replies where target='${sqlq(target)}' and origin='${sqlq(origin)}' order by at asc`);

try {
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });
  const A = await mkSession("合并总管A");
  const asA = identityOf(A.pid);
  check("fixture: dispatcher ready with cockpit identity", Boolean(asA.HERMES_STUDIO_COCKPIT_SESSION), JSON.stringify(Object.keys(asA)));

  // ---- 1. same turn ×3 (hold + steer ×2) → one registration, one delivery ------------------------
  const RUN = Math.random().toString(36).slice(2, 7);
  const B = await mkSession("合并子代理B");
  const b1 = `三次合并甲-${RUN}`;
  const b2 = `三次合并乙-${RUN}`;
  const b3 = `三次合并丙-${RUN}`;
  const s1 = cli(asA, ["session", "send", B.id, `[hold:2400] ${b1}`, "--reply-on-done"]);
  check("same-turn #1 accepted", s1.code === 0 && s1.doc?.data?.reply_on_done === true, s1.stderr || JSON.stringify(s1.doc?.data));
  await sleep(300);
  const s2 = cli(asA, ["session", "send", B.id, b2, "--steer", "--reply-on-done"]);
  check("same-turn #2 (steer, same running turn) accepted", s2.code === 0 && s2.doc?.data?.steered === true,
    s2.stderr || JSON.stringify(s2.doc?.data));
  await sleep(250);
  const s3 = cli(asA, ["session", "send", B.id, b3, "--steer", "--reply-on-done"]);
  check("same-turn #3 (steer, same running turn) accepted", s3.code === 0 && s3.doc?.data?.steered === true,
    s3.stderr || JSON.stringify(s3.doc?.data));
  const pending = listReplies(asA).filter((r) => r.target === B.id && String(r.brief).includes(RUN));
  check("three dispatches share ONE waiting registration (no extra row per steer)",
    pending.length === 1 && [b1, b2, b3].every((t) => String(pending[0].brief).includes(t.slice(0, 4))),
    JSON.stringify(pending.map((r) => ({ id: r.id, brief: r.brief, state: r.state }))));
  const firstNotice = await waitFor(() => notices(A.id, RUN).find((t) => t.startsWith("【完成回推】")), 20000);
  check("the merged registration delivered a receipt", Boolean(firstNotice), String(firstNotice).slice(0, 200));
  await sleep(1800);
  const allNotices = notices(A.id, RUN);
  check("…exactly ONE completion push for the turn (no duplicate single / ×N push)",
    allNotices.length === 1, `count=${allNotices.length} ${JSON.stringify(allNotices.map((t) => t.slice(0, 120)))}`);
  {
    const p = noticePayloads(A.id, RUN).find((x) => String(x.text).startsWith("【完成回推】"));
    const body = p?.completion?.body ?? "";
    check("…carrying every brief and the final answer exactly once",
      [b1, b2, b3].every((t) => String(firstNotice).includes(t.slice(0, 4)))
        && Boolean(body) && String(firstNotice).split(body).length === 2
        && !/×\s*[23]/.test(String(firstNotice)), String(firstNotice).slice(0, 260));
  }
  check("DB has ONE turn_replies row for that origin→target→turn",
    rowsFor(B.id, A.id).filter((r) => String(r.brief).includes(RUN)).length === 1,
    JSON.stringify(rowsFor(B.id, A.id).map((r) => ({ id: r.id, brief: r.brief, phase: r.phase, turn: r.turn_seq }))));
  await waitIdle(A.id, 10000);

  // ---- 2. two DIFFERENT turns, one each → two independent registrations and deliveries ----------
  const t1 = `不同回合一-${RUN}`;
  const t2 = `不同回合二-${RUN}`;
  const d1 = cli(asA, ["session", "send", B.id, `[hold:700] ${t1}`, "--reply-on-done"]);
  check("different-turn #1 accepted", d1.code === 0, d1.stderr || JSON.stringify(d1.doc?.data));
  check("…first separate turn delivered", Boolean(await waitFor(() => notices(A.id, t1).find((t) => t.startsWith("【完成回推】")), 15000)));
  await waitIdle(A.id, 10000);
  const d2 = cli(asA, ["session", "send", B.id, `[hold:700] ${t2}`, "--reply-on-done"]);
  check("different-turn #2 accepted", d2.code === 0, d2.stderr || JSON.stringify(d2.doc?.data));
  check("…second separate turn delivered", Boolean(await waitFor(() => notices(A.id, t2).find((t) => t.startsWith("【完成回推】")), 15000)));
  await sleep(1000);
  const n1 = notices(A.id, t1);
  const n2 = notices(A.id, t2);
  check("different turns are NOT merged together (one receipt each, both present)",
    n1.length === 1 && n2.length === 1 && !n1[0].includes(t2) && !n2[0].includes(t1),
    JSON.stringify({ n1: n1.length, n2: n2.length }));
  const diffRows = rowsFor(B.id, A.id).filter((r) => String(r.brief).includes(t1) || String(r.brief).includes(t2));
  check("…and they have two distinct turn_replies rows with different turn_seq",
    diffRows.length === 2 && new Set(diffRows.map((r) => r.turn_seq)).size === 2,
    JSON.stringify(diffRows.map((r) => ({ id: r.id, turn: r.turn_seq, brief: r.brief }))));
  await waitIdle(A.id, 10000);

  // ---- 3. same-turn duplicates while dispatcher BUSY → one queued notice after idle -------------
  const H = await mkSession("占住A的H");
  const asH = identityOf(H.pid);
  const C = await mkSession("忙时合并C");
  const holdA = cli(asH, ["session", "send", A.id, "[hold:6500] 占住A"]);
  check("fixture: dispatcher A is made busy", holdA.code === 0, holdA.stderr || JSON.stringify(holdA.doc?.data));
  await sleep(500);
  const q1 = `忙时合并甲-${RUN}`;
  const q2 = `忙时合并乙-${RUN}`;
  const q3 = `忙时合并丙-${RUN}`;
  const qa = cli(asA, ["session", "send", C.id, `[hold:1600] ${q1}`, "--reply-on-done"]);
  check("busy-dispatch #1 accepted", qa.code === 0, qa.stderr || JSON.stringify(qa.doc?.data));
  await sleep(200);
  const qb = cli(asA, ["session", "send", C.id, q2, "--steer", "--reply-on-done"]);
  const qc = cli(asA, ["session", "send", C.id, q3, "--steer", "--reply-on-done"]);
  check("busy-dispatch #2/#3 steered into the same turn", qb.code === 0 && qc.code === 0,
    `${qb.stderr} ${qc.stderr}`);
  // Let C's turn end + quiet pass while A is still inside its own held turn; the receipt waits.
  await sleep(3200);
  const aRow = ((await api("/api/sessions")).body?.live ?? []).find((s) => s.id === A.id);
  check("the dispatcher was still busy when the receipt settled (it must have been queued)",
    aRow?.status === "running", aRow?.status ?? "(gone)");
  check("nothing delivered to the busy dispatcher yet", notices(A.id, RUN).filter((t) => /忙时合并/.test(t)).length === 0);
  const busyNotice = await waitFor(() => notices(A.id, q1).find((t) => t.startsWith("【完成回推】")), 20000);
  check("after going idle the queued receipt arrives", Boolean(busyNotice), String(busyNotice).slice(0, 200));
  await sleep(1200);
  const busyAll = notices(A.id, RUN).filter((t) => /忙时合并/.test(t));
  {
    const p = noticePayloads(A.id, RUN).find((x) => String(x.text).startsWith("【完成回推】") && /忙时合并/.test(String(x.text)));
    const body = p?.completion?.body ?? "";
    check("…as ONE notice carrying all three briefs and one body (never a single + ×2 pair)",
      busyAll.length === 1
        && [q1, q2, q3].every((t) => String(busyNotice).includes(t.slice(0, 4)))
        && Boolean(body) && String(busyNotice).split(body).length === 2
        && !/×\s*[23]/.test(String(busyNotice)), JSON.stringify(busyAll.map((t) => t.slice(0, 200))));
  }
  check("…and ONE registration row for that busy-target turn",
    listReplies(asA).filter((r) => r.target === C.id && String(r.brief).includes(RUN)).length === 1,
    JSON.stringify(listReplies(asA).filter((r) => r.target === C.id).map((r) => ({ id: r.id, brief: r.brief, state: r.state }))));
} finally {
  try { process.kill(-proc.pid, "SIGTERM"); } catch { /* gone */ }
}
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

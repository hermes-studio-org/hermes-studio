// #164 — `--reply-on-done` fallback receipts must not re-deliver content the origin already has.
//
// R1: target self-pushed to origin after registration → fallback is a one-line status notice (no body,
//     says 正文已于 HH:MM 由该会话自行送达，此处仅状态通知).
// R2: neutral → timeout/done never attaches the same body twice (turn_replies.body is the fingerprint).
// R3: neutral copy warns the body may duplicate what the target self-pushed.
// R5: the target can silently settle a registration on its own turn (no delivery to origin at all).
//
// Run: node scripts/qa/reply-dedup-164.mjs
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
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `  — ${detail}` : ""}`);
};
const freePort = () => new Promise((res, rej) => {
  const s = createTcp();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});

const PORT = await freePort();
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-red164-"));
const TIMING = {
  HERMES_STUDIO_REPLY_QUIET_MS: "300",
  HERMES_STUDIO_COMPLETION_GRACE_MS: "500",
  HERMES_STUDIO_REPLY_NEUTRAL_MS: "2200",
  HERMES_STUDIO_REPLY_HARD_MS: "5000",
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
// Tests must not inherit the Hermes/Studio cockpit identity of the shell that launched them
// (STUDIO_COCKPIT_* wins over HERMES_STUDIO_COCKPIT_* inside the CLI and would point at live :8788).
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
  for (let i = 0; i < 80; i += 1) {
    const row = ((await api("/api/sessions")).body?.live ?? []).find((s) => s.id === id);
    if (row?.status === "ready" && row.pid) return row;
    await sleep(250);
  }
  throw new Error(`${title} never reached ready`);
};
const sqlq = (s) => String(s).replace(/'/g, "''");
const payloads = (sql) => {
  const { rows, bad } = readPayloadRows(DB, sql);
  if (bad.length) console.log(`  note: unparseable rows — ${bad.join(" | ")}`);
  return rows.map((r) => r.payload ?? {});
};
const noticePayloads = (sessionId, brief) => payloads(
  `select seq, payload from messages where session_id='${sqlq(sessionId)}' and kind='user'
     and payload like '%${sqlq(brief)}%' order by seq asc`,
).filter((p) => typeof p.text === "string" && p.text.startsWith("【完成回推】"));
const notices = (sessionId, brief) => noticePayloads(sessionId, brief).map((p) => p.text);
const waitFor = async (fn, ms, step = 150) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(step);
  }
  return null;
};
const waitNotice = (sessionId, brief, ms, pred) => waitFor(async () => {
  const hit = noticePayloads(sessionId, brief).find((p) => !pred || pred(p.text));
  return hit ?? null;
}, ms);
const replyRow = (brief) => readRows(DB,
  `select id, brief, body, phase, target, origin from turn_replies where brief like '%${sqlq(brief)}%' order by at desc limit 1`,
)[0] ?? null;

try {
  // Use the operator API to enable send (the fresh-install default is covered by #163's own test).
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });
  const A = await mkSession("派活A164");
  const asA = identityOf(A.pid);
  check("fixture: dispatcher A has cockpit identity", Boolean(asA.HERMES_STUDIO_COCKPIT_SESSION),
    JSON.stringify(Object.keys(asA)));

  // ---- R1: target self-pushed to origin → fallback carries NO body, only the status line --------
  const B = await mkSession("自推B164");
  const asB = identityOf(B.pid);
  const brief1 = "R1自推后兜底不重复附正文";
  const sent1 = cli(asA, ["session", "send", B.id, `[bg:30] ${brief1}`, "--reply-on-done"]);
  check("R1 fixture: dispatch accepted", sent1.code === 0 && sent1.doc?.data?.reply_on_done === true,
    sent1.stderr || JSON.stringify(sent1.doc?.data));
  await sleep(350);
  const selfMarker = "【结论】R1_SELF_PUSH_164 这是目标自己推给A的正文";
  const selfSent = cli(asB, ["session", "send", A.id, selfMarker]);
  check("R1 fixture: target B self-pushed its conclusion to A", selfSent.code === 0 && selfSent.doc?.data?.delivered === true,
    selfSent.stderr || JSON.stringify(selfSent.doc?.data));
  const selfArrived = await waitFor(() => payloads(
    `select seq, payload from messages where session_id='${sqlq(A.id)}' and kind='user'
       and payload like '%R1_SELF_PUSH_164%' order by seq desc limit 1`,
  ).some((p) => typeof p.text === "string" && p.text.includes("R1_SELF_PUSH_164")), 4000);
  check("R1 fixture: the self-push is in A's transcript before the fallback fires", Boolean(selfArrived));

  const p1 = await waitNotice(A.id, brief1, 6000, (t) => /后继工作/.test(t));
  check("R1: neutral fallback still arrives", Boolean(p1), String(p1?.text).slice(0, 180));
  const t1 = p1?.text ?? "";
  check("R1: fallback does NOT re-attach the body (no Mock echo)", !/Mock echo/.test(t1), t1.slice(0, 220));
  check("R1: fallback says the body was self-delivered with HH:MM and this is only status",
    /正文已于 \d{2}:\d{2} 由该会话自行送达，此处仅状态通知/.test(t1), t1.slice(0, 240));
  check("R1: payload.completion.body is empty", p1?.completion && p1.completion.body === "",
    JSON.stringify(p1?.completion));
  const row1 = replyRow(brief1);
  check("R1: turn_replies.body stays empty when no body was attached", !row1?.body, JSON.stringify(row1));

  // ---- R2: neutral first body, timeout does not attach it again; R3 sentence on neutral ---------
  const C = await mkSession("同文C164");
  const brief2 = "R2同登记后续不重附正文";
  const sent2 = cli(asA, ["session", "send", C.id, `[bg:30] ${brief2}`, "--reply-on-done"]);
  check("R2 fixture: dispatch accepted", sent2.code === 0, sent2.stderr || JSON.stringify(sent2.doc?.data));
  const p2neutral = await waitNotice(A.id, brief2, 6000, (t) => /后继工作/.test(t));
  check("R2: neutral fallback arrives with the body on first delivery",
    Boolean(p2neutral) && /Mock echo/.test(p2neutral.text), String(p2neutral?.text).slice(0, 200));
  check("R3: neutral copy warns the body may duplicate what the target self-pushed",
    /正文可能与该会话此前自行推送的内容重复，请先核是否已处置/.test(p2neutral?.text ?? ""),
    String(p2neutral?.text).slice(-160));
  const row2 = replyRow(brief2);
  check("R2: first attached body is frozen on turn_replies.body (the fingerprint)",
    Boolean(row2?.body && row2.body.includes("Mock echo")), JSON.stringify(row2));
  const p2timeout = await waitNotice(A.id, brief2, 8000, (t) => /停止等待/.test(t));
  check("R2: timeout fallback still arrives", Boolean(p2timeout), String(p2timeout?.text).slice(0, 180));
  const t2 = p2timeout?.text ?? "";
  check("R2: timeout does NOT re-attach the same body", !/Mock echo/.test(t2), t2.slice(0, 220));
  check("R2: timeout says the body was already delivered earlier",
    /正文此前已随回执送达/.test(t2), t2.slice(0, 240));
  check("R2: timeout payload.completion.body is empty", p2timeout?.completion && p2timeout.completion.body === "",
    JSON.stringify(p2timeout?.completion));
  const all2 = notices(A.id, brief2);
  check("R2: exactly two fallback notices (neutral + timeout), never a third copy",
    all2.length === 2, `count=${all2.length}`);

  // ---- R5: target silently settles a registration on its own turn (no receipt to origin) --------
  const D = await mkSession("静默结算D164");
  const asD = identityOf(D.pid);
  const E = await mkSession("旁观E164");
  const asE = identityOf(E.pid);
  const brief3 = "R5目标侧静默结算";
  const sent3 = cli(asA, ["session", "send", D.id, `[hold:4000] ${brief3}`, "--reply-on-done"]);
  check("R5 fixture: dispatch accepted", sent3.code === 0, sent3.stderr || JSON.stringify(sent3.doc?.data));
  let row3 = null;
  const listedA = await waitFor(async () => {
    const res = cli(asA, ["session", "replies", "list"]);
    row3 = (res.doc?.data?.replies ?? []).find((r) => String(r.brief).includes(brief3));
    return row3 ?? null;
  }, 3000);
  check("R5 fixture: dispatcher sees the pending registration id", Boolean(listedA?.id), JSON.stringify(listedA));
  if (listedA?.id) {
    const listD = cli(asD, ["session", "replies", "list"]);
    const targetRow = (listD.doc?.data?.replies ?? []).find((r) => r.id === listedA.id);
    check("R5: target sees registrations hung on its own turn (role:target)", targetRow?.role === "target",
      JSON.stringify(targetRow));
    const originSettle = cli(asA, ["session", "replies", "settle", listedA.id]);
    check("R5: the ORIGIN cannot silently settle (403 out_of_scope)",
      originSettle.code !== 0 && /out_of_scope/.test(JSON.stringify(originSettle.doc)),
      JSON.stringify(originSettle.doc));
    const strangerSettle = cli(asE, ["session", "replies", "settle", listedA.id]);
    check("R5: a stranger cannot silently settle (403 out_of_scope)",
      strangerSettle.code !== 0 && /out_of_scope/.test(JSON.stringify(strangerSettle.doc)),
      JSON.stringify(strangerSettle.doc));
    const settled = cli(asD, ["session", "replies", "settle", listedA.id]);
    check("R5: target silently settles its own registration", settled.code === 0 && settled.doc?.data?.settled === true,
      settled.stderr || JSON.stringify(settled.doc?.data ?? settled.doc));
    const again = cli(asD, ["session", "replies", "settle", listedA.id]);
    check("R5: settle is idempotent (already:true)", again.code === 0 && again.doc?.data?.already === true,
      JSON.stringify(again.doc?.data));
    const stateRow = (cli(asA, ["session", "replies", "list"]).doc?.data?.replies ?? []).find((r) => r.id === listedA.id);
    check("R5: registration is terminal state=settled", stateRow?.state === "settled", JSON.stringify(stateRow));
    await sleep(4500); // let D's held turn finish + quiet period pass
    const fallback = notices(A.id, brief3);
    check("R5: NOTHING is posted to the origin (no receipt, not even 已取消)", fallback.length === 0,
      JSON.stringify(fallback.map((t) => t.slice(0, 100))));
  }
} finally {
  try { process.kill(-proc.pid, "SIGTERM"); } catch { /* gone */ }
}
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

// #151 终止回推（真 server + mock + 真 CLI 身份）：
//   用户手动 stop / 别的会话 stop → 登记方 A 收到「【终止回推】」prompt 并被唤醒；
//   回推里写明谁终止的：被用户终止了 / 被会话「<标题>」（<短id>）终止了；
//   payload.completion.termination 带 actor + 原始 prompt（prompt 里才有「不要重新发起；等用户决定下一步。」）；
//   stop --close（关进程）仍走原「目标会话已关闭」回执，不是终止回推。
//   node scripts/qa/stop-receipt-151.mjs
import { execFileSync, spawn } from "node:child_process";
import { pickDbFile, readPayloadRows, readRows } from "./lib/qa-db.mjs";
import { createServer as createTcp } from "node:net";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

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
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-stop151-"));
const BASE = `http://127.0.0.1:${PORT}`;
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true, cwd: ROOT,
  env: { ...process.env, NODE_ENV: "development", HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += String(d); });
proc.stderr.on("data", (d) => { log += String(d); });
const stopServer = () => { try { process.kill(-proc.pid, "SIGTERM"); } catch { try { proc.kill("SIGTERM"); } catch { /* gone */ } } };
process.on("exit", stopServer);
// #153：读库走 `node:sqlite`（服务端同一范式，零外部二进制）。查询失败**抛**，不再被吞成「库里没有」；
// 缺依赖这类真因会直接出现在输出里，而不是伪装成产品回归。
let DB = "";
const dbJson = (sql) => readRows(DB, sql);
const dbPayload = (sql) => {
  const { rows, bad } = readPayloadRows(DB, sql);
  if (bad.length) check("the sqlite read did not hit an unparseable payload row", false, bad.join(" | "));
  return rows;
};
let ws;
try {
  let up = false;
  for (let i = 0; i < 120 && !up; i += 1) {
    up = await fetch(`${BASE}/healthz`).then((r) => r.ok).catch(() => false);
    if (!up) await sleep(200);
  }
  if (!up) throw new Error(`server never came up:\n${log.slice(-1500)}`);
  DB = pickDbFile(DATA);
  console.log(`      db = ${DB}`);
  const token = readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
  const api = async (p, init = {}) => {
    const r = await fetch(`${BASE}${p}`, {
      ...init,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const cli = (env, args) => {
    try {
      const out = execFileSync(process.execPath, [BIN, ...args], {
        cwd: ROOT, env: { HERMES_STUDIO_ENDPOINT: BASE, HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_PORT: String(PORT), ...env },
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
      return { code: 0, doc: JSON.parse(out), stderr: "" };
    } catch (e) {
      const out = String(e.stdout ?? "");
      return { code: e.status ?? -1, doc: out ? JSON.parse(out) : null, stderr: String(e.stderr ?? "") };
    }
  };
  const opEnv = { HERMES_STUDIO_ENDPOINT: BASE, HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_PORT: String(PORT) };
  const identityOf = (pid) => {
    const env = execFileSync("ps", ["eww", "-p", String(pid)], { encoding: "utf8" });
    const found = {};
    for (const kv of env.split(/\s+/)) {
      const at = kv.indexOf("=");
      if (at > 0 && kv.startsWith("HERMES_STUDIO_COCKPIT_")) found[kv.slice(0, at)] = kv.slice(at + 1);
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
  const messages = async (id) => (await api(`/api/cockpit/messages?id=${id}&tail=80`)).body?.messages ?? [];
  const textOf = (m) => String(m?.payload ?? m?.text ?? m?.content ?? "");
  const waitFor = async (fn, ms, step = 150) => {
    const until = Date.now() + ms;
    while (Date.now() < until) { const v = await fn(); if (v) return v; await sleep(step); }
    return null;
  };
  const termRows = (originId, brief) => dbPayload(
    `select seq, payload from messages where session_id='${originId}' and kind='user' and payload like '%${brief}%' order by seq asc`,
  ).filter((r) => r.payload?.completion?.termination);
  const waitTerm = async (originId, brief, ms = 9000) =>
    waitFor(async () => { const rows = termRows(originId, brief); return rows.length ? rows[rows.length - 1] : null; }, ms, 200);
  const waitRunning = async (targetId) => {
    const ok = await waitFor(async () => {
      const rows = await api("/api/sessions");
      const r = (rows.body?.live ?? []).find((s) => s.id === targetId);
      return r?.busy === true || r?.status === "running" ? true : null;
    }, 6000, 100);
    await sleep(350);
    return ok;
  };
  const wokenAfter = async (originId, noticeSeq) => {
    const rows = await messages(originId);
    return rows.some((m) => m.kind === "agent" && Number(m.seq ?? 0) > Number(noticeSeq));
  };

  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });
  const A = await mkSession("登记方A151");
  const asA = identityOf(A.pid);
  check("fixture: dispatcher ready with cockpit identity", Boolean(asA.HERMES_STUDIO_COCKPIT_SESSION));
  const sendJob = (targetId, text) => cli(asA, ["session", "send", targetId, text, "--reply-on-done"]);
  // #153：一个小节炸了不该让其余小节失去被验证的机会 —— 每节独立 try/catch，末尾汇总。
  const section = async (name, fn) => {
    try { await fn(); } catch (e) { fail += 1; console.log(`  FAIL ${name} aborted — ${(e)?.message ?? e}`); }
  };

  // ---- 1. 用户（操作者）手动 stop：终止回推 + 唤醒 A + prompt 带一句 ----
  await section("1 operator stop", async () => {
    const B = await mkSession("长活B1");
    const brief = "被用户手动停的长活";
    const sent = sendJob(B.id, `[hold:15000] ${brief}`);
    check("1a dispatch accepted", sent.code === 0 && sent.doc?.data?.reply_on_done === true, sent.stderr || JSON.stringify(sent.doc?.data));
    await waitRunning(B.id);
    const stop = cli(opEnv, ["session", "stop", B.id]); // operator mode: no cockpit token
    check("1b operator stop succeeds (stopped:true)", stop.code === 0 && stop.doc?.data?.stopped === true,
      stop.stderr || JSON.stringify(stop.doc?.data));
    const hit = await waitTerm(A.id, brief);
    // #153：前置没拿到就**如实报缺**并只跳过本节剩余断言 —— 否定式断言（「不该包含某文案」）
    // 在没有回执时恒真，那是假绿，不是通过。
    check("1c dispatcher A receives a termination receipt", Boolean(hit), JSON.stringify(termRows(A.id, brief)));
    if (!hit) return;
    const p = hit.payload;
    check("1d the prompt text says 被用户终止了 + 不要重新发起；等用户决定下一步。",
      String(p.text).includes("被用户终止了") && String(p.text).includes("不要重新发起；等用户决定下一步。"),
      String(p.text).slice(0, 160));
    check("1e prompt carries NO 「被取消了」 wording", !String(p.text).includes("被取消了"), String(p.text).slice(0, 120));
    const t = p.completion?.termination;
    check("1f completion.termination.by is the user", t?.by?.kind === "user", JSON.stringify(t?.by));
    check("1g completion.sourceTitle is the target session, duration is measured",
      p.completion?.sourceTitle === "长活B1" && typeof p.completion?.durationMs === "number",
      JSON.stringify({ title: p.completion?.sourceTitle, ms: p.completion?.durationMs }));
    check("1h prompt (stored raw) carries the sentence; body is allowed to be empty", typeof t?.prompt === "string" && t.prompt === p.text);
    const woken = await waitFor(() => wokenAfter(A.id, hit.seq), 6000, 300);
    check("1i A was WOKEN (a new agent turn ran after the receipt)", Boolean(woken));
    await api(`/api/sessions/${B.id}`, { method: "DELETE" }).catch(() => {});
  });

  // ---- 2. 别的会话 stop：被会话「标题」（短 id）终止了 ----
  await section("2 session stop", async () => {
    const B = await mkSession("长活B2");
    const C = await mkSession("会话C151");
    const asC = identityOf(C.pid);
    const brief = "被会话C停的长活";
    const sent = sendJob(B.id, `[hold:15000] ${brief}`);
    check("2a dispatch accepted", sent.code === 0, sent.stderr);
    await waitRunning(B.id);
    const stop = cli(asC, ["session", "stop", B.id]);
    check("2b session C's stop succeeds", stop.code === 0 && stop.doc?.data?.stopped === true,
      stop.stderr || JSON.stringify(stop.doc?.data));
    const hit = await waitTerm(A.id, brief);
    check("2c dispatcher A receives the termination receipt", Boolean(hit), JSON.stringify(termRows(A.id, brief)));
    if (!hit) return;
    const p = hit.payload;
    const id8 = C.id.slice(0, 8);
    check("2d the prompt names the session: 被会话「会话C151」（<短id>）终止了",
      String(p.text).includes(`被会话「会话C151」（${id8}）终止了`), String(p.text).slice(0, 160));
    const t = p.completion?.termination;
    check("2e completion.termination.by = { kind:'session', id, title }",
      t?.by?.kind === "session" && t?.by?.id === C.id && t?.by?.title === "会话C151", JSON.stringify(t?.by));
    check("2f the prompt still carries 不要重新发起；等用户决定下一步。",
      String(p.text).includes("不要重新发起；等用户决定下一步。"));
    const woken = await waitFor(() => wokenAfter(A.id, hit.seq), 6000, 300);
    check("2g A was woken for a session-terminated job too", Boolean(woken));
    await api(`/api/sessions/${B.id}`, { method: "DELETE" }).catch(() => {});
    await api(`/api/sessions/${C.id}`, { method: "DELETE" }).catch(() => {});
  });

  // ---- 3. REST /api/sessions/:id/cancel：操作者身份 ----
  await section("3 REST cancel", async () => {
    const B = await mkSession("长活B3");
    const brief = "REST cancel 停的长活";
    check("3a dispatch accepted", sendJob(B.id, `[hold:15000] ${brief}`).code === 0);
    await waitRunning(B.id);
    const res = await api(`/api/sessions/${B.id}/cancel`, { method: "POST", body: "{}" });
    check("3b REST cancel answers ok", res.status === 200 && res.body?.ok === true, String(res.status));
    const hit = await waitTerm(A.id, brief);
    check("3c REST cancel → termination receipt 被用户终止了",
      hit?.payload?.completion?.termination?.by?.kind === "user" && String(hit?.payload?.text).includes("被用户终止了"),
      JSON.stringify(hit?.payload?.completion?.termination?.by));
    await api(`/api/sessions/${B.id}`, { method: "DELETE" }).catch(() => {});
  });

  // ---- 4. UI WS cancel：操作者身份 ----
  await section("4 WS cancel", async () => {
    ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });
    const B = await mkSession("长活B4");
    const brief = "WS cancel 停的长活";
    check("4a dispatch accepted", sendJob(B.id, `[hold:15000] ${brief}`).code === 0);
    await waitRunning(B.id);
    ws.send(JSON.stringify({ t: "cancel", sessionId: B.id }));
    const hit = await waitTerm(A.id, brief);
    check("4b WS cancel → termination receipt 被用户终止了",
      hit?.payload?.completion?.termination?.by?.kind === "user" && String(hit?.payload?.text).includes("被用户终止了"),
      JSON.stringify(hit?.payload?.completion?.termination?.by));
    ws.close();
    await api(`/api/sessions/${B.id}`, { method: "DELETE" }).catch(() => {});
  });

  // ---- 5. stop --close 是关进程：保持原「目标会话被关闭了」完成回推，不是终止回推 ----
  await section("5 stop --close", async () => {
    const B = await mkSession("关进程B5");
    const brief = "被关进程的长活";
    check("5a dispatch accepted", sendJob(B.id, `[hold:15000] ${brief}`).code === 0);
    await waitRunning(B.id);
    const stop = cli(opEnv, ["session", "stop", B.id, "--close"]);
    check("5b stop --close closes the slot", stop.code === 0 && stop.doc?.data?.closed === true, stop.stderr);
    const row = await waitFor(async () => dbPayload(
      `select seq, payload from messages where session_id='${A.id}' and kind='user' and payload like '%${brief}%' order by seq desc limit 1`,
    ).map((r) => r.payload).find(Boolean), 9000, 200);
    check("5c --close still delivers the old completion receipt (目标会话被关闭了), NOT a termination receipt",
      Boolean(row) && String(row.text).startsWith("【完成回推】") && String(row.text).includes("目标会话被关闭了")
        && !row.completion?.termination, String(row?.text).slice(0, 120));
  });

  await api(`/api/sessions/${A.id}`, { method: "DELETE" }).catch(() => {});
} catch (e) {
  fail += 1;
  console.log(`  FAIL harness error: ${e?.stack ?? e}`);
} finally {
  try { ws?.close(); } catch { /* closed */ }
  stopServer();
  await sleep(300);
}
console.log(`\n${fail === 0 ? "GREEN" : "RED"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

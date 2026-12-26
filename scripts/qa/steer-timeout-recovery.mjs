// 0.63.1 插话回执复核端到端守卫：真 server + mock agent，短超时环境。
//
// 主张（任何一条回退都必须转红）：
//   1. 忙时 steer 的 ack 晚于 Studio 的 ack 窗口到达：仍在复核窗口内被确认，落一条 steer user 行
//      （steerDelivery:"steered"），不报「插话没有被 agent 接受」，也不重复落库。
//   2. 空闲网关把 `/steer` 降级成普通 prompt（无 ack 帧，PromptResponse 稍后才回）：按回执复核为已执行，
//      补落 user 行并标记「已作为新消息发送」（steerDelivery:"new-message", steerAsNewMessage:true），
//      不丢话、不报错。
//   3. 超时且收不到任何回执（网关长时间不回答）：复核窗口结束后仍落一条标记
//      steerDelivery:"unconfirmed" 的 user 行，绝不把操作者的话丢掉（也不返回 rejectedPrompt 让前端重发造成双份）。
//
//   node scripts/qa/steer-timeout-recovery.mjs
import { spawn } from "node:child_process";
import { createServer as createTcp } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

const ROOT = path.resolve(import.meta.dirname, "../..");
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
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-steer-recovery-"));
const BASE = `http://127.0.0.1:${PORT}`;
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true, cwd: ROOT,
  env: {
    ...process.env,
    NODE_ENV: "development",
    HERMES_STUDIO_PORT: String(PORT),
    HERMES_STUDIO_DATA: DATA,
    // Short windows so the recheck behaviour is exercised in seconds, not the 15s+15s production budget.
    HERMES_STUDIO_STEER_TIMEOUT_MS: "200",
    HERMES_STUDIO_STEER_RECHECK_MS: "2500",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += String(d); });
proc.stderr.on("data", (d) => { log += String(d); });
const stop = () => { try { process.kill(-proc.pid, "SIGTERM"); } catch { try { proc.kill("SIGTERM"); } catch { /* gone */ } } };
process.on("exit", stop);

let ws;
try {
  let up = false;
  for (let i = 0; i < 120 && !up; i += 1) {
    up = await fetch(`${BASE}/healthz`).then((r) => r.ok).catch(() => false);
    if (!up) await sleep(200);
  }
  if (!up) throw new Error(`server never came up:\n${log.slice(-1500)}`);
  const token = readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const api = async (p, init = {}) => {
    const r = await fetch(`${BASE}${p}`, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
    const t = await r.text();
    return { status: r.status, body: t ? JSON.parse(t) : null };
  };
  const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "steer recovery probe（自动删除）" }) });
  const sid = created.body?.id;
  check("the probe session was created", Boolean(sid), String(sid ?? "no id"));
  let row = null;
  for (let i = 0; i < 80 && !row; i += 1) {
    const sn = await api("/api/sessions");
    row = (sn.body?.live ?? []).find((s) => s.id === sid && s.status === "ready") ?? null;
    if (!row) await sleep(250);
  }
  check("the mock session is ready", Boolean(row?.pid));

  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { authorization: `Bearer ${token}` } });
  const frames = [];
  ws.on("message", (d) => { try { frames.push(JSON.parse(String(d))); } catch { /* hello */ } });
  await new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });
  const framesOf = (t, pid) => frames.filter((f) => f.t === t && f.sessionId === sid && (pid === undefined || f.pid === pid));
  const waitFor = async (fn, ms) => {
    const until = Date.now() + ms;
    while (Date.now() < until) { const v = fn(); if (v) return v; await sleep(60); }
    return null;
  };
  const userRows = (text) => frames.filter((f) => f.t === "message" && f.message?.sessionId === sid
    && f.message?.kind === "user" && f.message?.payload?.text === text);
  const rejectedMeta = (pid) => frames.filter((f) => f.t === "message" && f.message?.sessionId === sid
    && f.message?.kind === "meta" && f.message?.payload?.pid === pid
    && (typeof f.message?.payload?.rejectedPrompt === "string" || /turn failed/.test(String(f.message?.payload?.text ?? ""))));

  // ---- 1. busy steer, ack later than the ack window: recheck catches it, row logged once ----------
  {
    const p1 = "p-rec-1", p2 = "p-rec-2";
    ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "[hold:2400] 忙时主问题", pid: p1 }));
    check("1a the busy turn started", Boolean(await waitFor(() => framesOf("turn-start", p1)[0], 8000)));
    await sleep(200);
    const t0 = Date.now();
    ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "把日期改成周四 [[steer:slow-ack:600]]", steer: true, pid: p2 }));
    const steered = await waitFor(() => framesOf("prompt-steered", p2)[0], 8000);
    const elapsed = Date.now() - t0;
    check("1b a late ack is still confirmed (prompt-steered after the 200ms ack window)", Boolean(steered) && elapsed >= 450,
      JSON.stringify({ elapsed, frame: steered ?? null }));
    await sleep(150);
    const rows = userRows("把日期改成周四 [[steer:slow-ack:600]]");
    check("1c exactly one user row was logged (no duplicate on the recheck path)", rows.length === 1, `${rows.length} rows`);
    check("1d the row is marked as a steered message (steerDelivery:\"steered\")",
      rows[0]?.message?.payload?.steer === true && rows[0]?.message?.payload?.steerDelivery === "steered"
        && rows[0]?.message?.payload?.steerAsNewMessage !== true,
      JSON.stringify(rows[0]?.message?.payload));
    check("1e no failure / rejectedPrompt bubble was emitted", rejectedMeta(p2).length === 0,
      JSON.stringify(rejectedMeta(p2)));
    await waitFor(() => framesOf("turn-end").length >= 1, 10000);
  }

  // ---- 2. idle gateway downgrades `/steer` to a plain prompt: no ack, PromptResponse proves it ------
  {
    const p3 = "p-rec-3", p4 = "p-rec-4";
    const endsBefore = framesOf("turn-end").length;
    ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "[hold:2200] 空闲降级主问题", pid: p3 }));
    check("2a the busy turn started", Boolean(await waitFor(() => framesOf("turn-start", p3)[0], 8000)));
    await sleep(200);
    const t0 = Date.now();
    const text = "空闲降级也要留痕 [[steer:idle-fallback:500]]";
    ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text, steer: true, pid: p4 }));
    const steered = await waitFor(() => framesOf("prompt-steered", p4)[0], 9000);
    const elapsed = Date.now() - t0;
    check("2b an idle fallback is confirmed by its PromptResponse (no ack frame ever arrived)",
      Boolean(steered) && elapsed >= 450, JSON.stringify({ elapsed, frame: steered ?? null }));
    await sleep(150);
    const rows = userRows(text);
    check("2c the operator's words were logged once as a user row", rows.length === 1, `${rows.length} rows`);
    check("2d …marked as sent as a new message (steerDelivery:\"new-message\", steerAsNewMessage:true)",
      rows[0]?.message?.payload?.steer === true && rows[0]?.message?.payload?.steerDelivery === "new-message"
        && rows[0]?.message?.payload?.steerAsNewMessage === true,
      JSON.stringify(rows[0]?.message?.payload));
    check("2e no failure / rejectedPrompt bubble was emitted", rejectedMeta(p4).length === 0, JSON.stringify(rejectedMeta(p4)));
    await waitFor(() => framesOf("turn-end").length > endsBefore, 10000);
  }

  // ---- 3. no receipt at all before the recheck window ends: words still kept, marked unconfirmed ---
  {
    const p5 = "p-rec-5", p6 = "p-rec-6";
    ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "[hold:4500] 超时收尾主问题", pid: p5 }));
    check("3a the busy turn started", Boolean(await waitFor(() => framesOf("turn-start", p5)[0], 8000)));
    await sleep(200);
    const t0 = Date.now();
    const text = "超时也要留住我的话 [[steer:idle-fallback:6000]]";
    ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text, steer: true, pid: p6 }));
    const steered = await waitFor(() => framesOf("prompt-steered", p6)[0], 9000);
    const elapsed = Date.now() - t0;
    check("3b after the ack window + recheck window the steer still settles (no hang)",
      Boolean(steered) && elapsed >= 2300, JSON.stringify({ elapsed, frame: steered ?? null }));
    await sleep(150);
    const rows = userRows(text);
    check("3c the operator's words were NOT lost: one user row exists", rows.length === 1, `${rows.length} rows`);
    check("3d the row is honestly marked unconfirmed (steerDelivery:\"unconfirmed\", steerUnconfirmed:true)",
      rows[0]?.message?.payload?.steer === true && rows[0]?.message?.payload?.steerDelivery === "unconfirmed"
        && rows[0]?.message?.payload?.steerUnconfirmed === true,
      JSON.stringify(rows[0]?.message?.payload));
    check("3e no rejectedPrompt was emitted, so the client does not requeue a second copy",
      rejectedMeta(p6).length === 0, JSON.stringify(rejectedMeta(p6)));
  }

  ws.close();
  await api(`/api/sessions/${sid}`, { method: "DELETE" }).catch(() => {});
} catch (e) {
  fail += 1;
  console.log(`  FAIL harness error: ${e?.stack ?? e}`);
} finally {
  stop();
  await sleep(300);
}
console.log(`\n${fail === 0 ? "GREEN" : "RED"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

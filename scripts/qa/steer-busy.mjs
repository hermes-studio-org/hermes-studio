// 0.55.0 忙时插话（Hermes steer）端到端守卫：真 server + mock agent。
//
// 主张（任何一条回退都必须转红）：
//   1. 一轮正在跑时再发一句带 `steer: true` 的话：话被塞进**正在跑的这一轮**——
//      · 服务端回 `prompt-steered`（带这一发的 pid），而**没有**第二个 `turn-start`；
//      · 对话里落一条 `steer: true` 的 user 行（操作者的话要看得到），且插话前后都只有一轮；
//      · 原来那一轮不是被取消的：结束原因 end_turn（不是 cancelled），回答里带着插进去的那句话
//        （mock 在回答继续处念 `STEERED: …`）；
//      · 不留 `turn failed` 气泡。
//   2. 空闲时同一发 `steer: true` 就是普通 prompt：正常 turn-start（带 pid），没有 prompt-steered。
//   3. cockpit `POST /api/cockpit/send {steer:true}` 打到忙目标：200 + `steered: true`（不是 409），
//      且话落在忙目标的转录里（steer 行）。
//
//   node scripts/qa/steer-busy.mjs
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
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-steer-busy-"));
const BASE = `http://127.0.0.1:${PORT}`;
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true, cwd: ROOT,
  env: { ...process.env, NODE_ENV: "development", HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA },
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
  const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "steer probe（自动删除）" }) });
  const sid = created.body?.id;
  check("the probe session was created", Boolean(sid), String(sid ?? "no id"));
  // session ready (agent answered initialize + commands)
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
    while (Date.now() < until) { const v = fn(); if (v) return v; await sleep(80); }
    return null;
  };
  // REST 的消息行是给 CLI 读的扁平形状：{seq, kind, at, text}（没有 payload）。
  const msgs = async () => (await api(`/api/cockpit/messages?id=${sid}&tail=200`)).body?.messages ?? [];
  const msgText = (m) => String(m?.text ?? "");
  // 落库的完整行（带 payload）在 WS 的 `message` 帧里；steer 标记从这里读。
  const userRowFrame = (text) => frames.find((f) => f.t === "message" && f.message?.sessionId === sid
    && f.message?.kind === "user" && f.message?.payload?.text === text);
  // 驾驶舱互发消息开关（cockpit send 的写闸门；busy-refusal-0444 同样先打开它）
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });

  // ---- 1. busy + steer: inserted into the running turn, no cancel, no new turn ----------------
  const p1 = "p-qa-steer-1";
  ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "[slow] 主问题", pid: p1 }));
  const start1 = await waitFor(() => framesOf("turn-start", p1)[0], 8000);
  check("1a the first prompt started a turn (turn-start echoes pid)", Boolean(start1));
  // 等它真的在流（有 agent 文本了）再插话
  for (let i = 0; i < 40; i += 1) {
    const m = (await msgs()).find((x) => x.kind === "agent" && msgText(x).trim());
    if (m) break;
    await sleep(100);
  }

  const p2 = "p-qa-steer-2";
  ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "把日期改成周四", steer: true, pid: p2 }));
  const steered = await waitFor(() => framesOf("prompt-steered", p2)[0], 8000);
  check("1b the busy steer was acknowledged with prompt-steered (same pid)", Boolean(steered), JSON.stringify(framesOf("prompt-steered")));
  await sleep(300);
  check("1c NO second turn-start was opened (the running turn was steered, not restarted)",
    framesOf("turn-start").length === 1, `${framesOf("turn-start").length} turn-start frames`);
  const midMsgs = await msgs();
  const steerFrame = userRowFrame("把日期改成周四");
  check("1d the operator's words landed as a `steer: true` user row",
    steerFrame?.message?.payload?.steer === true,
    JSON.stringify(frames.filter((f) => f.t === "message" && f.message?.kind === "user").map((f) => f.message?.payload)));
  check("1e no `turn failed` bubble was left behind",
    !midMsgs.some((m) => m.kind === "meta" && /turn failed/.test(msgText(m))));

  const end1 = await waitFor(() => framesOf("turn-end")[0], 60000);
  check("1f the ORIGINAL turn ended by itself with end_turn (nothing was cancelled)",
    end1?.stopReason === "end_turn", JSON.stringify({ stopReason: end1?.stopReason, error: end1?.error }));
  check("1g exactly ONE turn-end for that turn", framesOf("turn-end").length === 1, `${framesOf("turn-end").length}`);
  const doneMsgs = await msgs();
  const agentText = doneMsgs.filter((m) => m.kind === "agent").map(msgText).join("");
  check("1h the steered words were consumed INSIDE that turn (answer carries STEERED: …)",
    agentText.includes("STEERED:") && agentText.includes("把日期改成周四"), agentText.slice(-200));
  const userRows = doneMsgs.filter((m) => m.kind === "user");
  check("1i the transcript has the original prompt + the steer row only (2 user rows)",
    userRows.length === 2, JSON.stringify(userRows.map(msgText)));

  // ---- 2. idle + steer: a plain prompt, no prompt-steered ---------------------------------------
  const p3 = "p-qa-steer-3";
  ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "空闲时就是普通话", steer: true, pid: p3 }));
  const start3 = await waitFor(() => framesOf("turn-start", p3)[0], 15000);
  check("2a idle + steer:true is a plain prompt (a real turn-start with that pid)", Boolean(start3));
  await sleep(400);
  check("2b …and no prompt-steered frame for it", framesOf("prompt-steered", p3).length === 0);
  await waitFor(() => framesOf("turn-end")[1], 30000);
  const idleFrame = userRowFrame("空闲时就是普通话");
  check("2c …and its user row is NOT marked steer", Boolean(idleFrame) && idleFrame.message?.payload?.steer !== true,
    JSON.stringify(idleFrame?.message?.payload));

  // ---- 3. cockpit send --steer into a busy target ------------------------------------------------
  const endsBefore = framesOf("turn-end").length;
  const p4 = "p-qa-steer-4";
  ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "[slow] 第二件长活", pid: p4 }));
  await waitFor(() => framesOf("turn-start", p4)[0], 8000);
  const cockpit = await api("/api/cockpit/send", {
    method: "POST",
    body: JSON.stringify({ to: sid, message: "cockpit 忙时插话", steer: true }),
  });
  check("3a cockpit send with steer:true on a busy target answers 200 delivered + steered:true",
    cockpit.status === 200 && cockpit.body?.delivered === true && cockpit.body?.steered === true,
    JSON.stringify({ status: cockpit.status, body: cockpit.body }));
  await sleep(500);
  const cframe = userRowFrame("cockpit 忙时插话");
  check("3b …and the words landed as a steer row in the target's transcript",
    cframe?.message?.payload?.steer === true, JSON.stringify(cframe?.message?.payload));
  const end4 = await waitFor(() => framesOf("turn-end")[endsBefore], 60000);
  check("3c the busy turn still ended normally (end_turn, not cancelled)",
    end4?.stopReason === "end_turn" && framesOf("turn-start", p4).length === 1,
    JSON.stringify({ stopReason: end4?.stopReason, turnStarts: framesOf("turn-start", p4).length }));

  // ---- 4. 跨会话插话：origin 必须跟着 steer 行落库（#149 follow-up） ----------------------------
  // 之前 steer 路径丢了 origin，来源会话的插话在目标页显示成「YOU」气泡，还丢了回推识别的依据。
  const fromA = await api("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "发起方 A（自动删除）" }),
  });
  const fromId = fromA.body?.id;
  for (let i = 0; i < 80; i += 1) {
    const sn = await api("/api/sessions");
    const r = (sn.body?.live ?? []).find((s) => s.id === fromId && s.status === "ready");
    if (r) break;
    await sleep(250);
  }
  check("4a fixture: the origin session is ready", Boolean(fromId), String(fromId ?? "no id"));
  const endsBefore4 = framesOf("turn-end").length;
  const p5 = "p-qa-steer-5";
  ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "[slow] 第三件长活", pid: p5 }));
  await waitFor(() => framesOf("turn-start", p5)[0], 8000);
  const bridge = await api("/api/bridge", {
    method: "POST",
    body: JSON.stringify({ from: fromId, to: { kind: "session", id: sid }, text: "来自别的会话的转交插话" }),
  });
  check("4b bridge handoff into a busy target answers 200 (steered into the running turn)",
    bridge.status === 200 && bridge.body?.id === sid, JSON.stringify({ status: bridge.status, body: bridge.body }));
  await sleep(600);
  const originFrame = frames.find((f) => f.t === "message" && f.message?.sessionId === sid
    && f.message?.kind === "user" && f.message?.payload?.steer === true
    && f.message?.payload?.origin?.sessionId === fromId);
  check("4c the steered row keeps payload.origin (sessionId + title) — 来自「…」 is not lost",
    originFrame?.message?.payload?.origin?.title === "发起方 A（自动删除）",
    JSON.stringify(frames.filter((f) => f.t === "message" && f.message?.kind === "user").map((f) => f.message?.payload)));
  const end5 = await waitFor(() => framesOf("turn-end")[endsBefore4], 60000);
  check("4d and the steered turn still ended normally (end_turn)", end5?.stopReason === "end_turn",
    JSON.stringify({ stopReason: end5?.stopReason }));
  await api(`/api/sessions/${fromId}`, { method: "DELETE" }).catch(() => {});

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

// #171: 语音委托 surface 贯通（真 server + mock agent）
//   · 没有 presence（通话上报迟到/错位）时，via=live-call 的委托回合仍带 voice-live surface
//     并建立通话状态（in_call=1 / enter 边界消费 / turns+1），日志有明确信号；
//   · 通话中下一轮带每轮 voice-live（steady）；
//   · 忙时一次 via=live-call 的 steer，ACP `/steer` 也带 voice-live surface（不新开回合）。
//   node scripts/qa/live-surface-sweep.mjs
import { spawn } from "node:child_process";
import { createServer as createTcp } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";

const ROOT = path.resolve(import.meta.dirname, "../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass += 1; console.log(`  ok   ${name}`); }
  else { fail += 1; console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const freePort = () => new Promise((res, rej) => {
  const s = createTcp(); s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});
const PORT = await freePort();
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-live-surface-"));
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
  const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "live surface probe（自动删除）" }) });
  const sid = created.body?.id;
  check("probe session created", Boolean(sid), String(sid ?? "no id"));
  let row = null;
  for (let i = 0; i < 80 && !row; i += 1) {
    const sn = await api("/api/sessions");
    row = (sn.body?.live ?? []).find((s) => s.id === sid && s.status === "ready") ?? null;
    if (!row) await sleep(250);
  }
  check("mock session ready", Boolean(row?.pid));
  const voiceRow = () => {
    const d = new DatabaseSync(path.join(DATA, "hermes-studio.sqlite"), { readOnly: true });
    try { return d.prepare("select in_call, boundary, turns from voice_mode where session_id = ?").get(sid) ?? null; }
    finally { d.close(); }
  };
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
  const msgs = async () => (await api(`/api/cockpit/messages?id=${sid}&tail=200`)).body?.messages ?? [];
  const agentText = async () => (await msgs()).filter((m) => m.kind === "agent").map((m) => String(m.text ?? "")).join("");
  const surfaceFrom = (text) => {
    const m = /SURFACE (\{.*\})/.exec(text);
    if (!m) return null;
    try {
      const raw = JSON.parse(m[1]);
      return { surface: raw.surface, ctx: JSON.parse(String(raw.studio_context ?? "{}")) };
    } catch { return null; }
  };

  // ---- 1. live-call prompt without presence ----------------------------------------------------
  check("fixture: no voice_mode row before the live-call prompt", voiceRow() === null, JSON.stringify(voiceRow()));
  const p1 = "p-live-surface-1";
  ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "[blocks] 帮我看下任务", via: "live-call", pid: p1 }));
  const start1 = await waitFor(() => framesOf("turn-start", p1)[0], 8000);
  check("1a live-call prompt started a turn", Boolean(start1));
  const end1 = await waitFor(() => framesOf("turn-end")[0], 30000);
  check("1b turn ended", Boolean(end1));
  await sleep(200);
  let text = await agentText();
  let s1 = surfaceFrom(text);
  check("1c prompt reached agent with surface=voice-live (presence not required)",
    s1?.surface === "voice-live", JSON.stringify({ surface: s1?.surface, tail: text.slice(-160) }));
  check("1d enter boundary text says replies will be read aloud",
    /TTS|朗读/.test(String(s1?.ctx?.text ?? "")) && s1?.ctx?.state === "in-call", JSON.stringify(s1?.ctx));
  const v1 = voiceRow();
  check("1e voice state converged from the explicit live-call prompt (in_call=1, boundary consumed, turns=1)",
    v1?.in_call === 1 && v1?.boundary === null && v1?.turns === 1, JSON.stringify(v1));
  check("1f observable signal logged for presence/live-call mismatch",
    /voice: live-call prompt for .* while presence says .*explicit spoken surface/.test(log), log.slice(-400));
  const userFrame = frames.find((f) => f.t === "message" && f.message?.kind === "user" && f.message?.sessionId === sid
    && String(f.message?.payload?.text ?? "").includes("帮我看下任务"));
  check("1g user row keeps operator words and marks via=live-call (no injected voice text)",
    userFrame?.message?.payload?.via === "live-call" && !/TTS|朗读|语音通话/.test(String(userFrame?.message?.payload?.text ?? "")),
    JSON.stringify(userFrame?.message?.payload));

  // ---- 2. second call turn without presence carries steady voice-live ---------------------------
  const p2 = "p-live-surface-2";
  ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "[blocks] 再说一遍", via: "live-call", pid: p2 }));
  await waitFor(() => framesOf("turn-start", p2)[0], 8000);
  const end2 = await waitFor(() => framesOf("turn-end")[1], 30000);
  check("2a second turn ended", Boolean(end2));
  await sleep(200);
  const text2 = await agentText();
  const s2 = surfaceFrom(text2.slice(text.length));
  check("2b second turn still gets voice-live steady surface (not only the first turn)",
    s2?.surface === "voice-live" && /仍在语音通话中|朗读/.test(String(s2?.ctx?.text ?? "")) && s2?.ctx?.boundary === null,
    JSON.stringify({ surface: s2?.surface, ctx: s2?.ctx }));
  const v2 = voiceRow();
  check("2c turns advances to 2 and boundary stays consumed", v2?.turns === 2 && v2?.boundary === null, JSON.stringify(v2));

  // ---- 3. busy steer via live-call carries voice-live surface ----------------------------------
  const p3 = "p-live-surface-3";
  ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "[slow] 跑一个长活", via: "live-call", pid: p3 }));
  await waitFor(() => framesOf("turn-start", p3)[0], 8000);
  for (let i = 0; i < 40; i += 1) {
    const m = (await msgs()).find((x) => x.kind === "agent" && String(x.text ?? "").trim());
    if (m) break;
    await sleep(100);
  }
  const p4 = "p-live-surface-4";
  ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "改成周四", steer: true, via: "live-call", pid: p4 }));
  const steered = await waitFor(() => framesOf("prompt-steered", p4)[0], 8000);
  check("3a busy live-call steer was acknowledged", Boolean(steered));
  const end3 = await waitFor(() => framesOf("turn-end")[2], 60000);
  check("3b original turn still ended normally", end3?.stopReason === "end_turn" && framesOf("turn-start", p3).length === 1,
    JSON.stringify({ stopReason: end3?.stopReason, starts: framesOf("turn-start", p3).length }));
  await sleep(200);
  const text3 = await agentText();
  const sm = /STEER_SURFACE: (\{.*\})/.exec(text3);
  let ss = null;
  try { ss = sm ? JSON.parse(sm[1]) : null; } catch { /* invalid */ }
  check("3c ACP /steer carried voice-live surface to the agent",
    ss?.surface === "voice-live" && /仍在语音通话中|朗读/.test(String(ss?.text ?? "")), JSON.stringify(ss));
  const v3 = voiceRow();
  check("3d steer counted a spoken turn without opening another turn", v3?.turns === 4 && framesOf("turn-start").length === 3,
    JSON.stringify({ voice: v3, starts: framesOf("turn-start").length }));

  console.log(`\n[live-surface-sweep] ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
} finally {
  try { ws?.close(); } catch { /* gone */ }
  stop();
  await sleep(150);
}

import "../../packages/shared/src/env-alias.mjs";
// 抢话回执（本次修复的服务端一半）：通话页的句子带 interrupt:true，服务端忙时先 cancel、再等
// 被取消的那一轮真的停（TURN_SETTLE_TIMEOUT_MS=15s）才起新回合。这段等待里**必须**回一帧
// `prompt-held`，否则页面的 8s 回执预算会在一次合法等待里到期，把马上要发的句子报成「未发送」，
// 诱使操作者重发（服务端只按 rowId 幂等，人工重发不带 rowId → 同一句话说两遍）。
//
// 这条用例只问两件事：
//   1. 忙的时候发一条 interrupt prompt → 收到 pid 相同的 `prompt-held`（不是靠 8s 静默去猜）；
//   2. 那段等待结束后，这条 prompt 真的起了回合（turn-start 带着同一个 pid）。
//
//   node scripts/qa/call-interrupt-held.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import WebSocket from "ws";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const PORT = Number(process.env.PORT ?? 8945);
const BASE = `http://127.0.0.1:${PORT}`;
const CDP = process.env.CDP ?? "http://127.0.0.1:9222"; // 只为与其它 QA 保持同一套环境变量
void CDP;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "held-data-"));
const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "held-home-"));
const log = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: true,
  env: { ...process.env, NODE_ENV: "development", HOME: emptyHome, HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: dataDir },
});
for (const s of [proc.stdout, proc.stderr]) s.on("data", (b) => log.push(String(b)));

function killGroup(pid) {
  try { process.kill(-pid, "SIGKILL"); return; } catch { /* not a group */ }
  try { proc.kill("SIGKILL"); } catch { /* gone */ }
}

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};
const waitFor = async (fn, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(120); }
  return null;
};

let ws;
try {
  const up = await waitFor(async () => (await fetch(`${BASE}/healthz`).catch(() => null))?.ok, 30_000);
  check("server is up", up);
  const token = fs.readFileSync(path.join(dataDir, "auth.token"), "utf8").trim();
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const api = async (p, init = {}) => {
    const r = await fetch(`${BASE}${p}`, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
    const t = await r.text();
    try { return { status: r.status, body: JSON.parse(t) }; } catch { return { status: r.status, body: t }; }
  };

  const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "held probe（自动删除）" }) });
  const sid = made.body?.id;
  check("a mock session exists", Boolean(sid), JSON.stringify(made.body).slice(0, 160));

  await api(`/api/sessions/${sid}/resume`, { method: "POST" });
  const ready = await waitFor(async () => { const b = (await api("/api/sessions")).body; const rows = Array.isArray(b) ? b : (b?.live ?? b?.sessions ?? []); return rows.some((s) => s.id === sid && s.status === "ready"); }, 25_000);
  check("the session is ready", ready);

  const frames = [];
  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { authorization: `Bearer ${token}` } });
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.on("message", (buf) => { try { frames.push(JSON.parse(String(buf))); } catch { /* ignore */ } });

  // 先把回合占住：mock 的 [slow] 每块 900ms，够我们在忙碌窗口里抢话。
  ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "[slow] 长回合探针：请慢慢说" }));
  const busy = await waitFor(() => frames.some((f) => f.t === "turn-start" && f.sessionId === sid), 15_000);
  check("the first (slow) turn started", busy);

  const pid = "p-held-probe-1";
  ws.send(JSON.stringify({ t: "prompt", sessionId: sid, text: "抢话探针", pid, interrupt: true }));

  const held = await waitFor(() => frames.find((f) => f.t === "prompt-held" && f.pid === pid), 8_000);
  check("an interrupting prompt gets a `prompt-held` receipt with its own pid (no 8s guess)", Boolean(held), JSON.stringify(held ?? null));

  const started = await waitFor(() => frames.find((f) => f.t === "turn-start" && f.pid === pid), 20_000);
  check("…and the interrupting turn really starts afterwards (held is not a dead end)", Boolean(started), JSON.stringify(started ?? null));

  // 收尾：让回合跑完再删，避免删除时正在写
  await waitFor(() => frames.some((f) => f.t === "turn-end" && f.sessionId === sid), 20_000);
  await api(`/api/sessions/${sid}`, { method: "DELETE" }).catch(() => {});
} catch (e) {
  fail++;
  console.log(`FAIL  harness error: ${e?.message ?? e}`);
  console.log(`SERVER_LOG_TAIL ${log.join("").slice(-800)}`);
} finally {
  try { ws?.close(); } catch { /* gone */ }
  killGroup(proc.pid);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(emptyHome, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

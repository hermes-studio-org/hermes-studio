import "../../packages/shared/src/env-alias.mjs";
// 第 2 件的一处竞态：操作者在「正在连接识别…」时点了停。
//
// 服务端到百炼的任务要先建链；那时用户按停，旧实现直接把 finish-task 发给一个还没 start 的任务，
// 厂商回 task-finished → started reject → 缓冲里的开头几句被整段丢掉，而这正是这次要救的那一段。
// 修法：start 之前只记「已请求停止」，等 started 后先回放缓冲、再 finish。
//
// 假上游 = 真厂商的形状：task-started 之前收到的音频忽略。
//   node scripts/qa/asr-stop-early.mjs   （npm run asr-stop-early）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import WebSocket, { WebSocketServer } from "ws";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const PORT = Number(process.env.PORT ?? 8954);
const UPSTREAM = Number(process.env.UPSTREAM_PORT ?? 8955);
const DELAY_MS = Number(process.env.PREROLL_DELAY_MS ?? 1200);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`); };
const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(50); } return null; };

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "stopearly-data-"));
const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "stopearly-home-"));
fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({
  voice: { provider: "dashscope", baseUrl: "https://dashscope.aliyuncs.com", apiKey: "test-key" },
}));

// ---- fake upstream: ignores audio until task-started, records the order of actions -------------
const accepted = [];
const actions = [];
let finishedAt = 0;
const upstream = new WebSocketServer({ port: UPSTREAM });
upstream.on("connection", (sock) => {
  let started = false;
  sock.on("message", (data, isBinary) => {
    if (!isBinary) {
      let cmd = {};
      try { cmd = JSON.parse(String(data)); } catch { /* ignore */ }
      const action = cmd?.header?.action;
      actions.push(action);
      if (action === "run-task") {
        setTimeout(() => {
          started = true;
          sock.send(JSON.stringify({ header: { event: "task-started", task_id: cmd.header.task_id } }));
        }, DELAY_MS);
      } else if (action === "finish-task") {
        finishedAt = Date.now();
        sock.send(JSON.stringify({ header: { event: "result-generated" }, payload: { output: { sentence: { text: "开头那句。", sentence_end: true } } } }));
        sock.send(JSON.stringify({ header: { event: "task-finished" }, payload: { usage: { characters: 5 } } }));
        setTimeout(() => sock.close(), 50);
      }
      return;
    }
    if (!started) return;
    accepted.push(Buffer.from(data)[0]);
  });
});

const log = [];
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: true,
  env: {
    ...process.env, NODE_ENV: "development", HOME: emptyHome, HERMES_STUDIO_DATA: dataDir,
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_ASR_WS_URL: `ws://127.0.0.1:${UPSTREAM}`,
  },
});
for (const s of [proc.stdout, proc.stderr]) s.on("data", (b) => log.push(String(b)));
const killGroup = () => { try { process.kill(-proc.pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch { /* gone */ } } };

const frame = (mark) => { const a = Buffer.alloc(3200); a[0] = mark; return a; };
let ws;
try {
  check("server is up", await waitFor(async () => (await fetch(`${BASE}/healthz`).catch(() => null))?.ok, 30_000));
  const token = fs.readFileSync(path.join(dataDir, "auth.token"), "utf8").trim();
  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/asr?sessionId=stop-early&token=${encodeURIComponent(token)}`);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const seen = [];
  ws.on("message", (d) => { try { seen.push(JSON.parse(String(d)).t); } catch { /* ignore */ } });

  ws.send(frame(1));
  ws.send(frame(2));
  // ...and the operator presses stop while the page still says 正在连接识别…
  ws.send(JSON.stringify({ t: "asr-stop" }));

  const finished = await waitFor(() => finishedAt > 0, 10_000);
  check("the task is still finalised (finish-task reaches the vendor)", Boolean(finished), JSON.stringify(actions));
  check("…but only AFTER it started, not before", JSON.stringify(actions).indexOf("run-task") < JSON.stringify(actions).indexOf("finish-task"), JSON.stringify(actions));
  check("the two opening frames are replayed into the started task", accepted.join(",") === "1,2", `accepted=${accepted.join(",")}`);
  check("the operator gets the final text, not an error", await waitFor(() => seen.includes("asr-final"), 8_000), seen.join(","));
  check("…and no asr-error was pushed", !seen.includes("asr-error"), seen.join(","));
  check("the log shows the replay happened", /\[asr\] ready .*replayed 2 frame\(s\)/.test(log.join("")), (log.join("").match(/\[asr\] ready[^\n]*/) ?? [""])[0]);
} catch (e) {
  fail++;
  console.log(`FAIL  harness error: ${e?.message ?? e}`);
  console.log(`SERVER_LOG_TAIL ${log.join("").slice(-800)}`);
} finally {
  try { ws?.close(); } catch { /* gone */ }
  upstream.close();
  killGroup();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(emptyHome, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

import "../../packages/shared/src/env-alias.mjs";
// 第 2 件（普通语音识别吞开头）：服务端 preroll 的红绿证据。
//
// 现象（另一个会话 A/B 实测）：浏览器一按下麦克风就发 PCM，而服务端到百炼识别任务要建链
// （0.25–0.5 s，网络差时几秒）。上游在 `task-started` 之前收到的音频被忽略，我们这侧的
// `dashscope.sendAudio` 对还没 OPEN 的 socket 也直接丢 —— 于是开口的头一两句静默消失。
//
// 这条用例把「百炼」换成本地假上游（HERMES_STUDIO_ASR_WS_URL），它像真上游一样：
//   · 收到 run-task 后延迟 900 ms 才发 task-started；
//   · task-started 之前收到的二进制音频一律忽略（这就是吃掉开头的那一段）。
// 然后像浏览器一样：socket 一开就发 3 帧（不同字节做顺序标记）、拿 asr-ready、再发第 4 帧。
//
// 断言：假上游「接受」的恰好是 4 帧，顺序 1,2,3,4，且一次都没被提前忽略；服务端日志里
// 有 `replayed 3 frame(s)`。旧代码这三帧会落在 started 之前被上游丢掉（accepted=0），因此
// 这条用例在未修复时是红的。
//
//   node scripts/qa/asr-preroll.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import WebSocket, { WebSocketServer } from "ws";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const PORT = Number(process.env.PORT ?? 8950);
const UPSTREAM = Number(process.env.UPSTREAM_PORT ?? 8951);
const DELAY_MS = Number(process.env.PREROLL_DELAY_MS ?? 900);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "preroll-data-"));
const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "preroll-home-"));
fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({
  voice: { provider: "dashscope", baseUrl: "https://dashscope.aliyuncs.com", apiKey: "test-key" },
}));

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};
const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(50); } return null; };

// ---- fake DashScope streaming ASR: drops audio until task-started, like the vendor -------------
const accepted = [];
let ignoredFrames = 0;
let startedSentAt = 0;
const upstream = new WebSocketServer({ port: UPSTREAM });
upstream.on("connection", (sock) => {
  let started = false;
  sock.on("message", (data, isBinary) => {
    if (!isBinary) {
      let cmd = {};
      try { cmd = JSON.parse(String(data)); } catch { /* ignore */ }
      const action = cmd?.header?.action;
      if (action === "run-task") {
        setTimeout(() => {
          started = true;
          startedSentAt = Date.now();
          sock.send(JSON.stringify({ header: { event: "task-started", task_id: cmd.header.task_id } }));
        }, DELAY_MS);
      } else if (action === "finish-task") {
        sock.send(JSON.stringify({ header: { event: "result-generated" }, payload: { output: { sentence: { text: "测试结束。", sentence_end: true } } } }));
        sock.send(JSON.stringify({ header: { event: "task-finished" }, payload: { usage: { characters: 5 } } }));
        setTimeout(() => sock.close(), 50);
      }
      return;
    }
    const buf = Buffer.from(data);
    if (!started) { ignoredFrames += 1; return; }
    accepted.push({ at: Date.now(), len: buf.length, mark: buf[0] });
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
const killGroup = (pid) => { try { process.kill(-pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch { /* gone */ } } };

const frame = (mark, len = 3200) => { const a = Buffer.alloc(len); a[0] = mark; return a; };
let ws;
try {
  check("server is up", await waitFor(async () => (await fetch(`${BASE}/healthz`).catch(() => null))?.ok, 30_000));
  const token = fs.readFileSync(path.join(dataDir, "auth.token"), "utf8").trim();

  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/asr?sessionId=preroll-probe&token=${encodeURIComponent(token)}`);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  // 像浏览器一样：socket 一开就发，不等 asr-ready。
  ws.send(frame(1));
  ws.send(frame(2));
  ws.send(frame(3));

  const ready = await waitFor(() => log.join("").includes("[asr] ready session=preroll-probe"), 15_000);
  check("the studio announced asr-ready", Boolean(ready), log.join("").slice(-400));

  // 回放必须发生在 started 之后（早于 started 的帧正是被上游吃掉的那些）。
  check("the fake upstream accepted all 3 opening frames", accepted.length === 3, `accepted=${accepted.length} ignored=${ignoredFrames}`);
  check("…in order, byte markers 1,2,3", accepted.map((f) => f.mark).join(",") === "1,2,3", accepted.map((f) => f.mark).join(","));
  check("…and NONE were sent before task-started (nothing to ignore)", ignoredFrames === 0, `ignored=${ignoredFrames}`);
  check("…every accepted frame arrived after task-started", accepted.every((f) => f.at >= startedSentAt), JSON.stringify({ startedSentAt, at: accepted.map((f) => f.at) }));
  check("the server log reports the replay", /\[asr\] ready .*replayed 3 frame\(s\)\/9600B/.test(log.join("")), (log.join("").match(/\[asr\] ready[^\n]*/) ?? [""])[0]);

  // 就绪后的帧走直播，不再进缓冲。
  ws.send(frame(4));
  const live = await waitFor(() => accepted.length === 4, 5_000);
  check("a frame after ready goes straight through", Boolean(live), `accepted=${accepted.length}`);
  check("…with the right marker", accepted[3]?.mark === 4, String(accepted[3]?.mark));

  // finish-task 的 final 能回到浏览器
  const finals = [];
  ws.on("message", (d) => { try { const m = JSON.parse(String(d)); if (m.t === "asr-final") finals.push(m.text); } catch { /* ignore */ } });
  ws.send(JSON.stringify({ t: "asr-stop" }));
  check("the final sentence comes back", Boolean(await waitFor(() => finals.length > 0, 8_000)), JSON.stringify(finals));
} catch (e) {
  fail++;
  console.log(`FAIL  harness error: ${e?.message ?? e}`);
  console.log(`SERVER_LOG_TAIL ${log.join("").slice(-800)}`);
} finally {
  try { ws?.close(); } catch { /* gone */ }
  upstream.close();
  killGroup(proc.pid);
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(emptyHome, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

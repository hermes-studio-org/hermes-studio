// Main Bot 预设 AGENTS.md 的升级链与 CLI 只读命令（0.47.0）。
// 自给自足：临时数据目录 + mock agent + 随机端口，不碰 live/网关。
//   npx tsx scripts/qa/main-bot-preset.mts
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer as createTcp } from "node:net";
import {
  MAIN_BOT_AGENTS_MD,
  MAIN_BOT_AGENTS_MD_V1,
  MAIN_BOT_AGENTS_MD_V2,
  MAIN_BOT_AGENTS_MD_V3,
  MAIN_BOT_PRESET_VERSION,
  MAIN_BOT_PRESET_DATE,
} from "../../packages/server/src/acp/session-manager.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const freePort = () => new Promise((res, rej) => {
  const s = createTcp();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});

const PORT = await freePort();
const dataDir = mkdtempSync(path.join(tmpdir(), "hs-mainbot-preset-"));
const emptyHome = mkdtempSync(path.join(tmpdir(), "hs-mainbot-preset-home-"));
const BASE = `http://127.0.0.1:${PORT}`;
const brief = path.join(dataDir, "main-bot", "AGENTS.md");
let log = "";
let proc = null;

const boot = async () => {
  log = "";
  proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
    detached: true, cwd: ROOT,
    env: {
      ...process.env, NODE_ENV: "development", HOME: emptyHome,
      HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: dataDir,
      MOCK_SLOW_MS: "30",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => { log += String(d); });
  proc.stderr.on("data", (d) => { log += String(d); });
  for (let i = 0; i < 160 && !log.includes(`:${PORT}`); i++) await sleep(150);
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* booting */ }
    await sleep(250);
  }
  throw new Error(`server did not boot: ${log.slice(-1500)}`);
};
const stopServer = async () => {
  try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ }
  for (let i = 0; i < 60; i++) {
    try { await fetch(`${BASE}/healthz`); await sleep(150); } catch { return; }
  }
};
process.on("exit", () => { try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ } });

const machineToken = () => existsSync(path.join(dataDir, "auth.token")) ? readFileSync(path.join(dataDir, "auth.token"), "utf8").trim() : "";
const api = async (p, init = {}) => {
  const token = machineToken();
  const res = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const writeBrief = (text) => writeFileSync(brief, text, "utf8");
const readBrief = () => existsSync(brief) ? readFileSync(brief, "utf8") : null;
const postMainBot = () => api("/api/main-bot", { method: "POST" });

const cli = (args) => {
  const env = { ...process.env, HOME: emptyHome, HERMES_STUDIO_DATA: dataDir, HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_ENDPOINT: BASE };
  for (const k of [
    "HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE",
    "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_ENDPOINT",
  ]) delete env[k];
  return spawnSync(process.execPath, [path.join(ROOT, "bin/cli.mjs"), ...args], {
    cwd: ROOT, env, encoding: "utf8", timeout: 30000,
  });
};

await boot();

// 把 hermes 后端临时指向 mock，避免真起一个 agent 进程。
{
  const { body: rows } = await api("/api/backends");
  const hermes = (rows ?? []).find((r) => r.id === "hermes");
  check("内置 hermes 后端存在", Boolean(hermes));
  const row = {
    ...hermes, cmd: process.execPath, args: [path.join(ROOT, "packages/server/mock/agent.mjs")],
    home: null, env: [], profile: null, cwd: null,
  };
  const { status } = await api("/api/backends/hermes", { method: "PUT", body: JSON.stringify(row) });
  check("hermes 行临时改到 mock", status === 200 || status === 204, `HTTP ${status}`);
}

// ---- ① 升级链：V1 / V2 都升，用户改过的一个字节不动 ----------------------------------
await postMainBot();
check("新装落到当前预设", readBrief() === MAIN_BOT_AGENTS_MD, `${(readBrief() ?? "").length} 字符`);

writeBrief(`${MAIN_BOT_AGENTS_MD}\n\n我改过一行。\n`);
await postMainBot();
check("用户改过的文件一个字节都不动", readBrief() === `${MAIN_BOT_AGENTS_MD}\n\n我改过一行。\n`);

check("V2 与现行旧版不同（旧版真的留了一份）", MAIN_BOT_AGENTS_MD_V2 !== MAIN_BOT_AGENTS_MD
  && /## 你能做什么/.test(MAIN_BOT_AGENTS_MD_V2));

check("V3 是 0.47.0 的完整旧稿（不是新稿的片段）", MAIN_BOT_AGENTS_MD_V3 !== MAIN_BOT_AGENTS_MD
  && /## 你是什么位置/.test(MAIN_BOT_AGENTS_MD_V3)
  && /## 工作空间/.test(MAIN_BOT_AGENTS_MD)
  && /references\/workspace\.md/.test(MAIN_BOT_AGENTS_MD));

writeBrief(MAIN_BOT_AGENTS_MD_V1);
await postMainBot();
check("精确等于 V1 → 升到新预设", readBrief() === MAIN_BOT_AGENTS_MD);

writeBrief(MAIN_BOT_AGENTS_MD_V2);
await postMainBot();
check("精确等于 V2 → 升到新预设", readBrief() === MAIN_BOT_AGENTS_MD);

writeBrief(MAIN_BOT_AGENTS_MD_V3);
await postMainBot();
check("精确等于 V3 → 升到新预设", readBrief() === MAIN_BOT_AGENTS_MD);

// ---- ② CLI：main-bot preset / --diff ---------------------------------------------------
const full = cli(["main-bot", "preset"]);
const expectedFull = `# Hermes Studio 官方 Main Bot 预设\n# 版本: ${MAIN_BOT_PRESET_VERSION}\n# 日期: ${MAIN_BOT_PRESET_DATE}\n\n${MAIN_BOT_AGENTS_MD}`;
check("preset 输出全文且头部带版本号与日期", full.status === 0 && full.stdout === expectedFull,
  `rc=${full.status} head=${JSON.stringify(full.stdout.slice(0, 90))}`);

const same = cli(["main-bot", "preset", "--diff"]);
check("文件=官方版时 --diff 输出为空", same.status === 0 && same.stdout === "", `rc=${same.status} out=${JSON.stringify(same.stdout.slice(0, 80))}`);

writeBrief(`${MAIN_BOT_AGENTS_MD}\n我改过一行。\n`);
const changed = cli(["main-bot", "preset", "--diff"]);
check("--diff 输出标准 unified diff 头与改动行", changed.status === 0
  && changed.stdout.includes("--- ") && changed.stdout.includes("+++ ")
  && changed.stdout.includes("@@ -") && changed.stdout.includes("-我改过一行。"),
  `rc=${changed.status} out=${JSON.stringify(changed.stdout.slice(0, 400))}`);

rmSync(brief);
const missing = cli(["main-bot", "preset", "--diff"]);
check("文件不存在时给人话提示而不是堆栈", missing.status === 0 && missing.stdout === ""
  && /尚未创建/.test(missing.stderr), `rc=${missing.status} err=${JSON.stringify(missing.stderr.slice(0, 120))}`);

const refusesWrite = cli(["main-bot", "preset", "--write"]);
check("没有 --write 这种覆盖入口", refusesWrite.status !== 0 && /unknown flag|--write/.test(refusesWrite.stderr + refusesWrite.stdout));

const caps = cli(["capabilities"]);
const capBody = JSON.parse(caps.stdout || "{}");
check("capabilities 自述新命令", (capBody.data?.commands ?? []).some((c) => c.name === "main-bot preset"),
  String((capBody.data?.commands ?? []).length));

await stopServer();
console.log(`\nmain-bot-preset: ${pass}/${pass + fail} assertions passed`);
process.exit(fail ? 1 : 0);

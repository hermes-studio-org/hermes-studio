// 回归：模型切换不能被下一次冷 resume 用陈旧 configOptions 快照切回去。
//
// 现场（2026-12-18，live 会话 4acf0afd）：操作者把模型切到 deepseek 后，hermes 侧确实换了；
// 但 Studio 行里的 configOptions[model].currentValue 仍是旧值（setModel 只更新 models，
// 没刷新 configOptions）。下一次冷 resume 时，resume 把「行 configOptions 当作操作者选择」
// 覆盖回来并逐个 set_config_option 重放，`model` 这一项在 Hermes 上直接走 set_session_model
// —— 于是刚切好的模型被快照里的旧值悄悄切回去，而 models.currentModelId 还显示新值。
//
// 判据全部走 HTTP + 会话行/模拟 agent 自己的状态文件，不碰 UI：
//   · live 切换后 models.currentModelId 与 configOptions[model].currentValue 必须一致
//   · 服务重启后（冷槽 + 陈旧快照）resume，agent 自己恢复的模型必须保留
//   · resume 不得向 agent 发 set_config_option("model")
//
//   node scripts/qa/model-resume-replay.mjs
import { spawn } from "node:child_process";
import { createServer as createTcp } from "node:net";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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
const dataDir = mkdtempSync(path.join(tmpdir(), "agentus-model-replay-"));
const emptyHome = mkdtempSync(path.join(tmpdir(), "agentus-model-replay-home-"));
const stateFile = path.join(dataDir, "mock-model-state.json");
const logFile = path.join(dataDir, "mock-config.log");
const dbFile = path.join(dataDir, "hermes-studio.sqlite");
writeFileSync(stateFile, "{}");
writeFileSync(logFile, "");

const BASE = `http://127.0.0.1:${PORT}`;
let proc = null;
let log = "";
const boot = async () => {
  log = "";
  proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
    detached: true,
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "development", HOME: emptyHome, HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: dataDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => { log += String(d); });
  proc.stderr.on("data", (d) => { log += String(d); });
  for (let i = 0; i < 120 && !log.includes(`0.0.0.0:${PORT}`); i++) await sleep(150);
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* booting */ } await sleep(250); }
  throw new Error(`server did not become healthy on ${PORT}`);
};
const shutdown = async () => {
  if (!proc) return;
  try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ }
  for (let i = 0; i < 60; i++) { try { await fetch(`${BASE}/healthz`); await sleep(100); } catch { return; } }
};
const token = () => readFileSync(path.join(dataDir, "auth.token"), "utf8").trim();
const api = async (p, opts = {}) => {
  const r = await fetch(`${BASE}${p}`, {
    ...opts,
    headers: { authorization: `Bearer ${token()}`, ...(opts.body ? { "content-type": "application/json" } : {}), ...(opts.headers ?? {}) },
  });
  const text = await r.text();
  return { status: r.status, text, json: () => (text ? JSON.parse(text) : null) };
};

const BACKEND = {
  id: "qa-model-replay", label: "QA model replay", kind: "mock",
  cmd: process.execPath, args: path.join(ROOT, "packages/server/mock/agent.mjs"),
  env: {
    MOCK_MODEL_OPTION: "1",
    MOCK_MODEL_STATE_FILE: stateFile,
    MOCK_CONFIG_LOG: logFile,
  },
  home: "", profile: "",
  notes: "smoke: a cold resume must not replay a stale model config snapshot",
};

const infoOf = async (sid) => (await api(`/api/sessions/${sid}/detail`)).json();
const modelOpt = (info) => (info?.configOptions ?? []).find((o) => o.id === "model");
const waitStatus = async (sid, want, tries = 120) => {
  let info = null;
  for (let i = 0; i < tries; i++) {
    info = await infoOf(sid);
    if (info?.status === want) return info;
    await sleep(250);
  }
  return info;
};
const configLines = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean);
const agentModel = (acpId) => JSON.parse(readFileSync(stateFile, "utf8"))[acpId] ?? null;

try {
  await boot();

  const createdBe = await api("/api/backends", { method: "POST", body: JSON.stringify(BACKEND) });
  if (createdBe.status === 409) await api(`/api/backends/${BACKEND.id}`, { method: "PATCH", body: JSON.stringify(BACKEND) });

  const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: BACKEND.id, cwd: "/tmp" }) });
  if (created.status !== 200 && created.status !== 201) console.log("create said:", created.status, created.text.slice(0, 200));
  const sid = created.json()?.id;
  check("a mock session came up", Boolean(sid), sid);

  const start = await waitStatus(sid, "ready");
  const acpId = start?.acpSessionId;
  check("the backend advertises the model config option (Hermes shape)",
    Boolean(modelOpt(start)) && start.status === "ready",
    `status=${start?.status} option=${JSON.stringify(modelOpt(start)?.currentValue)}`);
  check("it starts on the mock default model",
    start?.models?.currentModelId === "mock:fast" && modelOpt(start)?.currentValue === "mock:fast",
    `models=${start?.models?.currentModelId} option=${modelOpt(start)?.currentValue}`);

  // ---- 1. live 切换：两个来源必须一起走（旧代码只更新 models，configOptions 留在旧值）
  const sw = await api(`/api/sessions/${sid}/model`, { method: "POST", body: JSON.stringify({ modelId: "mock:deep" }) });
  check("switching the model succeeds", sw.status === 200, `${sw.status} ${sw.text.slice(0, 90)}`);
  const afterSwitch = await infoOf(sid);
  check("models.currentModelId follows the switch",
    afterSwitch?.models?.currentModelId === "mock:deep", String(afterSwitch?.models?.currentModelId));
  check("configOptions[model].currentValue follows the switch (no twin state)",
    modelOpt(afterSwitch)?.currentValue === "mock:deep", String(modelOpt(afterSwitch)?.currentValue));
  check("the agent itself switched (owner-persisted mock:deep)",
    agentModel(acpId) === "mock:deep", String(agentModel(acpId)));

  // ---- 2. 服务重启 → 冷槽 + 陈旧 configOptions 快照；resume 必须听 agent 自己的
  await shutdown();
  check("the scratch store exists after shutdown", existsSync(dbFile), dbFile);
  {
    const db = new DatabaseSync(dbFile);
    const row = db.prepare("select config_options from sessions where id=?").get(sid);
    const opts = JSON.parse(row?.config_options || "[]");
    for (const o of opts) if (o.id === "model") o.currentValue = "mock:vision"; // 旧版 Studio 留下的陈旧快照
    db.prepare("update sessions set config_options=? where id=?").run(JSON.stringify(opts), sid);
    db.close();
  }
  writeFileSync(logFile, "");
  await boot();

  const cold = await infoOf(sid);
  check("after a server restart the slot is cold and the row still carries the stale snapshot",
    cold?.status !== "ready" && modelOpt(cold)?.currentValue === "mock:vision",
    `status=${cold?.status} option=${modelOpt(cold)?.currentValue}`);

  const resumed = await api(`/api/sessions/${sid}/resume`, { method: "POST" });
  check("the cold slot resumes", resumed.status === 200, `${resumed.status} ${resumed.text.slice(0, 90)}`);
  const afterResume = await waitStatus(sid, "ready");
  await sleep(400);
  check("the agent keeps its own model (mock:deep) — stale snapshot NOT replayed",
    agentModel(acpId) === "mock:deep", String(agentModel(acpId)));
  check("models.currentModelId reads the runtime model",
    afterResume?.models?.currentModelId === "mock:deep", String(afterResume?.models?.currentModelId));
  check("the model config option agrees with the runtime after resume",
    modelOpt(afterResume)?.currentValue === "mock:deep", String(modelOpt(afterResume)?.currentValue));
  check("resume did not send set_config_option(\"model\")",
    !configLines().some((l) => l.startsWith("model=")), JSON.stringify(configLines()));

  await api(`/api/sessions/${sid}`, { method: "DELETE" }).catch(() => {});
  await api(`/api/backends/${BACKEND.id}`, { method: "DELETE" }).catch(() => {});
} catch (e) {
  console.log("THREW:", e);
  if (log) console.log("---- server log tail ----\n" + log.split("\n").slice(-15).join("\n"));
  fail++;
} finally {
  await shutdown();
}
console.log(`\n${pass} passed / ${fail} failed`);
process.exit(fail ? 1 : 0);

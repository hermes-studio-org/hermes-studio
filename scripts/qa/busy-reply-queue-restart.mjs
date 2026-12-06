// 0.44.3「忙目标排队派活」重启恢复对抗用例（审查 MAJOR-2）。
//
// 旧设计：排队消息只在内存，SIGKILL 后进程没了、DB 的登记还在 → 重启后目标一闲就投「跑完了」，
// 但消息从未投递 —— 假完成 + 消息丢失。修法：消息持久化到 queued_dispatches，重启后按 reply_id
// 恢复队列、唤醒目标、投递并回推。
//
// 用例：
//   1. 忙目标排队派活（200 queued，登记 queued、消息落 DB）；
//   2. SIGKILL（内存队列没了，只有 DB 真相源）；
//   3. 重启 → 消息从 DB 恢复 → 目标空下来后投递 → A 收到【完成回推】，不是假完成。
//
// Run: node scripts/qa/busy-reply-queue-restart.mjs
import { execFileSync, spawn } from "node:child_process";
import { createServer as createTcp } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-qrestart-"));
const TIMING = {
  HERMES_STUDIO_REPLY_QUIET_MS: "500",
  HERMES_STUDIO_COMPLETION_GRACE_MS: "1000",
  HERMES_STUDIO_REPLY_NEUTRAL_MS: "60000",
  HERMES_STUDIO_REPLY_HARD_MS: "120000",
};
let proc, log;
const BASE = `http://127.0.0.1:${PORT}`;
const token = () => readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const start = async () => {
  log = "";
  proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
    detached: true, cwd: ROOT,
    env: { ...process.env, NODE_ENV: "development", HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA, ...TIMING },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => { log += String(d); });
  proc.stderr.on("data", (d) => { log += String(d); });
  for (let i = 0; i < 120 && !log.includes(`0.0.0.0:${PORT}`); i += 1) await sleep(150);
};
const killHard = () => { try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ } };
const api = async (p, init = {}) => {
  const r = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  const t = await r.text();
  return { status: r.status, body: t ? JSON.parse(t) : null };
};
const cli = (env, args) => {
  try {
    const out = execFileSync(process.execPath, [BIN, ...args], {
      cwd: ROOT, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, doc: JSON.parse(out) };
  } catch (e) {
    const o = String(e.stdout ?? "");
    return { code: e.status ?? -1, doc: o ? JSON.parse(o) : null };
  }
};
const identityOf = (pid) => {
  const env = execFileSync("ps", ["eww", "-p", String(pid)], { encoding: "utf8" });
  const f = {};
  for (const kv of env.split(/\s+/)) {
    const at = kv.indexOf("=");
    if (at > 0 && kv.startsWith("HERMES_STUDIO_COCKPIT_")) f[kv.slice(0, at)] = kv.slice(at + 1);
  }
  return f;
};
const mkSession = async (title) => {
  const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title }) });
  const id = made.body?.id;
  if (!id) throw new Error(`could not create ${title}: ${JSON.stringify(made.body)}`);
  for (let i = 0; i < 80; i += 1) {
    const row = ((await api("/api/sessions")).body?.live ?? []).find((s) => s.id === id);
    if (row?.status === "ready" && row.pid) return row;
    await sleep(300);
  }
  throw new Error(`${title} never ready`);
};
const messages = async (id) => (await api(`/api/cockpit/messages?id=${id}&tail=100`)).body?.messages ?? [];
const textOf = (m) => String(m?.payload ?? m?.text ?? m?.content ?? "");
const noticesFor = async (id, brief) => [...new Set((await messages(id)).map(textOf).filter((t) => t.startsWith("【完成回推】") && t.includes(brief)))];
const waitNotice = async (id, brief, ms, predicate) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const hit = (await noticesFor(id, brief)).find((t) => !predicate || predicate(t));
    if (hit) return hit;
    await sleep(150);
  }
  return null;
};
const waitFor = async (fn, ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { const v = await fn(); if (v) return v; await sleep(150); }
  return null;
};
const rowsApi = async () => (await api("/api/cockpit/replies?all=1")).body?.replies ?? [];

try {
  await start();
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });
  const A = await mkSession("总管A_qrestart");
  const asA = identityOf(A.pid);
  check("fixture: dispatcher ready", Boolean(asA.HERMES_STUDIO_COCKPIT_SESSION), JSON.stringify(Object.keys(asA)));

  // B 忙 30s（远超测试窗口），保证排队派活在 SIGKILL 前一直没被投递。
  const B = await mkSession("目标B_qrestart");
  await cli(asA, ["session", "send", B.id, "[hold:30000] 占住它"]);
  await sleep(300);
  const brief = `重启恢复派活-${Date.now()}`;
  const brief2 = `重启恢复派活二-${Date.now()}`;
  const queued = cli(asA, ["session", "send", B.id, `重启后要送达的活 ${brief}`, "--reply-on-done"]);
  check("1. 忙目标排队派活被接受", queued.code === 0 && queued.doc?.data?.queued === true,
    JSON.stringify(queued.doc?.data ?? queued.doc?.error).slice(0, 180));
  // 复审 blocker：同一忙目标再排一条——重启恢复时两条都必须送达，不能只投第一条。
  const queued2 = cli(asA, ["session", "send", B.id, `重启后要送达的第二条活 ${brief2}`, "--reply-on-done"]);
  check("1b. 第二条忙目标派活也被排队", queued2.code === 0 && queued2.doc?.data?.queued === true,
    JSON.stringify(queued2.doc?.data ?? queued2.doc?.error).slice(0, 180));
  // 登记与载荷都在 DB
  const before = (await rowsApi()).find((r) => String(r.brief).includes(brief));
  check("2. 重启前登记已在 DB（state=queued）", Boolean(before) && before.state === "queued", JSON.stringify(before));

  // SIGKILL：内存队列消失，只有 DB 真相源。
  killHard();
  await sleep(400);
  await start();
  check("3. 重启后服务起来了", (await api("/api/sessions")).status === 200);

  // 消息从 DB 恢复 → 目标空下来后投递 → B 的 transcript 有那条活。
  const delivered = await waitFor(async () => (await messages(B.id)).some((m) => textOf(m).includes(brief)), 12000);
  check("4. 重启后消息从 DB 恢复并投递（没丢）", Boolean(delivered), String(delivered).slice(0, 160));
  // 复审 blocker：第二条也必须送达（旧代码并发 prompt 抢话筒会丢掉第二条）。
  const delivered2 = await waitFor(async () => (await messages(B.id)).some((m) => textOf(m).includes(brief2)), 8000);
  check("4b. 第二条派活也送达（多条重启恢复不丢消息）", Boolean(delivered2), String(delivered2).slice(0, 160));

  // A 收到【完成回推】，且是"跑完了"——不是假完成（消息确实投了、目标确实跑了那轮）。
  // 重启后 token 轮换，CLI 身份不可靠；用 Bearer API 读 A 的消息。
  const notice = await waitNotice(A.id, brief, 8000, (t) => /跑完了/.test(t));
  check("5. 重启后投递那轮照常回推「跑完了」（不是假完成）", Boolean(notice), String(notice).slice(0, 180));
  const notice2 = await waitNotice(A.id, brief2, 12000, (t) => /跑完了/.test(t));
  check("5b. 第二条派活也回推（不是假失败）", Boolean(notice2) && !/没送进去/.test(notice2 ?? ""), String(notice2).slice(0, 180));

} finally {
  try { process.kill(-proc.pid, "SIGTERM"); } catch { /* gone */ }
  try { rmSync(DATA, { recursive: true, force: true }); } catch { /* gone */ }
}
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} ok, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

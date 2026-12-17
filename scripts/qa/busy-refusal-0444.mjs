// 0.44.4 issue #131「忙目标只留拒收 + 显式 --interrupt」红绿 + 变异脚本。
//
// 0.44.3 引入的隐式排队整体撤回：忙目标带 --reply-on-done 不再排队，一律 409 target_busy。
// 只有 --interrupt 才能插话（走原来的 cancel→等停→起新回合，行为不变）。
//
// 用例：
//   1. 忙 + 普通 send → 409 target_busy、queued:false、registered:false、无回推登记、库无残留行；
//   2. 忙 + --reply-on-done → 同样 409（锁死 issue #131：绝不允许 200/queued）；
//   3. 忙 + --interrupt → 旧回合被取消、新回合起来（delivered/interrupted）；
//   4. 宽限窗由 idle-grace-gap.mjs 守卫（本脚本不重复）。
//
// Run:  node scripts/qa/busy-refusal-0444.mjs
// 变异：把 index.ts 忙分支改回隐式排队（queueDispatch + 200 queued）→ 用例 1/2 的 409 断言转红。
import { execFileSync, spawn } from "node:child_process";
import { createServer as createTcp } from "node:net";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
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
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-busy-refusal-0444-"));
const TIMING = {
  HERMES_STUDIO_REPLY_QUIET_MS: "500",
  HERMES_STUDIO_COMPLETION_GRACE_MS: "1500",
  HERMES_STUDIO_REPLY_NEUTRAL_MS: "60000",
  HERMES_STUDIO_REPLY_HARD_MS: "120000",
};
const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
  detached: true, cwd: ROOT,
  env: { ...process.env, NODE_ENV: "development", HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA, ...TIMING },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += String(d); });
proc.stderr.on("data", (d) => { log += String(d); });
const BASE = `http://127.0.0.1:${PORT}`;
for (let i = 0; i < 120 && !log.includes(`0.0.0.0:${PORT}`); i += 1) await sleep(150);
const token = () => readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const api = async (p, init = {}) => {
  const r = await fetch(`${BASE}${p}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) } });
  const t = await r.text();
  return { status: r.status, body: t ? JSON.parse(t) : null };
};
const cli = (env, args) => {
  try { const o = execFileSync(process.execPath, [BIN, ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); return { code: 0, doc: JSON.parse(o), stderr: "" }; }
  catch (e) { const o = String(e.stdout ?? ""); return { code: e.status ?? -1, doc: o ? JSON.parse(o) : null, stderr: String(e.stderr ?? "") }; }
};
const identityOf = (pid) => {
  const env = execFileSync("ps", ["eww", "-p", String(pid)], { encoding: "utf8" });
  const f = {};
  for (const kv of env.split(/\s+/)) { const a = kv.indexOf("="); if (a > 0 && kv.startsWith("HERMES_STUDIO_COCKPIT_")) f[kv.slice(0, a)] = kv.slice(a + 1); }
  return f;
};
// 用 A 的 token 直接打 send，拿完整错误体（CLI 的 fail() 会剥掉 queued/registered 之外的字段）。
const sendAs = async (I, to, message, flags = {}) => {
  const r = await fetch(`${BASE}/api/cockpit/send`, { method: "POST", headers: { "content-type": "application/json", "x-hermes-studio-cockpit-token": I.HERMES_STUDIO_COCKPIT_TOKEN },
    body: JSON.stringify({ to, message, ...(flags.replyOnDone ? { replyOnDone: true } : {}), ...(flags.steer ? { steer: true } : {}) }) });
  const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null };
};
const mkSession = async (title) => {
  const m = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title }) });
  const id = m.body?.id;
  for (let i = 0; i < 80; i += 1) { const row = ((await api("/api/sessions")).body?.live ?? []).find((s) => s.id === id); if (row?.status === "ready" && row.pid) return row; await sleep(300); }
  throw new Error(`${title} not ready`);
};
const messages = async (id) => (await api(`/api/cockpit/messages?id=${id}&tail=120`)).body?.messages ?? [];
const textOf = (m) => String(m?.payload ?? m?.text ?? m?.content ?? "");
const waitFor = async (fn, ms) => { const dl = Date.now() + ms; while (Date.now() < dl) { const v = await fn(); if (v) return v; await sleep(100); } return null; };
const replyRows = async () => {
  const listed = cli(asA, ["session", "replies", "list"]);
  return listed.doc?.data?.replies ?? [];
};
// 库里是否有 queued_dispatches 表 / 任何残留行。0.44.4 迁移应 DROP 该表。
const sqliteFiles = () => readdirSync(DATA).filter((f) => f.endsWith(".sqlite") || f.endsWith(".db"));
let asA;

try {
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });
  const A = await mkSession("总管A_refusal");
  asA = identityOf(A.pid);
  check("fixture: dispatcher ready", Boolean(asA.HERMES_STUDIO_COCKPIT_SESSION && asA.HERMES_STUDIO_COCKPIT_TOKEN));

  // 迁移守卫：queued_dispatches 表不存在（用 node:sqlite 只读探一下表清单）。
  const { DatabaseSync } = await import("node:sqlite");
  const dbFile = path.join(DATA, sqliteFiles()[0]);
  const ro = new DatabaseSync(dbFile, { readOnly: true });
  const tables = ro.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name);
  ro.close();
  check("0 queued_dispatches 死表已 DROP", !tables.includes("queued_dispatches"), `tables=${tables.join(",")}`);

  // 让 B 忙：一条 [hold:6000]。
  const B = await mkSession("目标B_busy");
  const holdBrief = `占位长活-${Date.now()}`;
  cli(asA, ["session", "send", B.id, `[hold:6000] ${holdBrief}`]);
  await sleep(300);

  // ---- 1. 忙 + 普通 send → 409 target_busy ----------------------------------------------
  const r0 = (await replyRows()).length;
  const plainBrief = `应拒普通-${Date.now()}`;
  const plain = await sendAs(asA, B.id, `[echo] ${plainBrief}`);
  // 变异：把忙分支改回 queueDispatch + 200 queued → 下面三条转红。
  check("1a 忙+普通 send → 409", plain.status === 409, JSON.stringify(plain));
  check("1b 错误体 code=target_busy / queued:false / registered:false",
    plain.body?.code === "target_busy" && plain.body?.error === "target_busy" &&
    plain.body?.queued === false && plain.body?.registered === false, JSON.stringify(plain.body));
  check("1c 文案指路 --steer / 稍后重发",
    /--steer/.test(String(plain.body?.message)) && /重发/.test(String(plain.body?.message)), String(plain.body?.message));
  check("1d 无回推登记新增", (await replyRows()).length === r0, `before=${r0} after=${(await replyRows()).length}`);
  check("1e 消息未投递到 B", !(await messages(B.id)).some((m) => textOf(m).includes(plainBrief)));

  // ---- 2. 忙 + --reply-on-done → 同样 409，绝不允许 200/queued（issue #131 锁死）----------
  const busyBrief = `应拒reply-${Date.now()}`;
  const withReply = await sendAs(asA, B.id, `[echo] ${busyBrief}`, { replyOnDone: true });
  check("2a 忙+reply-on-done → 409（不是 200/queued）",
    withReply.status === 409 && withReply.body?.code === "target_busy", JSON.stringify(withReply));
  check("2b 同样 queued:false / registered:false",
    withReply.body?.queued === false && withReply.body?.registered === false, JSON.stringify(withReply.body));
  check("2c 无回推登记新增", (await replyRows()).length === r0, `before=${r0} after=${(await replyRows()).length}`);
  // 等到 B 的 hold 结束后再确认：被拒收消息绝不会在目标转闲时被补投。
  await sleep(6200);
  check("2d 目标转闲后被拒消息仍未出现",
    !(await messages(B.id)).some((m) => textOf(m).includes(busyBrief)) &&
    !(await messages(B.id)).some((m) => textOf(m).includes(plainBrief)));

  // ---- 3. 忙 + --interrupt → 旧回合取消、新回合起来 -------------------------------------
  cli(asA, ["session", "send", B.id, "[hold:5000] 第二个长活"]);
  await sleep(300);
  const interruptBrief = `插话-${Date.now()}`;
  const interrupted = await sendAs(asA, B.id, `[echo] ${interruptBrief}`, { steer: true });
  // mock 后端没有 Hermes 网关的 `/steer`：走的是旧取消重开兜底，回执 interrupted:true；
  // 真网关（gatewayOwned）才回 steered:true —— 两者都算「忙时插话被接受」。
  check("3a 忙+--steer → 202/200 delivered（不是 409）",
    (interrupted.status === 200 || interrupted.status === 202) && interrupted.body?.delivered === true
      && (interrupted.body?.steered === true || interrupted.body?.interrupted === true),
    JSON.stringify(interrupted));
  const started = await waitFor(async () => (await messages(B.id)).some((m) => textOf(m).includes(interruptBrief)), 6000);
  check("3b 新回合真的起来（插话消息进了 transcript）", Boolean(started), String(started).slice(0, 160));

} finally {
  try { process.kill(-proc.pid, "SIGTERM"); } catch { /* gone */ }
  try { rmSync(DATA, { recursive: true, force: true }); } catch { /* gone */ }
}
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} ok, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

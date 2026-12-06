// 0.39.0: reply-on-done 持久化 —— 重启恢复 / 过期清理 / reply-N 续号 / cancelled 保留 / 终态不重投。
// 用 SIGKILL 杀进程（不是优雅退出）来模拟崩溃，验证 DB 是真相源、内存 map 可丢。
// Run: node scripts/qa/reply-on-done-v2-restart.mjs
import { execFileSync, spawn } from "node:child_process";
import { createServer as createTcp } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const BIN = path.join(ROOT, "bin/hermes-studio.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (n, ok, d = "") => { if (ok) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.error(`  FAIL ${n}${d ? ` — ${d}` : ""}`); } };
const freePort = () => new Promise((res, rej) => { const s = createTcp(); s.on("error", rej); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); }); });

const PORT = await freePort();
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-rodr-"));
const TIMING = { HERMES_STUDIO_REPLY_QUIET_MS: "600", HERMES_STUDIO_COMPLETION_GRACE_MS: "700", HERMES_STUDIO_REPLY_NEUTRAL_MS: "1500", HERMES_STUDIO_REPLY_HARD_MS: "4000" };
let proc, log;
const BASE = `http://127.0.0.1:${PORT}`;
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
// 每次启动会重写 auth.token；会话 id 稳定，但 CLI 身份里的 token 必须在重启后刷新。
const refreshToken = (env) => { env.HERMES_STUDIO_COCKPIT_TOKEN = token(); };
const token = () => readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const api = async (p, init = {}) => {
  const r = await fetch(`${BASE}${p}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) } });
  const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null };
};
const cli = (env, args) => {
  try { const out = execFileSync(process.execPath, [BIN, ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); return { code: 0, doc: JSON.parse(out) }; }
  catch (e) { const o = String(e.stdout ?? ""); return { code: e.status ?? -1, doc: o ? JSON.parse(o) : null }; }
};
// 重启会轮换 token、且 mock agent 进程被 SIGKILL 杀掉，CLI 的 agent 身份在重启后不可靠。
// 这里用操作者 Bearer API 直接读/取消（权限语义由 reply-on-done-v2.mjs 的 CLI 用例覆盖）。
const listRows = async (_env, all = true) => (await api(`/api/cockpit/replies${all ? "?all=1" : ""}`)).body?.replies ?? [];
const cancelApi = async (id) => {
  const r = await api("/api/cockpit/replies", { method: "POST", body: JSON.stringify({ id }) });
  return { code: r.status, doc: r.body };
};
const identityOf = (pid) => { const env = execFileSync("ps", ["eww", "-p", String(pid)], { encoding: "utf8" }); const f = {}; for (const kv of env.split(/\s+/)) { const at = kv.indexOf("="); if (at > 0 && kv.startsWith("HERMES_STUDIO_COCKPIT_")) f[kv.slice(0, at)] = kv.slice(at + 1); } return f; };
const mkSession = async (title) => {
  const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title }) });
  const id = made.body?.id;
  for (let i = 0; i < 80; i += 1) { const row = ((await api("/api/sessions")).body?.live ?? []).find((s) => s.id === id); if (row?.status === "ready" && row.pid) return row; await sleep(300); }
  throw new Error(`${title} never ready`);
};
const messages = async (id) => (await api(`/api/cockpit/messages?id=${id}&tail=100`)).body?.messages ?? [];
const textOf = (m) => String(m?.payload ?? m?.text ?? m?.content ?? "");
const noticesFor = async (id, brief) => [...new Set((await messages(id)).map(textOf).filter((t) => t.startsWith("【完成回推】") && t.includes(brief)))];
const waitNotice = async (id, brief, ms, pred) => { const dl = Date.now() + ms; while (Date.now() < dl) { const h = (await noticesFor(id, brief)).find((t) => !pred || pred(t)); if (h) return h; await sleep(150); } return null; };
const dbPath = path.join(DATA, "hermes-studio.sqlite");

try {
  await start();
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });
  // 每次硬杀重启会轮换 agent token 并杀掉 mock agent，故每段用一个新的派活会话（fresh dispatcher）。
  let D = await mkSession("恢复D");
  let asD = identityOf(D.pid);
  const B = await mkSession("恢复B");

  // ---- 1. SIGKILL 崩溃 → 重启 → 挂起登记仍能结算 ----------------------------------------------
  // 给 B 派一个「后台跑很久」的活，登记停在 waiting-idle（follow=true，不投、不超时）。
  const brief = "崩溃重启后要结算的活";
  const sent = cli(asD, ["session", "send", B.id, `[bg:30] ${brief}`, "--reply-on-done"]);
  check("dispatch accepted", sent.code === 0 && sent.doc?.data?.reply_on_done === true);
  // 等回合真正结算进 waiting-idle 再 crash（否则 waiting-turn 还没绑 upToTurn，kill 后无从恢复）。
  let before;
  for (let i = 0; i < 40; i += 1) {
    before = (await listRows()).find((r) => r.brief.includes(brief));
    if (before?.state === "waiting-idle") break;
    await sleep(200);
  }
  check("registration persisted in DB before crash (waiting-idle)", before?.state === "waiting-idle", JSON.stringify(before));
  const replyId = before.id;
  killHard();                       // 硬杀：内存 map / timers 全丢，只有 DB 留下 waiting-idle 行
  await sleep(600);
  await start();                    // 同 data dir 重启：#restoreTurnReplies 从 DB 恢复
  await sleep(1200);                // 重启后目标进程冷了 → 无 follow work → 静默期后结算
  // 通知投给原派活会话 D（会话 id 稳定，消息落 DB，重启后仍读得到）
  const recovered = await waitNotice(D.id, brief, 6000, (t) => /停止等待|跑完了/.test(t));
  check("SIGKILL→restart: pending registration still settles (DB is source of truth)", recovered != null, String(recovered).slice(0, 150));
  check("…and a cold restarted target does NOT fake-complete (honest 停止等待, not 跑完了)", recovered != null && /停止等待/.test(recovered), String(recovered).slice(0, 150));
  const after = (await listRows()).find((r) => r.id === replyId);
  check("…same reply id, now terminal (no duplicate row)", after?.state === "timed-out", JSON.stringify(after));

  // ---- 2. reply-N 续号不撞：重启后新登记拿到更大的号 --------------------------------------------
  D = await mkSession("恢复D2"); asD = identityOf(D.pid);
  const B2 = await mkSession("恢复B2");
  const brief2 = "重启后新派的活";
  cli(asD, ["session", "send", B2.id, `[hold:1500] ${brief2}`, "--reply-on-done"]);
  await sleep(400);
  const next = (await listRows()).find((r) => r.brief.includes(brief2));
  check("reply-N continues after restart (no collision)", next && Number(next.id.match(/\d+/)?.[0]) > Number(replyId.match(/\d+/)?.[0]), `${replyId} -> ${next?.id}`);
  await waitNotice(D.id, brief2, 3000);

  // ---- 3. cancelled 状态重启后保留，且不重投 ---------------------------------------------------
  D = await mkSession("恢复D3"); asD = identityOf(D.pid);
  const B3 = await mkSession("取消保留B3");
  const brief3 = "取消后重启别复活";
  cli(asD, ["session", "send", B3.id, `[bg:30] ${brief3}`, "--reply-on-done"]);
  let row3;
  for (let i = 0; i < 30; i += 1) { row3 = (await listRows()).find((r) => r.brief.includes(brief3)); if (row3) break; await sleep(200); }
  const canc = await cancelApi(row3.id);
  check("cancel before restart", canc.code === 200 && canc.doc?.cancelled === true);
  await waitNotice(D.id, brief3, 2000, (t) => /取消/.test(t));
  const beforeKill = (await noticesFor(D.id, brief3)).length;
  killHard(); await sleep(500); await start(); await sleep(1500);
  const row3After = (await listRows()).find((r) => r.id === row3.id);
  check("cancelled row survives restart as cancelled", row3After?.state === "cancelled", JSON.stringify(row3After));
  check("…and is NOT re-delivered after restart", (await noticesFor(D.id, brief3)).length === beforeKill, `before=${beforeKill} after=${(await noticesFor(D.id, brief3)).length}`);

  // ---- 4. 过期清理：24h 前的终态行在重启 purge 时删掉 --------------------------------------------
  const db = new DatabaseSync(dbPath);
  const oldAt = Date.now() - 25 * 3600_000; // 25h 前，超过 24h 保留窗
  db.prepare("insert into turn_replies (id,target,origin,brief,at,turn_seq,phase,delivered_at) values (?,?,?,?,?,?,?,?)")
    .run("reply-old", "deadtarget", D.id, "过期行", oldAt, 999, "delivered", oldAt);
  const inserted = db.prepare("select count(*) as n from turn_replies where id='reply-old'").get().n;
  db.close();
  check("old terminal row inserted for expiry test", inserted === 1);
  killHard(); await sleep(500); await start(); await sleep(900);
  const db2 = new DatabaseSync(dbPath);
  const stillThere = db2.prepare("select count(*) as n from turn_replies where id='reply-old'").get().n;
  db2.close();
  check("…purged on restart (>24h terminal)", stillThere === 0, `rows=${stillThere}`);

  // ---- 4b. waiting-turn 行（回合在崩溃时还在跑）不永久静默：恢复后转 waiting-idle 走终态 ----
  {
    const d = new DatabaseSync(dbPath);
    const now = Date.now();
    d.prepare("insert into turn_replies (id,target,origin,brief,at,turn_seq,phase) values (?,?,?,?,?,?,?)")
      .run("reply-wt", D.id, D.id, "崩溃时回合未结束", now, 1, "waiting-turn");
    d.close();
    killHard(); await sleep(500); await start(); await sleep(500);
    const wt = (await listRows()).find((r) => r.id === "reply-wt");
    check("waiting-turn row recovered as waiting-idle (not stuck forever)", wt?.state === "waiting-idle", JSON.stringify(wt));
    const d2 = new DatabaseSync(dbPath);
    const phase = d2.prepare("select phase,arm_at from turn_replies where id='reply-wt'").get();
    d2.close();
    check("…normalised phase/armAt written back to DB", phase?.phase === "waiting-idle" && phase.arm_at != null, JSON.stringify(phase));
    // 冷目标不假完成，但硬超时（短参数 4s）终会给「停止等待」终态，不留悬挂。
    await sleep(4200);
    const wtTerminal = (await listRows()).find((r) => r.id === "reply-wt");
    check("…and reaches a terminal state via hard timeout (no silent hang)", wtTerminal?.state === "timed-out", JSON.stringify(wtTerminal));
  }

  // ---- 5. 资源：终态登记不无限增长、终态行不再被 sweep 重投 --------------------------------------
  const beforeSweep = (await listRows()).filter((r) => ["delivered", "cancelled", "timed-out"].includes(r.state)).length;
  await sleep(2600); // 跨多个 1s sweep 周期
  const afterSweep = (await listRows()).filter((r) => ["delivered", "cancelled", "timed-out"].includes(r.state)).length;
  check("terminal rows do not grow / no re-fire across sweeps", afterSweep === beforeSweep, `${beforeSweep} -> ${afterSweep}`);
  const livePhases = (await listRows()).filter((r) => !["delivered", "cancelled", "timed-out"].includes(r.state));
  check("no stuck live registrations after all chains settled", livePhases.length === 0, JSON.stringify(livePhases.map((r) => ({ id: r.id, state: r.state }))));

} finally {
  killHard();
}
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} ok, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

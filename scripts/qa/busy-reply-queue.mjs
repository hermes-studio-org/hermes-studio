// 0.44.3「忙目标 + --reply-on-done 排队」红绿 + 变异脚本。
//
// 旧行为：忙目标带 --reply-on-done 直接 409，消息不投递、不登记 → 真正的完成无人等、无人回推。
// 修法：消息和登记一起排队（queued:true），等这一轮结束再投递；登记当即可见，目标这一轮结束后
// 收到消息并回推。
//
// 用例：
//   1. 忙目标派活 → 200 queued（不是 409）、消息不丢、登记存在；
//   2. 目标这一轮结束后收到排队消息（B 的 transcript 里有那条活）；
//   3. 排队那轮结束后 A 收到一次【完成回推】。
// 4. 变异：临时把 index.ts 排队分支退回旧 409（见下），第一条~第四条全转红。
//
// Run:  node scripts/qa/busy-reply-queue.mjs
// 变异方法：注释掉 index.ts 的 mgr.queueDispatch(...) 调用、改回 `return send(res, 409, targetBusyBody(to))`，
//          跑本脚本（4 条转红），再恢复。不要在发版代码里留 env 后门。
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
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-busy-queue-"));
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
  const r = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const cli = (env, args) => {
  try {
    const out = execFileSync(process.execPath, [BIN, ...args], {
      cwd: ROOT, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, doc: JSON.parse(out), stderr: "" };
  } catch (e) {
    const out = String(e.stdout ?? "");
    return { code: e.status ?? -1, doc: out ? JSON.parse(out) : null, stderr: String(e.stderr ?? "") };
  }
};
const identityOf = (pid) => {
  const env = execFileSync("ps", ["eww", "-p", String(pid)], { encoding: "utf8" });
  const found = {};
  for (const kv of env.split(/\s+/)) {
    const at = kv.indexOf("=");
    if (at > 0 && kv.startsWith("HERMES_STUDIO_COCKPIT_")) found[kv.slice(0, at)] = kv.slice(at + 1);
  }
  return found;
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
  throw new Error(`${title} never reached ready`);
};
const messages = async (id) => (await api(`/api/cockpit/messages?id=${id}&tail=80`)).body?.messages ?? [];
const textOf = (m) => String(m?.payload ?? m?.text ?? m?.content ?? "");
const noticesFor = async (id, brief) => [...new Set((await messages(id)).map(textOf).filter((t) => t.startsWith("【完成回推】") && t.includes(brief)))];
const waitNotice = async (id, brief, ms, predicate) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const hit = (await noticesFor(id, brief)).find((t) => !predicate || predicate(t));
    if (hit) return hit;
    await sleep(120);
  }
  return null;
};
const waitFor = async (fn, ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { const v = await fn(); if (v) return v; await sleep(120); }
  return null;
};

try {
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });
  const A = await mkSession("总管A_queue");
  const asA = identityOf(A.pid);
  check("fixture: dispatcher ready", Boolean(asA.HERMES_STUDIO_COCKPIT_SESSION), JSON.stringify(Object.keys(asA)));

  // 让 B 忙起来：一条 [hold:3000] 的回合（静默 3s，期间 busy=true）。
  const B = await mkSession("目标B_busy");
  const holdBrief = `占位长活-${Date.now()}`;
  cli(asA, ["session", "send", B.id, `[hold:3000] ${holdBrief}`]);
  await sleep(250); // 等 B 的回合真的开始、busy 置位

  // ---- 1. 忙目标 + --reply-on-done → queued（不是 409）--------------------------------------
  const queuedBrief = `排队派活-${Date.now()}`;
  const sent = cli(asA, ["session", "send", B.id, `[echo] ${queuedBrief}`, "--reply-on-done"]);
  // 变异只改 server 行为（走旧 409），断言始终相同——旧行为下这些断言自然转红。
  check("忙目标派活：200 queued，不是 409（变异：旧 409 会让本条转红）",
    sent.code === 0 && sent.doc?.data?.queued === true && sent.doc?.data?.reply_on_done === true,
    sent.stderr || JSON.stringify(sent.doc?.data ?? sent.doc?.error).slice(0, 160));
  // ---- 2. 登记当即存在 -------------------------------------------------------------------
  const listed = cli(asA, ["session", "replies", "list"]);
  const row = (listed.doc?.data?.replies ?? []).find((r) => String(r.brief).includes(queuedBrief));
  check("消息不丢：登记立即存在（replies list 看得到）", Boolean(row), JSON.stringify(listed.doc?.data?.replies).slice(0, 200));

  // ---- 3. 目标这一轮结束后收到排队消息 ---------------------------------------------------
  const delivered = await waitFor(async () => (await messages(B.id)).some((m) => textOf(m).includes(queuedBrief)), 6000);
  check("目标这一轮结束后收到排队消息（B 的 transcript 有那条活）", Boolean(delivered), String(delivered).slice(0, 160));

  // ---- 4. 排队那轮结束后 A 收到一次完成回推 ---------------------------------------------
  const notice = await waitNotice(A.id, queuedBrief, 6000, (t) => /跑完了/.test(t));
  check("排队那轮结束后 A 收到【完成回推】", Boolean(notice), String(notice).slice(0, 160));

} finally {
  try { process.kill(-proc.pid, "SIGTERM"); } catch { /* gone */ }
  try { rmSync(DATA, { recursive: true, force: true }); } catch { /* gone */ }
}
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} ok, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

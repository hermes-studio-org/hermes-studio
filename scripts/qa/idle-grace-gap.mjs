// 0.44.3「完成回推假完成」红绿 + 变异脚本。
//
// 现场时序：回合结束 → 子代理 running →（exit→网关注入 completion 有 0.5–4 秒空洞）→ 新回合第一帧。
// 旧代码在 exit 那一帧就把 #hasFollowWork 判假，quiet 期一到就投「跑完了」——而真完成无人登记。
// 修法：exit 那一帧记 COMPLETION_GRACE_MS 宽限窗口，窗口内当「还有后续」，静默期从窗口结束起表。
//
// 用例：
//   1. 红证：running → 1.5s exited → 4s 后 completion/新回合。断言 exit + 2s 内不投递；
//      新回合起来之后才投一次真完成。旧代码（或 GRACE_MS=0 变异）在 exit + ~quiet 就投 → 转红。
//   2. 真·干完：running → exited，之后什么都没有 → 断言宽限窗口过后照常投「跑完了」（不发不出来）。
//   3. 变异：GRACE_MS=0（等价于去掉 hold）→ 第 1 条必须转红。
//
// Run:  node scripts/qa/idle-grace-gap.mjs
// Var:  GRACE_MS=0 node scripts/qa/idle-grace-gap.mjs   （期望 1 条 FAIL）
import { execFileSync, spawn } from "node:child_process";
import { createServer as createTcp } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const BIN = path.join(ROOT, "bin/hermes-studio.mjs");
const GRACE_MS = process.env.GRACE_MS != null ? Number(process.env.GRACE_MS) : 3500;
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
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-idle-grace-"));
// 短 quiet=600ms；grace 来自 GRACE_MS（默认 3500）；中性/硬超时拉长，避免干扰窗口判定。
const TIMING = {
  HERMES_STUDIO_REPLY_QUIET_MS: "600",
  HERMES_STUDIO_COMPLETION_GRACE_MS: String(GRACE_MS),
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
    const hits = await noticesFor(id, brief);
    const hit = hits.find((t) => !predicate || predicate(t));
    if (hit) return hit;
    await sleep(120);
  }
  return null;
};

try {
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });
  const A = await mkSession("总管A_gap");
  const asA = identityOf(A.pid);
  check("fixture: dispatcher ready with cockpit identity", Boolean(asA.HERMES_STUDIO_COCKPIT_SESSION), JSON.stringify(Object.keys(asA)));
  check(`fixture: grace=${GRACE_MS}ms quiet=600ms`, true);

  // ---- 1. 红证：exit 后 2 秒内不投；新回合 completion 之后才投一次真完成 --------------------
  const B = await mkSession("目标B_gap");
  const briefGap = `gap空洞活-${Date.now()}`;
  // exit @1.5s，completion @5.5s（4s 空洞）。exit+2s 这个点（t≈3.5s）旧代码早投了、新代码在 hold 内。
  const sent = cli(asA, ["session", "send", B.id, `[gap-delegation:1500:4000] ${briefGap}`, "--reply-on-done"]);
  check("gap: dispatch accepted", sent.code === 0 && sent.doc?.data?.reply_on_done === true, sent.stderr || JSON.stringify(sent.doc?.data));
  await sleep(1500 + 2000); // exit + 2s
  const early = (await noticesFor(A.id, briefGap))[0] ?? null;
  check("RED-证: NO 完成回推 within exit+2s (old code / no-hold delivers a fake 跑完了 here)",
    early == null, String(early).slice(0, 160));
  // completion @5.5s 触发新回合 → settle → quiet 600ms → 真完成。多给余量到 exit+2s 之后再等 6s。
  const late = await waitNotice(A.id, briefGap, 6500, (t) => /跑完了/.test(t));
  check("…真完成后照常投一次「跑完了」（completion 唤醒的新回合结束之后）",
    late != null, String(late).slice(0, 160));
  const allGap = await noticesFor(A.id, briefGap);
  check("…只投一次（假完成窗口不会让同一笔活投两遍）", allGap.length === 1, `count=${allGap.length}`);

  // ---- 2. 真·干完：running→exited 之后什么都没有 → 宽限窗口过后必须照常投 -------------------
  const C = await mkSession("目标C_exitonly");
  const briefDone = `真干完-${Date.now()}`;
  const sent2 = cli(asA, ["session", "send", C.id, `[exit-only:1500] ${briefDone}`, "--reply-on-done"]);
  check("exit-only: dispatch accepted", sent2.code === 0 && sent2.doc?.data?.reply_on_done === true, sent2.stderr || JSON.stringify(sent2.doc?.data));
  // exit @1.5s，窗口 grace=3500 → 到 5s，再 quiet 600 → 约 5.6s。等 8s 足够，且断言不会「永远不发」。
  const done = await waitNotice(A.id, briefDone, 8000, (t) => /跑完了/.test(t));
  check("真·干完：宽限窗口过后照常投「跑完了」（不能因为防假成就永远不发）",
    done != null, String(done).slice(0, 160));

} finally {
  try { process.kill(-proc.pid, "SIGTERM"); } catch { /* gone */ }
  try { rmSync(DATA, { recursive: true, force: true }); } catch { /* gone */ }
}
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} ok, ${fail} failed  (grace=${GRACE_MS}ms)`);
process.exit(fail === 0 ? 0 : 1);

// 0.39.0: reply-on-done 根治回归 —— 回执 = 「整条派活链收尾」，不再「一个回合结束即假完成」。
//
// 红证（旧代码必失败）：目标「回合很快结束、子代理还在跑」时，旧代码在短回合结束就投「跑完了」；
// 新代码必须等子代理 exited + 静默期才投。用 mock 的 [hold-delegation:N] 夹具复刻 79b06288 的形状。
// 用短参数（env）测静默期、30min 中性、2h 硬超时，不真等；cancel/list 走真路由 + 真 CLI。
//
// Run: node scripts/qa/reply-on-done-v2.mjs
import { execFileSync, spawn } from "node:child_process";
import { pickDbFile, readPayloadRows, readRows } from "./lib/qa-db.mjs";
import { createServer as createTcp } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-rodv2-"));
// 短参数：静默期 700ms、完成注入宽限 800ms、中性 2.5s、硬超时 5s —— 用短参数测定时器行为，不真等 30min/2h。
// 0.44.3：COMPLETION_GRACE_MS 必须显式设短值，否则默认 10s 会把这些短参数用例的回推推迟到超时。
const TIMING = {
  HERMES_STUDIO_REPLY_QUIET_MS: "700",
  HERMES_STUDIO_COMPLETION_GRACE_MS: "800",
  HERMES_STUDIO_REPLY_NEUTRAL_MS: "2500",
  HERMES_STUDIO_REPLY_HARD_MS: "5000",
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
// #153：读库走 `node:sqlite`（零外部二进制）；查询失败抛，不再吞成「库里没有」。
// Read the DATA PLANE, not the CLI's text-only view: the card is rendered from payload.completion,
// and the frozen body is on turn_replies.body. Both must carry the target's actual answer.
const DB = pickDbFile(DATA);
const receiptPayloads = (needle) => {
  const { rows, bad } = readPayloadRows(DB,
    `select seq, payload from messages where kind='user' and payload like '%${needle}%' order by seq desc limit 20`);
  if (bad.length) console.log(`  note: unparseable payload rows — ${bad.join(" | ")}`);
  return rows;
};
const replyRow = (needle) => readRows(DB,
  `select id, brief, body, target, origin_title from turn_replies where brief like '%${needle}%' order by at desc limit 1`,
)[0] ?? null;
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
const notices = async (id) => [...new Set((await messages(id)).map(textOf).filter((t) => t.startsWith("【完成回推】")))];
const noticesFor = async (id, brief) => (await notices(id)).filter((t) => t.includes(brief));
const noticeFor = async (id, brief) => (await noticesFor(id, brief))[0] ?? null;
const waitNotice = async (id, brief, ms, predicate) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const hits = await noticesFor(id, brief);
    const hit = hits.find((t) => !predicate || predicate(t));
    if (hit) return hit;
    await sleep(150);
  }
  return null;
};
const repliesApi = async (callerEnv, extra = "") => cli(callerEnv, ["session", "replies", "list", ...(extra ? [extra] : [])]);

try {
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });
  const A = await mkSession("总管A_v2");
  const asA = identityOf(A.pid);
  check("fixture: dispatcher ready with cockpit identity", Boolean(asA.HERMES_STUDIO_COCKPIT_SESSION), JSON.stringify(Object.keys(asA)));

  // ---- 1. 红证：回合结束、子代理还在跑 → 不投；子代理 exited + 静默期 → 投 --------------------
  const B = await mkSession("子代理B");
  const brief = "让子代理查资料的活";
  const sent = cli(asA, ["session", "send", B.id, `[hold-delegation:3] ${brief}`, "--reply-on-done"]);
  check("dispatch accepted", sent.code === 0 && sent.doc?.data?.reply_on_done === true, sent.stderr || JSON.stringify(sent.doc?.data));
  // 短回合约 0.5s 结束；子代理跑 3s。静默期 700ms。在 1.6s 这个点旧代码早已投「跑完了」，新代码必须没投。
  await sleep(1600);
  const early = await noticeFor(A.id, brief);
  check("RED-证: NO 完成回推 while the subagent is still running (old code delivered a fake 'done' here)",
    early == null, String(early).slice(0, 140));
  const late = await waitNotice(A.id, brief, 5000, (t) => /跑完了/.test(t));
  check("…and the '跑完了' receipt arrives AFTER the subagent finishes + quiet period", late != null, String(late).slice(0, 140));
  check("…with wall-clock duration (≥3s, not the short ~0.5s dispatch turn)",
    late != null && /（[3-9]\d* 秒）/.test(late), String(late).slice(0, 140));

  // ---- #133 真正兑现：回推数据面带正文，卡片头是目标会话而不是发起方 --------------------------
  const rowB = replyRow(brief);
  check("turn_replies.body is non-empty and carries the target's answer (the old payloadText read it as '')",
    Boolean(rowB?.body && rowB.body.includes("Mock echo")), JSON.stringify(rowB).slice(0, 240));
  // #164 R2: the same registration may deliver a neutral fallback first (this fixture's 3 s
  // delegation outlives the 2.5 s neutral timer). The body must ride the FIRST delivery that
  // attaches one; the later `跑完了` status line must not repeat it. So assert the body is present
  // on SOME completion payload of this registration, not specifically on the newest one.
  const completionsB = receiptPayloads(brief).map((r) => r.payload?.completion).filter(Boolean);
  const payloadB = completionsB.find((p) => p.body && p.body.includes("Mock echo")) ?? completionsB[0];
  check("payload.completion.body carries the target's answer",
    Boolean(payloadB?.body && payloadB.body.includes("Mock echo")), JSON.stringify(payloadB).slice(0, 240));
  check("completion.sourceTitle is the TARGET session's title, not the dispatcher's",
    payloadB?.sourceTitle === "子代理B" && payloadB.sourceTitle !== "总管A_v2", JSON.stringify(payloadB?.sourceTitle));
  check("#164 R2: only one completion payload of this registration attaches the body",
    completionsB.filter((p) => p.body && p.body.length > 0).length === 1,
    JSON.stringify(completionsB.map((p) => ({ status: p.status, bodyChars: p.bodyChars }))));

  // The ordinary `waiting-idle → retire` path is the one that silently lost e.id, so the body
  // never reached turn_replies even when the card itself read fine. Guard it with a plain dispatch.
  const I = await mkSession("空闲路径I");
  const briefI = "普通空闲路径正文";
  cli(asA, ["session", "send", I.id, briefI, "--reply-on-done"]);
  const noticeI = await waitNotice(A.id, briefI, 6000, (t) => /跑完了/.test(t));
  const rowI = replyRow(briefI);
  check("normal idle path: receipt arrives", noticeI != null, String(noticeI).slice(0, 140));
  check("normal idle path: turn_replies.body is frozen (regression for retired entry losing its id)",
    Boolean(rowI?.body && rowI.body.includes("Mock echo")), JSON.stringify(rowI).slice(0, 240));

  // ---- 2. 防抖/链：子代理 completion 唤醒新回合 → 静默期重置，不误判中途空隙 -------------------
  // [hold-delegation:2] 的 completion 在 2s 唤醒一轮新回合（echo）。回执应等那一轮也结束 + 静默期。
  const C = await mkSession("链式C");
  const briefC = "链式唤醒的活";
  cli(asA, ["session", "send", C.id, `[hold-delegation:2] ${briefC}`, "--reply-on-done"]);
  await sleep(1600); // 子代理还在跑（2s）， tying up the chain
  check("debounce: no notice during the delegation window", (await noticeFor(A.id, briefC)) == null);
  const chained = await waitNotice(A.id, briefC, 6000);
  check("…and a chained (subagent→wake→more work) task still settles exactly once", chained != null, String(chained).slice(0, 140));
  const allC = (await notices(A.id)).filter((t) => t.includes(briefC));
  check("…not twice (the wake turn does not re-fire the receipt)", allC.length === 1, `count=${allC.length}`);

  // ---- 3. 30min 中性回执（短参数 2.5s）：chain 永不真闲 → 「仍在进行中」，不谎报完成 ------------
  const D = await mkSession("卡住D");
  const briefD = "一直有后台在跑的活";
  cli(asA, ["session", "send", D.id, `[bg:9] ${briefD}`, "--reply-on-done"]); // 后台跑 9s，>中性 2.5s
  const neutral = await waitNotice(A.id, briefD, 4200);
  check("30min 中性回执（短参数）：仍在跑时收到中性通知", neutral != null, String(neutral).slice(0, 160));
  check("…says still-working / not-a-failure, NOT 跑完了", neutral != null && !/跑完了/.test(neutral) && /不代表失败|仍有后继/.test(neutral), String(neutral).slice(0, 160));

  // ---- 4. 2h 硬超时（短参数 5s）：永不收尾 → 「停止等待」终态 ------------------------------------
  const E = await mkSession("超时E");
  const briefE = "永远不闲的活";
  cli(asA, ["session", "send", E.id, `[bg:30] ${briefE}`, "--reply-on-done"]);
  const timed = await waitNotice(A.id, briefE, 7200, (t) => /停止等待/.test(t));
  check("2h 硬超时（短参数）：收到「停止等待」终态回执", timed != null && /停止等待/.test(timed), String(timed).slice(0, 160));
  check("…does not claim success", timed != null && !/跑完了/.test(timed), String(timed).slice(0, 160));
  const eList = await repliesApi(asA);
  const eState = (eList.doc?.data?.replies ?? []).find((r) => r.brief.includes(briefE));
  check("…list shows state=timed-out (terminal)", eState?.state === "timed-out", JSON.stringify(eState));

  // ---- 5. list：过滤 + 状态 + 时长 -------------------------------------------------------------
  const listA = await repliesApi(asA);
  check("session replies list returns rows", listA.code === 0 && Array.isArray(listA.doc?.data?.replies), JSON.stringify(listA.doc).slice(0, 160));
  const own = listA.doc?.data?.replies ?? [];
  check("…agent sees only its own registrations", own.length > 0 && own.every((r) => r.origin === asA.HERMES_STUDIO_COCKPIT_SESSION), JSON.stringify(own.map((r) => r.origin)));
  check("…each row has id/target/state/brief/elapsedMs/deadline", own.every((r) => r.id && r.target && r.state && r.brief != null && typeof r.elapsedMs === "number" && (r.deadline == null || typeof r.deadline === "number")));
  check("…states are from the documented machine", own.every((r) => ["waiting-turn", "waiting-idle", "neutral-sent", "timed-out", "cancelled", "delivered"].includes(r.state)), JSON.stringify(own.map((r) => r.state)));

  // 跨会话不可见：另一个 agent 的 list 看不到 A 的登记
  const F = await mkSession("旁观F");
  const asF = identityOf(F.pid);
  const listF = await repliesApi(asF);
  const fRows = listF.doc?.data?.replies ?? [];
  check("cross-session: another agent's list cannot see A's registrations", fRows.every((r) => r.origin !== asA.HERMES_STUDIO_COCKPIT_SESSION), JSON.stringify(fRows.map((r) => r.origin)));
  // ?all=1 提权防护：普通 agent 就算带 --all 也只能看自己的（服务端只认操作者令牌）。
  const listFAll = await repliesApi(asF, "--all");
  const fAllRows = listFAll.doc?.data?.replies ?? [];
  check("auth: an agent CANNOT use --all/?all=1 to escalate to others' registrations",
    fAllRows.every((r) => !r.origin || r.origin === asF.HERMES_STUDIO_COCKPIT_SESSION),
    JSON.stringify(fAllRows.map((r) => r.origin)));
  // 越权取消已终态的行也必须是 403，不能退化成 already（否则成了探测别人在飞作业的 oracle）。
  const settledOwn = own.find((r) => r.state === "timed-out" || r.state === "delivered");
  if (settledOwn) {
    const forbiddenSettled = cli(asF, ["session", "replies", "cancel", settledOwn.id]);
    check("auth: cross-session cancel of a SETTLED row is still 403 (no liveness oracle)",
      forbiddenSettled.code !== 0 && /out_of_scope/.test(JSON.stringify(forbiddenSettled.doc)),
      JSON.stringify(forbiddenSettled.doc));
  }

  // ---- 6. cancel：自己的可取消 / 别人的 403 / 幂等 / 取消后不投 ---------------------------------
  const G = await mkSession("被取消G");
  const briefG = "取消掉这条等待";
  const cg = cli(asA, ["session", "send", G.id, `[hold:4000] ${briefG}`, "--reply-on-done"]);
  check("cancel fixture: a pending registration exists", cg.code === 0);
  await sleep(500);
  const listG = await repliesApi(asA);
  const rowG = (listG.doc?.data?.replies ?? []).find((r) => r.brief.includes(briefG));
  check("…list exposes its id", Boolean(rowG?.id), JSON.stringify(rowG));
  // 别人的会话取消 → 403
  const forbidden = cli(asF, ["session", "replies", "cancel", rowG.id]);
  check("cancel: another agent is REFUSED 403 out_of_scope", forbidden.code !== 0 && /out_of_scope/.test(JSON.stringify(forbidden.doc)), JSON.stringify(forbidden.doc));
  // 自己取消 → 成功 + 已取消回执
  const cancelled = cli(asA, ["session", "replies", "cancel", rowG.id]);
  check("cancel: the dispatcher cancels its own", cancelled.code === 0 && cancelled.doc?.data?.cancelled === true, JSON.stringify(cancelled.doc));
  const cancelNotice = await waitNotice(A.id, briefG, 2500);
  check("…and gets a 【完成回推】(已取消) receipt", cancelNotice != null && /取消/.test(cancelNotice), String(cancelNotice).slice(0, 160));
  // 幂等：重复取消 → already:true，不重复投
  const again = cli(asA, ["session", "replies", "cancel", rowG.id]);
  check("cancel is idempotent (already:true, no duplicate)", again.code === 0 && again.doc?.data?.already === true, JSON.stringify(again.doc));
  const afterCancel = (await notices(A.id)).filter((t) => t.includes(briefG));
  check("…and only ONE cancel notice exists", afterCancel.length === 1, `count=${afterCancel.length}`);
  // 取消后不再投「跑完了」（G 的短回合会正常结束）
  await sleep(4500);
  const noDone = (await notices(A.id)).filter((t) => t.includes(briefG) && /跑完了/.test(t));
  check("cancel: no '跑完了' arrives later for the cancelled wait", noDone.length === 0, JSON.stringify(noDone));

  // ---- 7. teardown-on-idle：登记停在 waiting-idle 时目标被关闭 → 必须诚实失败，不许假「跑完了」 ----
  const H = await mkSession("关闭中H");
  const briefH = "登记挂起时被关闭的活";
  cli(asA, ["session", "send", H.id, `[bg:30] ${briefH}`, "--reply-on-done"]);
  // 等它进 waiting-idle（回合结束、后台仍在跑）
  let rowH;
  for (let i = 0; i < 40; i += 1) {
    rowH = (await repliesApi(asA)).doc?.data?.replies?.find((r) => r.brief.includes(briefH));
    if (rowH?.state === "waiting-idle") break;
    await sleep(200);
  }
  check("teardown fixture: registration is waiting-idle", rowH?.state === "waiting-idle", JSON.stringify(rowH));
  // 操作者关闭目标会话 → fatal teardown 必须终态化这条挂起登记，投「被关闭了」
  const closed = await api("/api/cockpit/stop", { method: "POST", body: JSON.stringify({ id: H.id, close: true }) });
  check("teardown: close accepted", closed.status === 200, JSON.stringify(closed.body));
  const honest = await waitNotice(A.id, briefH, 2500, (t) => /关闭|退出|失败|没送/.test(t));
  check("teardown-on-idle: gets an honest failure notice, NOT a fake 跑完了", honest != null && !/跑完了/.test(honest), String(honest).slice(0, 160));
  const stateH = (await repliesApi(asA)).doc?.data?.replies?.find((r) => r.id === rowH?.id);
  check("…and the row is terminal", stateH?.state === "delivered", JSON.stringify(stateH));

} finally {
  try { process.kill(-proc.pid, "SIGTERM"); } catch { /* gone */ }
}
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} ok, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

/**
 * Agent工作流 2.0 真 WS E2E（dev :8901）。
 * 用真 Web 命令起实例、走到人工门、放行/驳回(rerun+terminate)、续聊、重新继续。
 * 运行：HERMES_STUDIO_BASE=http://127.0.0.1:8901 HERMES_STUDIO_DATA=/tmp/agentus-qa-account node scripts/qa/workflow2-e2e.mjs
 */
import "../../packages/shared/src/env-alias.mjs";
import WebSocket from "ws";
import { authHeaders, wsUrl } from "../lib/auth.mjs";
import { QA_DEFS } from "./workflow-fixtures.mjs";

const BASE = process.env.HERMES_STUDIO_BASE || "http://127.0.0.1:8901";
const get = (p) => fetch(`${BASE}${p}`, { headers: authHeaders() }).then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ws = new WebSocket(wsUrl(BASE));
const events = [];
ws.on("message", (raw) => { try { events.push(JSON.parse(String(raw))); } catch {} });
await new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });
const send = (cmd) => ws.send(JSON.stringify(cmd));
const waitInstance = async (id, pred, label, timeout = 60000) => {
  const t = Date.now();
  while (Date.now() - t < timeout) {
    const j = await get("/api/workflow/instances");
    const inst = id ? (j.instances ?? []).find((i) => i.id === id) : (j.instances ?? [])[0];
    if (inst && pred(inst)) return inst;
    await sleep(200);
  }
  throw new Error(`timeout: ${label}`);
};
/** 发起实例并用 workflow-started 回执锁定新 id：持久目录重跑时不能靠 defId/最新一条猜，
 *  否则 ws.send 与紧随的 GET 走两条 socket、GET 先处理会命中上轮遗留实例而假红。 */
const startInstance = async (defId, input, label) => {
  const before = new Set((await get("/api/workflow/instances")).instances?.map((i) => i.id) ?? []);
  send({ t: "workflow-start", defId, input, cwd: process.cwd(), backend: "mock" });
  const t = Date.now();
  while (Date.now() - t < 20000) {
    const started = events.find((e) => e.t === "workflow-started" && e.instanceId && !before.has(e.instanceId));
    if (started) return started.instanceId;
    await sleep(100);
  }
  throw new Error(`timeout: ${label} 启动回执`);
};
const node = (i, nid) => i.nodes.find((n) => n.nodeId === nid);
/** E2E 只借用 QA 夹具跑长流程覆盖，用完必须删掉：dev 数据目录就是被测实例本身，
 *  操作者以 /api/workflow/defs 返回为准，夹具残留会让它误以为三个长模板没下线。 */
const cleanupQaDefs = async () => {
  try {
    for (const d of QA_DEFS) send({ t: "workflow-delete-def", defId: d.id });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const ids = ((await get("/api/workflow/defs")).defs ?? []).map((x) => x.id);
      if (QA_DEFS.every((d) => !ids.includes(d.id))) return;
      await sleep(100);
    }
    console.warn("WARN: QA 夹具未在 5s 内清干净");
  } catch (e) { console.warn("WARN: QA 夹具清理失败", e); }
};

let pass = 0;
const ok = (label, cond) => { if (!cond) throw new Error(`FAIL: ${label}`); pass++; console.log(`  ✓ ${label}`); };

async function main() {
  console.log("== Agent工作流 2.0 真 WS E2E ==");
  // 先清掉上一次中断运行可能留下的 QA 夹具，再核对端点——操作者以此端点返回为准。
  await cleanupQaDefs();
  const rawDefs = await get("/api/workflow/defs");
  ok("/api/workflow/defs 只返回 2 个内置模板（无夹具/长模板残留）", (rawDefs.defs ?? []).length === 2);
  const defs = rawDefs;
  const builtins = (defs.defs ?? []).filter((d) => d.builtin);
  ok("内置只剩 2 个：快速体验 Demo + GitHub 研发流程（长模板已下线）", builtins.length === 2 &&
    builtins.map((d) => d.id).includes("builtin.quickstart") && builtins.map((d) => d.id).includes("builtin.release-lite"));
  ok("三个长模板不再内置", !builtins.some((d) => ["builtin.release", "builtin.issue-triage", "builtin.news-holdings"].includes(d.id)));
  const demoDef = (defs.defs ?? []).find((d) => d.id === "builtin.quickstart");
  ok("demo 模板在列表里且 3 节点 / 1 人工门", !!demoDef && demoDef.nodes.length === 3 && demoDef.nodes.filter((n) => n.kind === "human").length === 1);
  const liteDef = (defs.defs ?? []).find((d) => d.id === "builtin.release-lite");
  ok("GitHub 研发流程在列表里且 5 节点 / 2 人工门", !!liteDef && liteDef.name === "GitHub 研发流程" && liteDef.nodes.length === 5 && liteDef.nodes.filter((n) => n.kind === "human").length === 2);

  // 长流程引擎行为仍要端到端覆盖：把下线模板注册成 QA 自定义模板（builtin=false），
  // 这样产品内置只有 2 个，但 rerun/terminate/隔离等长流程断言照跑不误。
  for (const d of QA_DEFS) send({ t: "workflow-save-def", def: d });
  await sleep(300);
  const qaDefs = (await get("/api/workflow/defs")).defs ?? [];
  ok("下线模板已作为 QA 自定义模板注册（不计入内置）", QA_DEFS.every((d) => qaDefs.some((x) => x.id === d.id)) &&
    qaDefs.filter((x) => x.builtin).length === 2);

  // 1) 起实例（release，首门 n3）
  const id = await startInstance("builtin.release", "看一下最新的 issue 并解决", "release 实例");
  const atGate = await waitInstance(id, (i) => i.status === "awaiting_gate", "首门 n3");
  ok("实例从模板发起并停在首门 n3", node(atGate, "n3").status === "awaiting_gate" && node(atGate, "n1").status === "done");
  ok("门没批不放下一节点：n4 pending", node(atGate, "n4").status === "pending");
  ok("WS 收到 workflow-instance 事件", events.some((e) => e.t === "workflow-instance" && e.instance?.id === id));
  ok("WS 收到 workflow-started 回执，id 与新实例一致", events.some((e) => e.t === "workflow-started" && e.instanceId === id));
  ok("单会话：整个实例所有节点共用一个 sessionId", new Set(atGate.nodes.map((n) => n.sessionId)).size === 1);
  // judge 改造：agent 节点产出后不再「prompt 返回即完成」，而是经 judge 裁定留痕。
  ok("agent 节点经 judge 裁定 done 并留证据（mock 后端确定性 judge）",
    node(atGate, "n1").judge?.verdict === "done" && !!node(atGate, "n1").judge?.evidence && node(atGate, "n2").judge?.verdict === "done");
  // ① 实例名走会话那套自动起名：取共享 agent 会话的 title，不是把用户原话截断。
  //    隐藏会话被过滤出 /api/sessions 列表，detail 接口能读（含 system 会话）。
  //    模板名单独放 defName，前端小字另标。
  const chatSid = node(atGate, "n1").sessionId;
  ok("节点指向实例共享的会话 id", !!chatSid);
  // mock 的 LLM 标题帧在 700ms 后落地，轮询到固定值再断言，消除 700ms 边界抖动与假绿。
  const EXPECT_TITLE = "Agent 自动归纳的会话要点";
  let shared = await get(`/api/sessions/${chatSid}/detail`);
  for (let k = 0; k < 30 && shared?.title !== EXPECT_TITLE; k++) {
    await sleep(200);
    shared = await get(`/api/sessions/${chatSid}/detail`);
  }
  ok("共享会话走会话自动起名（mock 标题帧 → agent 生成的标题）", shared?.title === EXPECT_TITLE);
  const titledInst = await waitInstance(id, (i) => i.title === EXPECT_TITLE, "实例标题随会话自动名刷新", 5000);
  ok("实例名取会话自动起名，模板名单独保留（①）", titledInst.title === EXPECT_TITLE && titledInst.defName === "研发 release 流程");

  // 2) 节点续聊接口（现在读本节点在共享会话里那一段的窗口）
  const chat = await get(`/api/workflow/node-chat?instance=${encodeURIComponent(id)}&node=n1`);
  ok("节点续聊接口返回消息", (chat.messages ?? []).some((m) => m.role === "agent"));
  ok("回放消息带 kind 供节点详情分类渲染（④）", (chat.messages ?? []).length > 0 && (chat.messages ?? []).every((m) => !!m.kind));

  // 3) 放行 n3 → 走到 n9
  send({ t: "workflow-gate-decide", instanceId: id, nodeId: "n3", decision: "approve", decisionId: "e2e-ap-1" });
  const at9 = await waitInstance(id, (i) => node(i, "n9")?.status === "awaiting_gate", "放行后到 n9");
  ok("通过 n3 后越过门继续，停在 n9", at9.status === "awaiting_gate" && node(at9, "n4").status === "done");

  // 4) 驳回 rerun：理由回灌 n9 并重跑（单会话里每个节点有自己那段 chat 窗口，rerun 会替换成新窗口）
  const before = (await get(`/api/workflow/node-chat?instance=${encodeURIComponent(id)}&node=n9`)).messages;
  ok("rerun 前 n9 窗口无驳回理由", !before.some((m) => m.text?.includes("补上回滚方案")));
  send({ t: "workflow-gate-decide", instanceId: id, nodeId: "n9", decision: "reject", mode: "rerun", comment: "补上回滚方案", decisionId: "e2e-rj-1" });
  await waitInstance(id, (i) => node(i, "n9")?.status === "awaiting_gate" && (i.updatedAt ?? 0) > at9.updatedAt, "rerun 后回到 n9", 20000);
  const after = (await get(`/api/workflow/node-chat?instance=${encodeURIComponent(id)}&node=n9`)).messages;
  ok("rerun 回灌理由进节点会话", after.some((m) => m.role === "user" && m.text.includes("补上回滚方案")));
  ok("n9 门选择记录为 rerun", node((await waitInstance(id, (i) => i.status === "awaiting_gate", "rerun 稳定", 10000)), "n9").gate?.mode === "rerun");

  // 5) 驳回 terminate：整实例结束
  send({ t: "workflow-gate-decide", instanceId: id, nodeId: "n9", decision: "reject", mode: "terminate", comment: "不发了", decisionId: "e2e-rj-2" });
  const rejected = await waitInstance(id, (i) => i.status === "rejected", "terminate 结束", 20000);
  ok("驳回=terminate：实例 rejected，n10 skipped", node(rejected, "n10").status === "skipped");

  // 6) 重新继续：从当前节点续跑（不新建实例）
  send({ t: "workflow-continue", instanceId: id });
  const resumed = await waitInstance(id, (i) => i.status === "awaiting_gate" && node(i, "n9")?.status === "awaiting_gate", "续跑回 n9", 20000);
  ok("重新继续：同一实例跑回当前门，未新建", resumed.id === id);

  // 7) 取消 / 事件
  send({ t: "workflow-cancel", instanceId: id });
  const cancelled = await waitInstance(id, (i) => i.status === "cancelled", "取消", 20000);
  ok("取消实例生效", node(cancelled, "n9").status === "skipped");
  ok("WS workflow-instance 事件不止一帧", events.filter((e) => e.t === "workflow-instance").length > 3);

  // 8) 极简 demo：起 → 唯一人工门 n2 → 通过 → 收尾出结果 → completed，计时验证"几十秒跑完"
  const t0 = Date.now();
  const demoInstId = await startInstance("builtin.quickstart", "把这句浓缩成三个要点", "demo 实例");
  const demoAtGate = await waitInstance(demoInstId, (i) => i.status === "awaiting_gate", "demo 停在 n2", 30000);
  ok("demo 开局产出后停在唯一人工门 n2，收尾待运行", node(demoAtGate, "n1").status === "done" && node(demoAtGate, "n2").status === "awaiting_gate" && node(demoAtGate, "n3").status === "pending");
  send({ t: "workflow-gate-decide", instanceId: demoInstId, nodeId: "n2", decision: "approve", decisionId: "e2e-demo-ap" });
  const demoDone = await waitInstance(demoInstId, (i) => i.status === "completed", "demo 跑完", 30000);
  ok("demo 通过后收尾节点出结果并 completed", node(demoDone, "n3").status === "done" && node(demoDone, "n3").output.length > 0);
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  ok(`demo 全程 ${secs}s 跑完（几十秒内）`, Date.now() - t0 < 60000);

  // 9) GitHub 研发流程：起 → 方案门 n2 → 放行 → 发版门 n4 → 放行 → 收尾出发布说明 → completed
  const tl = Date.now();
  const liteInstId = await startInstance("builtin.release-lite", "修一个登录 bug", "GitHub 研发实例");
  const liteAtN2 = await waitInstance(liteInstId, (i) => node(i, "n2")?.status === "awaiting_gate", "GitHub 研发停在方案门 n2", 30000);
  ok("GitHub 研发流程：n1 产出后停在 n2 方案门，实现节点待运行",
    node(liteAtN2, "n1").status === "done" && node(liteAtN2, "n2").status === "awaiting_gate" && node(liteAtN2, "n3").status === "pending");
  send({ t: "workflow-gate-decide", instanceId: liteInstId, nodeId: "n2", decision: "approve", decisionId: "e2e-lite-ap-2" });
  const liteAtN4 = await waitInstance(liteInstId, (i) => node(i, "n4")?.status === "awaiting_gate", "GitHub 研发停在发版门 n4", 30000);
  ok("GitHub 研发流程：方案通过后实现自测 done，停在 n4 发版门",
    node(liteAtN4, "n3").status === "done" && node(liteAtN4, "n4").status === "awaiting_gate" && node(liteAtN4, "n5").status === "pending");
  send({ t: "workflow-gate-decide", instanceId: liteInstId, nodeId: "n4", decision: "approve", decisionId: "e2e-lite-ap-4" });
  const liteDone = await waitInstance(liteInstId, (i) => i.status === "completed", "GitHub 研发跑完", 30000);
  ok("GitHub 研发流程：发版通过后收尾出发布说明并 completed",
    node(liteDone, "n4").status === "done" && node(liteDone, "n5").status === "done" && node(liteDone, "n5").output.length > 0);
  const liteSecs = ((Date.now() - tl) / 1000).toFixed(1);
  ok(`GitHub 研发流程全程 ${liteSecs}s 跑完（几十秒内）`, Date.now() - tl < 60000);

  // 跑完立刻清掉夹具，端点恢复到只有 2 个内置模板的干净状态。
  await cleanupQaDefs();
  ok("E2E 结束后端点恢复为 2 个模板（QA 夹具已清理）", ((await get("/api/workflow/defs")).defs ?? []).length === 2);
  console.log(`\nAgent工作流 2.0 真 WS E2E：${pass}/${pass} PASS`);
}

main().catch((e) => { console.error("FAIL", e); process.exitCode = 1; })
  .finally(async () => { await cleanupQaDefs(); ws.close(); });

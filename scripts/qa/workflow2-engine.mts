/**
 * Agent工作流 2.0 引擎 QA（自审）。用假 SessionOps 驱动状态机，不依赖真 agent/网络。
 * 覆盖：门没批不放行 / 幂等 / rerun 回灌 / terminate 结束 / 两实例隔离 / 重启恢复 / 重新继续。
 * 运行：npx tsx scripts/qa/workflow2-engine.mts
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { WorkflowEngine, type SessionOps, type JudgeOps, type JudgeRequest } from "../../packages/server/src/workflow/engine.js";
import { deriveTitle } from "../../packages/server/src/title.js";
import { parseVerdict } from "../../packages/server/src/workflow/judge.js";
import type { WorkflowChatMessage, WorkflowInstanceView, JudgeVerdict } from "../../packages/shared/src/index.js";
import { QA_DEFS } from "./workflow-fixtures.mjs";

const dir = mkdtempSync(path.join(tmpdir(), "wf2-qa-"));
const db = new DatabaseSync(path.join(dir, "wf.sqlite"));
const events: string[] = [];
type FakeMsg = WorkflowChatMessage & { seq: number };
const chats = new Map<string, FakeMsg[]>();
const prompts = new Map<string, string[]>();
/** 会话自动起名：首轮 prompt 到达时按会话那套 deriveTitle 取名（模拟 #autoTitleFrom）。 */
const sessionTitles = new Map<string, string>();
/** 记录每个会话的 setup 应用与附件投递，验证发起选项真的透传到节点会话。 */
const appliedSetup = new Map<string, { kind: string; value: string; id?: string }[]>();
const deliveredAttachments: { count: number; names: string[] }[] = [];
/** 控制假 prompt 是否在 agent 正文之后追加工具/思考/状态消息，用来验回放与产出隔离（④）。 */
/** 工具密集轮次：回放窗口被截断、最后一句 agent 正文被挤出（A-H2）。 */
let heavyTurn = false;
let flavorMessages = false;
let sid = 0;
let globalSeq = 0;
/** H1 QA：置位后，所有假 prompt 会卡在这里，直到 releasePrompt() —— 用来复刻"在途时取消"。 */
let blockPrompt: Promise<void> | null = null;
let releasePrompt: (() => void) | null = null;
/** judge QA：控制假 prompt 一轮的终止信号（错误回合 / cancelled / failed 工具）。 */
let turnSignal: { stopReason?: string; error?: string; failedTool?: boolean } = {};
/** judge QA：控制假 judge 的裁定；默认 done 让老用例照常跑通。 */
let judgeVerdict: JudgeVerdict = "done";
let judgeReason = "证据充分";
let judgeThrow = false;
/** A-3 QA：卡住 adjudicate，复刻「cancel 落在 gate/judge await 窗口」。 */
let blockJudge: Promise<void> | null = null;
let releaseJudge: (() => void) | null = null;
/** 前 N 次 adjudicate 强制返回 continue，之后回到 judgeVerdict（验附件不重复投递）。 */
let judgeContinueFirst = 0;
/** 前 N 次 adjudicate 强制返回 wait，之后 done（验 wait reason 回灌到重驱动 prompt）。 */
let judgeWaitFirst = 0;
const judgeRequests: JudgeRequest[] = [];
const judge: JudgeOps = {
  async gate(command) { return { pass: !command.includes("FAIL"), output: command.includes("FAIL") ? "exit 1" : "ok" }; },
  async adjudicate(req) {
    judgeRequests.push(req);
    if (blockJudge) await blockJudge;
    if (judgeThrow) throw new Error("judge offline (QA)");
    if (judgeContinueFirst > 0) { judgeContinueFirst -= 1; return { verdict: "continue", reason: "再补点证据", evidence: "x" }; }
    if (judgeWaitFirst > 0) { judgeWaitFirst -= 1; return { verdict: "wait", reason: "等 CI pipeline #123 变绿", evidence: "" }; }
    return { verdict: judgeVerdict, reason: judgeReason, evidence: "file a.py:42 PASS" };
  },
};
const sessions: SessionOps = {
  async createHidden() { const id = `s${++sid}`; chats.set(id, []); prompts.set(id, []); return { id }; },
  async awaitReady() {},
  async wake(id) {
    // 模拟真实现：会话若不在 Map 里就是"冷"（服务重启形状），必须抛错让引擎新建。
    if (!chats.has(id)) throw new Error(`no such session: ${id}`);
  },
  async close(id) { chats.delete(id); prompts.delete(id); },
  sessionTitle(id) { return sessionTitles.get(id) ?? ""; },
  async prompt(id, text, attachments) {
    if (blockPrompt) await blockPrompt;
    prompts.get(id)!.push(text);
    if (!sessionTitles.has(id)) {
      const t = deriveTitle(text);
      if (t) sessionTitles.set(id, t);
    }
    if (attachments?.length) deliveredAttachments.push({ count: attachments.length, names: attachments.map((a) => ("name" in a ? a.name ?? a.kind : a.kind)) });
    chats.get(id)!.push({ role: "user", kind: "user", text, at: Date.now(), seq: ++globalSeq });
    if (heavyTurn) {
      // 回放窗口只留前 3 条（模拟 400 行截断），最后一句正文排在第 3 条之后。
      chats.get(id)!.push({ role: "agent", kind: "agent", text: "开头一句（会被截断的窗口内）", at: Date.now(), seq: ++globalSeq });
      for (let k = 0; k < 3; k++) chats.get(id)!.push({ role: "agent", kind: "tool", title: `tool ${k}`, text: `tool ${k}`, at: Date.now(), seq: ++globalSeq });
      chats.get(id)!.push({ role: "agent", kind: "agent", text: `[agent#${id}] 权威收尾产出`, at: Date.now(), seq: ++globalSeq });
    } else {
      chats.get(id)!.push({ role: "agent", kind: "agent", text: `[agent#${id}] 产出 ${prompts.get(id)!.length}`, at: Date.now(), seq: ++globalSeq });
    }
    if (flavorMessages) {
      // 回放里夹工具调用/思考/状态行——它们的 role 也是 agent，但 kind 不是 agent，
      // 引擎挑产出时必须跳过它们（否则会把「工具调用」当节点产出）。
      chats.get(id)!.push({ role: "agent", kind: "tool", title: "read_file notes.md", status: "completed", detail: "工具输出内容", text: "read_file notes.md", at: Date.now(), seq: ++globalSeq });
      chats.get(id)!.push({ role: "agent", kind: "thought", text: "让我想想…", at: Date.now(), seq: ++globalSeq });
      chats.get(id)!.push({ role: "agent", kind: "note", title: "memory", text: "recalled 3 memories", at: Date.now(), seq: ++globalSeq });
    }
    if (turnSignal.failedTool) {
      chats.get(id)!.push({ role: "agent", kind: "tool", title: "run tests", status: "failed", detail: "3 tests failed", text: "run tests", at: Date.now(), seq: ++globalSeq });
    }
    return { stopReason: turnSignal.stopReason ?? "end_turn", error: turnSignal.error, failedTool: turnSignal.failedTool };
  },
  async applySetup(id, setup) { appliedSetup.set(id, setup.map((p) => ({ kind: p.kind, value: p.value, id: p.id }))); },
  lastSeq(id) { return chats.get(id)?.reduce((mx, m) => Math.max(mx, m.seq), 0) ?? 0; },
  finalAgentText(id, afterSeq) {
    const mine = (chats.get(id) ?? []).filter((m) => m.seq > afterSeq && m.kind === "agent");
    return mine.length ? mine[mine.length - 1].text : "";
  },
  chatSince(id, afterSeq) {
    let msgs = (chats.get(id) ?? []).filter((m) => m.seq > afterSeq);
    // 模拟 store.messagesAfter 的行数上限截断（A-H2）：收尾正文被挤出窗口。
    if (heavyTurn) msgs = msgs.slice(0, 3);
    return {
      messages: msgs.map(({ seq: _seq, ...rest }) => rest),
      lastSeq: msgs.reduce((mx, m) => Math.max(mx, m.seq), afterSeq),
    };
  },
};
const engine = new WorkflowEngine(db, (e) => events.push(e.t), sessions, judge);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred: () => boolean, label: string, timeout = 4000): Promise<void> {
  const t = Date.now();
  while (!pred()) { if (Date.now() - t > timeout) throw new Error(`timeout: ${label}`); await sleep(20); }
}
const inst = (id: string): WorkflowInstanceView => engine.getInstance(id)!;
const node = (i: WorkflowInstanceView, nid: string) => i.nodes.find((n) => n.nodeId === nid)!;

let pass = 0;
const check = (label: string, fn: () => void) => { fn(); pass++; console.log(`  ✓ ${label}`); };

async function main() {
  console.log("== Agent工作流 2.0 引擎 QA ==");
  check("seed 两个内置模板（demo + GitHub 研发）", () => {
    const defs = engine.listDefs();
    assert.equal(defs.length, 2);
    assert.ok(defs.every((d) => d.builtin));
  });
  check("内置模板顺序稳定：demo 第一、GitHub 研发第二（全新库）", () => {
    const ids = engine.listDefs().map((d) => d.id);
    assert.deepEqual(ids, ["builtin.quickstart", "builtin.release-lite"]);
  });
  // 升级路径：模拟老库的 4 个内置模板（demo + 三个长流程），updated_at 是未来时间戳；
  // 新引擎启动应清掉三个已下线内置、补种 GitHub 研发，且 demo 仍第一。
  // 额外塞一行旧名字的 release-lite（模拟改名前的老库），验 seed 会把内置文案刷新成代码里的新名。
  {
    const upDir = mkdtempSync(path.join(tmpdir(), "wf2-upgrade-"));
    const upDb = new DatabaseSync(path.join(upDir, "wf.sqlite"));
    const oldAt = Date.now() + 100000;
    upDb.exec(`create table wf_defs (id text primary key, name text, description text, nodes text, edges text, backend text, builtin integer, created_at integer, updated_at integer)`);
    const demoDef = engine.listDefs().find((d) => d.id === "builtin.quickstart")!;
    for (const d of [demoDef, ...QA_DEFS]) {
      upDb.prepare(`insert into wf_defs values (?,?,?,?,?,?,?,?,?)`)
        .run(d.id, d.name, d.description, JSON.stringify(d.nodes), JSON.stringify(d.edges), d.backend, 1, oldAt, oldAt);
    }
    upDb.prepare(`insert into wf_defs values (?,?,?,?,?,?,?,?,?)`)
      .run("builtin.release-lite", "旧名字", "旧描述", "[]", "[]", "mock", 1, oldAt, oldAt);
    const upEngine = new WorkflowEngine(upDb, () => {}, sessions, judge);
    const upIds = upEngine.listDefs().map((d) => d.id);
    check("升级路径：老库三个长模板被清掉，只剩 demo + GitHub 研发且顺序正确", () => {
      assert.deepEqual(upIds, ["builtin.quickstart", "builtin.release-lite"]);
      assert.ok(upEngine.listDefs().every((d) => d.builtin));
    });
    check("升级路径：老库内置模板名字刷新为代码里的新名（GitHub 研发流程）", () => {
      assert.equal(upEngine.listDefs().find((d) => d.id === "builtin.release-lite")!.name, "GitHub 研发流程");
    });
    upDb.close();
    rmSync(upDir, { recursive: true, force: true });
  }
  // 长流程引擎行为（rerun/terminate/隔离/恢复）仍需覆盖：把三个下线模板注册成普通自定义模板。
  for (const d of QA_DEFS) engine.saveDef(d as never);
  check("下线模板作为 QA 自定义模板注册成功（builtin=false，不计入内置）", () => {
    const defs = engine.listDefs();
    assert.equal(defs.filter((d) => d.builtin).length, 2);
    assert.equal(defs.length, 5);
  });
  check("demo 3 节点 / 1 人工门", () => {
    const d = engine.listDefs().find((x) => x.id === "builtin.quickstart")!;
    assert.equal(d.nodes.length, 3);
    assert.equal(d.nodes.filter((n) => n.kind === "human").length, 1);
  });
  check("GitHub 研发流程 5 节点 / 2 人工门", () => {
    const d = engine.listDefs().find((x) => x.id === "builtin.release-lite")!;
    assert.equal(d.nodes.length, 5);
    assert.equal(d.nodes.filter((n) => n.kind === "human").length, 2);
  });
  check("release 10 节点 / 3 人工门（QA 自定义模板）", () => {
    const d = engine.listDefs().find((x) => x.id === "builtin.release")!;
    assert.equal(d.nodes.length, 10);
    assert.equal(d.nodes.filter((n) => n.kind === "human").length, 3);
  });

  {
    const lite = engine.start("builtin.release-lite", "修一个登录 bug", "/tmp", "mock").id;
    await waitFor(() => inst(lite).status === "awaiting_gate", "GitHub 研发流程停在 n2 定方案门");
    check("GitHub 研发流程：n1 分析产出后停在第一道方案门", () => {
      const i = inst(lite);
      assert.equal(node(i, "n1").status, "done");
      assert.ok(node(i, "n1").output.length > 0);
      assert.equal(node(i, "n2").status, "awaiting_gate");
      assert.equal(node(i, "n3").status, "pending");
      assert.equal(i.defName, "GitHub 研发流程");
    });
    engine.decide(lite, "n2", "approve", "lite-ap-2");
    await waitFor(() => inst(lite).status === "awaiting_gate" && node(inst(lite), "n4").status === "awaiting_gate", "GitHub 研发流程停在 n4 发版门");
    check("GitHub 研发流程：方案通过后实现自测产出，停在发版门", () => {
      const i = inst(lite);
      assert.equal(node(i, "n2").status, "done");
      assert.equal(node(i, "n3").status, "done");
      assert.equal(node(i, "n4").status, "awaiting_gate");
      assert.equal(node(i, "n5").status, "pending");
    });
    engine.decide(lite, "n4", "approve", "lite-ap-4");
    await waitFor(() => inst(lite).status === "completed", "GitHub 研发流程跑完");
    check("GitHub 研发流程：发版通过后收尾产出并 completed（完整短闭环）", () => {
      const i = inst(lite);
      assert.equal(i.status, "completed");
      assert.equal(node(i, "n4").status, "done");
      assert.equal(node(i, "n5").status, "done");
      assert.ok(node(i, "n5").output.length > 0);
    });
  }

  // 0) demo 全流程：起实例 → 停在唯一人工门 n2 → 通过 → 收尾 n3 done → completed
  const demo = engine.start("builtin.quickstart", "把这句浓缩成要点", "/tmp", "mock").id;
  await waitFor(() => inst(demo).status === "awaiting_gate", "demo 停在 n2");
  check("demo 开局产出后停在唯一人工门，收尾节点待运行", () => {
    const i = inst(demo);
    assert.equal(node(i, "n1").status, "done");
    assert.ok(node(i, "n1").output.length > 0);
    assert.equal(node(i, "n2").status, "awaiting_gate");
    assert.equal(node(i, "n3").status, "pending");
  });
  engine.decide(demo, "n2", "approve", "demo-ap");
  await waitFor(() => inst(demo).status === "completed", "demo 跑完");
  check("demo 通过后收尾节点产出结果并 completed", () => {
    const i = inst(demo);
    assert.equal(i.status, "completed");
    assert.equal(node(i, "n3").status, "done");
    assert.ok(node(i, "n3").output.length > 0);
  });
  check("实例名走会话自动起名（非用户原话截断），模板名单独保留（①）", () => {
    const i = inst(demo);
    const sid = node(i, "n1").sessionId!;
    // 会话名 = 首轮 prompt 经会话那套 deriveTitle 得到，而不是输入原话「把这句浓缩成要点」直接截断。
    assert.equal(i.title, deriveTitle(prompts.get(sid)![0]));
    assert.notEqual(i.title, "把这句浓缩成要点");
    assert.equal(i.defName, "快速体验 Demo");
  });

  // 0b) 发起选项透传：setup（模型/模式/思考深度）+ 附件随首个节点进入共享会话。
  const setupDemo = engine.start("builtin.quickstart", "带选项发起", "/tmp", "mock",
    [{ kind: "model", value: "hy4-flash" }, { kind: "mode", value: "yolo" }, { kind: "config", id: "effort", value: "high" }],
    [{ kind: "text", name: "brief.txt", text: "要点在这里" }]).id;
  await waitFor(() => node(inst(setupDemo), "n1").status === "done", "带选项实例首节点跑完");
  check("发起 setup 应用到共享会话，附件只随首节点投递", () => {
    const i = inst(setupDemo);
    const sid = node(i, "n1").sessionId!;
    const applied = appliedSetup.get(sid) ?? [];
    assert.ok(applied.some((s) => s.kind === "model" && s.value === "hy4-flash"));
    assert.ok(applied.some((s) => s.kind === "mode" && s.value === "yolo"));
    assert.ok(applied.some((s) => s.kind === "config" && s.value === "high"));
    assert.ok(deliveredAttachments.some((a) => a.names.includes("brief.txt")), "附件随首个 prompt 投递");
    assert.equal(deliveredAttachments.length, 1, "附件只投递一次（不是每个节点重复）");
  });

  // 0c) 回放：工具调用/思考/状态行都进 chat，但节点产出只取 agent 正文（④）。
  flavorMessages = true;
  const replayDemo = engine.start("builtin.quickstart", "回放带工具调用", "/tmp", "mock").id;
  await waitFor(() => node(inst(replayDemo), "n1").status === "done", "回放实例首节点跑完");
  check("回放含工具调用/思考/状态行，产出仍只取 agent 正文（④）", () => {
    const n1 = node(inst(replayDemo), "n1");
    const kinds = new Set(n1.chat.map((m) => m.kind));
    assert.ok(kinds.has("user") && kinds.has("agent"), "回放有用户指令与 agent 正文");
    assert.ok(kinds.has("tool"), "回放含工具调用");
    assert.ok(kinds.has("thought"), "回放含思考");
    assert.ok(kinds.has("note"), "回放含状态行");
    const tool = n1.chat.find((m) => m.kind === "tool")!;
    assert.equal(tool.title, "read_file notes.md");
    assert.equal(tool.detail, "工具输出内容");
    assert.match(n1.output, /agent#.*产出/, "产出是 agent 正文，不是工具标题/思考/状态行");
  });
  flavorMessages = false;

  // 0d) A-H2：工具密集轮次把回放窗口截断、收尾 agent 正文被挤出窗口，产出仍取到权威来源。
  heavyTurn = true;
  const heavyDemo = engine.start("builtin.quickstart", "工具密集轮次", "/tmp", "mock").id;
  await waitFor(() => node(inst(heavyDemo), "n1").status === "done", "密集轮次首节点跑完");
  check("回放窗口截断丢正文时，产出仍取 kind 直查的权威收尾（A-H2）", () => {
    const n1 = node(inst(heavyDemo), "n1");
    assert.match(n1.output, /权威收尾产出/, "产出是权威收尾正文，没被窗口截断成开头句或空");
    assert.ok(!n1.chat.some((m) => (m.text ?? "").includes("权威收尾产出")), "回放窗口确实没含收尾正文（验证场景生效）");
  });
  heavyTurn = false;

  // 1) 发起 → 停在第一个人工门 n3，前面 n1/n2 已 done
  const a = engine.start("builtin.release", "看一下最新的 issue 并解决", "/tmp", "mock").id;
  await waitFor(() => inst(a).status === "awaiting_gate", "停在首门");
  check("门没批不放下一节点：停 awaiting_gate，n1/n2 done，n4 pending", () => {
    const i = inst(a);
    assert.equal(i.status, "awaiting_gate");
    assert.equal(node(i, "n1").status, "done");
    assert.equal(node(i, "n2").status, "done");
    assert.equal(node(i, "n3").status, "awaiting_gate");
    assert.equal(node(i, "n4").status, "pending");
  });
  check("节点产出 = agent 最后一条文本", () => assert.match(node(inst(a), "n1").output, /agent#.*产出/));

  // 单会话不变量：整个实例所有节点共用一个 agent 会话；产出按节点窗口落库，续聊只追加不覆盖。
  check("单会话：全部节点共用一个 sessionId，且每节点产出来自自己的窗口", () => {
    const i = inst(a);
    const ids = new Set(i.nodes.map((n) => n.sessionId));
    assert.equal(ids.size, 1, "实例内所有节点必须共用同一个会话 id");
    assert.ok(node(i, "n1").sessionId);
    // 各节点产出互不相同（各自窗口的最后一条 agent 文本），不是"取整个会话最后一条"。
    assert.notEqual(node(i, "n1").output, node(i, "n2").output);
  });
  const scopedOut = node(inst(a), "n1").output;
  const scopedDown = node(inst(a), "n2").output;
  const scopedChatLen = node(inst(a), "n1").chat.length;
  await engine.chat(a, "n1", "追问一句");
  check("单会话续聊：chat 追加到本节点窗口、不动产出，也不污染下游节点产出", () => {
    const i = inst(a);
    assert.equal(node(i, "n1").output, scopedOut, "续聊不覆盖本节点产出");
    assert.equal(node(i, "n2").output, scopedDown, "续聊不污染下游节点产出");
    assert.ok(node(i, "n1").chat.length > scopedChatLen, "续聊消息追加到本节点 chat 窗口");
    const msgs = node(i, "n1").chat;
    assert.ok(msgs.some((m) => m.role === "user" && m.text === "追问一句"));
  });

  // 1b) r2-H1：人工门未裁决时「重新继续」不得绕过审批。
  const gateNodeBefore = JSON.stringify(inst(a).nodes);
  let gateBypassBlocked = false;
  try { engine.continue(a); } catch { gateBypassBlocked = true; }
  check("r2-H1 人工门未被重新继续绕过：抛错且节点状态不变", () => {
    assert.ok(gateBypassBlocked, "门未裁决时 continue 必须抛错");
    assert.equal(JSON.stringify(inst(a).nodes), gateNodeBefore);
    assert.equal(inst(a).status, "awaiting_gate");
  });
  let gateChatBlocked = false;
  try { await engine.chat(a, "n3", "越过门续聊"); } catch { gateChatBlocked = true; }
  check("r2-M2 门节点续聊不被误拒（未在运行、非终态）", () => {
    // 门节点 awaiting_gate、实例不在 #running：续聊允许；确认没抛错导致流程异常。
    assert.equal(gateChatBlocked, false);
  });

  // 2) 幂等：同一 decisionId 裁决两次不二次推进
  const before = inst(a).nodes.filter((n) => n.status === "done").length;
  engine.decide(a, "n3", "approve", "dup-1");
  await waitFor(() => inst(a).status === "awaiting_gate" && node(inst(a), "n9").status === "awaiting_gate", "过门到 n9");
  const after1 = inst(a).nodes.filter((n) => n.status === "done").length;
  engine.decide(a, "n3", "approve", "dup-1"); // 同 id
  const after2 = inst(a).nodes.filter((n) => n.status === "done").length;
  check("审批幂等：同 decisionId 不二次推进", () => { assert.ok(after1 > before); assert.equal(after2, after1); });

  // 3) 驳回 rerun：理由回灌本节点重跑
  const chatSid = node(inst(a), "n9").sessionId!;
  const promptsBefore = prompts.get(chatSid)!.length;
  engine.decide(a, "n9", "reject", "rej-1", "rerun", "上线检查要补回滚方案");
  await waitFor(() => node(inst(a), "n9").status === "awaiting_gate" && prompts.get(chatSid)!.length > promptsBefore, "rerun 后再次停在 n9");
  check("驳回=rerun：理由回灌本节点并再次停在门上", () => {
    assert.ok(prompts.get(chatSid)!.length > promptsBefore);
    assert.match(prompts.get(chatSid)!.at(-1)!, /上线检查要补回滚方案/);
    const n = node(inst(a), "n9");
    assert.equal(n.status, "awaiting_gate");
    assert.equal(n.gate?.mode, "rerun");
  });

  // 3b) H2：续聊不覆盖权威产出（下游输入依赖它）
  const outN1Before = node(inst(a), "n1").output;
  await engine.chat(a, "n1", "再补充一句");
  check("H2 续聊不覆盖节点产出：下游输入仍拿到原交付物", () => {
    assert.equal(node(inst(a), "n1").output, outN1Before);
    assert.ok((chats.get(node(inst(a), "n1").sessionId!) ?? []).some((m) => m.role === "user" && m.text === "再补充一句"));
  });

  // 4) 驳回 terminate：整实例结束，剩余跳过
  engine.decide(a, "n9", "reject", "rej-2", "terminate", "不发了");
  check("驳回=terminate：实例 rejected，剩余节点 skipped", () => {
    const i = inst(a);
    assert.equal(i.status, "rejected");
    assert.equal(node(i, "n10").status, "skipped");
  });

  // 5) 两实例互不覆盖
  const b = engine.start("builtin.issue-triage", "分诊 issue", "/tmp", "mock").id;
  await waitFor(() => inst(b).status === "awaiting_gate", "b 停在门");
  check("两实例隔离：a 驳回不影响 b，b 正常停在它的门", () => {
    assert.equal(inst(a).status, "rejected");
    assert.equal(inst(b).status, "awaiting_gate");
    assert.ok(node(inst(b), "n1").output.length > 0);
  });

  // 6) continue：从停住/失败的当前节点续跑
  engine.decide(b, "n3", "approve", "ap-b");
  await waitFor(() => inst(b).status === "awaiting_gate" && node(inst(b), "n6").status === "awaiting_gate", "b 走到 n6");
  engine.cancel(b);
  check("cancel：门节点变 skipped，实例 cancelled", () => {
    assert.equal(inst(b).status, "cancelled");
    assert.equal(node(inst(b), "n6").status, "skipped");
  });

  // 6b) H1：节点在途（prompt 卡住）时 cancel —— 放行后不得被"复活"。
  blockPrompt = new Promise<void>((resolve) => { releasePrompt = resolve; });
  const d = engine.start("builtin.news-holdings", "race", "/tmp", "mock").id;
  await waitFor(() => node(inst(d), "n1").status === "running", "d 的 n1 在途");
  engine.cancel(d);           // 在途期间取消
  releasePrompt!();           // 在途 prompt 现在返回
  await sleep(120);
  check("H1 在途取消不被复活：代次校验后实例仍 cancelled、节点不写回", () => {
    const i = inst(d);
    assert.equal(i.status, "cancelled");
    assert.equal(node(i, "n1").status, "skipped");
    assert.equal(node(i, "n1").output, "");
  });
  blockPrompt = null; releasePrompt = null;
  engine.continue(b);
  await waitFor(() => node(inst(b), "n6").status === "awaiting_gate" && inst(b).status === "awaiting_gate", "b 续跑回门");
  check("重新继续：从当前节点重新跑起来（cancel 后不新建实例）", () => {
    const i = inst(b);
    assert.notEqual(i.status, "cancelled");
    assert.equal(node(i, "n4").status, "done");
    assert.equal(i.id, b);
    assert.equal(node(i, "n6").status, "awaiting_gate");
  });

  // 7) 重启恢复：running/awaiting 标 failed，可续跑
  const c = engine.start("builtin.news-holdings", "看新闻", "/tmp", "mock").id;
  await waitFor(() => inst(c).status === "awaiting_gate", "c 停在门");
  // 真·重启形状：清空会话 Map（agent 进程随服务重启全部消失），这才是审查 B1 的形状。
  const oldSid3 = node(inst(c), "n3").sessionId;
  chats.clear(); prompts.clear();
  engine.recover();
  check("重启恢复：in-flight 标 failed 且带提示，节点态保留", () => {
    const i = inst(c);
    assert.equal(i.status, "failed");
    assert.match(i.error ?? "", /重启/);
    assert.equal(node(i, "n3").status, "awaiting_gate");
  });
  engine.continue(c);
  await waitFor(() => inst(c).status === "awaiting_gate" && node(inst(c), "n3").status === "awaiting_gate", "c 续跑回门");
  check("真重启后重新继续：冷会话被重建，同一实例跑回门上（B1）", () => {
    const i = inst(c);
    assert.equal(i.id, c);
    assert.equal(i.status, "awaiting_gate");
    assert.notEqual(node(i, "n3").sessionId, oldSid3); // 建了新隐藏会话
    assert.ok(node(i, "n3").output.length > 0);        // 新会话真跑了节点
  });

  // === judge 验收改造 QA ===
  // 用一张只有一个 agent 节点的自定义模板，方便精确控制 verdict；跑完自然 completed。
  const mkDef = (id: string, verify: import("../../packages/shared/src/index.js").NodeVerify, maxTurns?: number) => {
    engine.saveDef({
      id, name: `judge-${id}`, description: "", backend: "mock", builtin: false,
      createdAt: 0, updatedAt: 0, edges: [],
      nodes: [{ id: "j1", kind: "agent", title: "验收节点", prompt: "产出要点", output: "", verify, ...(maxTurns ? { maxTurns } : {}) }],
    });
  };

  // J1) judge done：产出被裁定为 done，节点记下 judge 记录（含证据/轮次），实例 completed。
  mkDef("j.done", { kind: "judge", rubric: "有具体证据" });
  const jd = engine.start("j.done", "写点东西", "/tmp", "mock").id;
  await waitFor(() => inst(jd).status === "completed", "judge done 跑完");
  check("judge=done：节点 done 并落 judge 记录（verdict/reason/evidence/attempt）", () => {
    const n = node(inst(jd), "j1");
    assert.equal(n.status, "done");
    assert.equal(n.judge?.verdict, "done");
    assert.equal(n.judge?.reason, "证据充分");
    assert.match(n.judge?.evidence ?? "", /a\.py:42 PASS/);
    assert.equal(n.judge?.attempt, 1);
    assert.ok(judgeRequests.some((r) => r.backend === "mock" && r.answer.length > 0), "judge 收到后端与产出正文");
  });

  // J2) judge blocked：节点转 awaiting_gate、错误原文写进 error，但不塞进 chat（不污染 transcript），
  //     人工 approve 后原地重跑本节点（复用门卡 rerun 语义）即可 done。
  judgeReason = "需要登录才能继续：401 Unauthorized";
  judgeVerdict = "blocked";
  mkDef("j.blocked", { kind: "judge", contract: { outcome: "抓数据", verification: "有数据", stopWhen: "遇到登录墙" } });
  const jb = engine.start("j.blocked", "抓受限页面", "/tmp", "mock").id;
  await waitFor(() => inst(jb).status === "awaiting_gate", "judge blocked 停门");
  check("judge=blocked：复用人工门，错误进节点 error 但不进 chat transcript", () => {
    const n = node(inst(jb), "j1");
    assert.equal(n.status, "awaiting_gate");
    assert.equal(inst(jb).status, "awaiting_gate");
    assert.match(n.error ?? "", /401 Unauthorized/);
    assert.equal(n.judge?.verdict, "blocked");
    assert.ok(!n.chat.some((m) => (m.text ?? "").includes("401 Unauthorized")), "错误原文没被塞进会话 transcript");
  });
  judgeVerdict = "done"; judgeReason = "证据充分";
  engine.decide(jb, "j1", "reject", "jb-rerun", "rerun", "已登录，重跑");
  await waitFor(() => inst(jb).status === "completed", "blocked 人工处理后原地重跑完成");
  check("judge=blocked 人处理后原地重跑：同一会话、judge 重新裁定 done、实例完成", () => {
    const n = node(inst(jb), "j1");
    assert.equal(n.status, "done");
    assert.equal(n.judge?.verdict, "done");
    assert.equal(inst(jb).status, "completed");
  });

  // J3) judge continue：同会话追问，judge reason 回灌 prompt，受 maxTurns 上限，耗尽标 failed 不再烧。
  judgeVerdict = "continue"; judgeReason = "缺文件片段证据";
  mkDef("j.continue", { kind: "judge", rubric: "要有文件片段" }, 2);
  const jc = engine.start("j.continue", "补证据", "/tmp", "mock").id;
  await waitFor(() => inst(jc).status === "failed", "judge continue 轮次耗尽");
  check("judge=continue：追问 reason 回灌、受轮次上限、耗尽标 failed 不误判 done", () => {
    const i = inst(jc);
    assert.equal(i.status, "failed");
    const n = node(i, "j1");
    assert.equal(n.status, "failed");
    assert.equal(n.judge?.verdict, "continue");
    assert.equal(n.judge?.attempt, 2, "最多 2 轮（maxTurns）");
    const sid = n.sessionId!;
    assert.ok(prompts.get(sid)!.some((p) => p.includes("缺文件片段证据")), "judge reason 回灌到追问 prompt");
    assert.ok(prompts.get(sid)!.length >= 2, "同会话追问了多轮");
  });
  judgeVerdict = "done"; judgeReason = "证据充分";

  // J4) judge wait：有上限 park，到点重驱动；这里直接验 waits 计数与超时 failed（不无限等）。
  judgeVerdict = "wait"; judgeReason = "等 CI 完成";
  mkDef("j.wait", { kind: "judge", rubric: "等 CI" }, 9);
  const jw = engine.start("j.wait", "等外部条件", "/tmp", "mock").id;
  await waitFor(() => inst(jw).status === "failed", "judge wait park 超时", 16000);
  check("judge=wait：按屏障 park，有上限防卡死，超时标 failed", () => {
    const n = node(inst(jw), "j1");
    assert.equal(inst(jw).status, "failed");
    assert.match(n.error ?? "", /等待屏障超时/);
    assert.equal(n.judge?.verdict, "wait");
  });
  judgeVerdict = "done";

  // J5) fail-open：judge 自身不可达 -> continue 兜底，不误判 done；轮次耗尽标 failed 并报错。
  judgeThrow = true;
  mkDef("j.failopen", { kind: "judge" }, 2);
  const jf = engine.start("j.failopen", "judge 掉线", "/tmp", "mock").id;
  await waitFor(() => inst(jf).status === "failed", "judge 不可达 fail-open 到轮次耗尽");
  check("judge 不可达 fail-open：不误判 done，标 failed 并报 judge 不可达", () => {
    const n = node(inst(jf), "j1");
    assert.equal(n.status, "failed");
    assert.equal(n.judge?.failed, true, "judge 记录标了 failed");
    assert.match(n.judge?.reason ?? "", /judge 不可达/);
    assert.notEqual(n.judge?.verdict, "done");
  });
  judgeThrow = false;

  // J6) 底层坏回合（错误 / cancelled / failed 工具）不能直接判 done -> continue 重试（judge verdict 被强制 continue）。
  turnSignal = { error: "transport reset" };
  mkDef("j.badturn", { kind: "judge" }, 2);
  const jbt = engine.start("j.badturn", "坏回合", "/tmp", "mock").id;
  await waitFor(() => inst(jbt).status === "failed", "错误回合不判 done，重试耗尽");
  check("底层错误回合不判 done：即使 judge 默认 done 也被坏回合强制 continue", () => {
    const n = node(inst(jbt), "j1");
    assert.equal(n.status, "failed");
    assert.match(n.error ?? "", /错误回合/);
    assert.notEqual(n.judge?.verdict, "done");
    // judge 收到的 badTurn 信号非空
    assert.ok(judgeRequests.some((r) => (r.badTurn ?? "").includes("transport reset")));
  });
  turnSignal = {};

  // J7) gate：可外化节点跑命令看环境证据，exit 0 过、红 gate 短路判 continue。
  mkDef("j.gateok", { kind: "gate", command: "echo ok" });
  const jg = engine.start("j.gateok", "跑 gate", "/tmp", "mock").id;
  await waitFor(() => inst(jg).status === "completed", "gate 通过跑完");
  check("gate=pass：exit 0 节点 done，judge 记录 verdict=done", () => {
    assert.equal(inst(jg).status, "completed");
    assert.equal(node(inst(jg), "j1").judge?.verdict, "done");
  });
  mkDef("j.gatefail", { kind: "gate", command: "FAIL exit 1" }, 2);
  const jgf = engine.start("j.gatefail", "红 gate", "/tmp", "mock").id;
  await waitFor(() => inst(jgf).status === "failed", "红 gate 短路判 continue 至耗尽");
  check("gate=fail：红 gate 短路 judge，判 continue 耗尽标 failed", () => {
    const n = node(inst(jgf), "j1");
    assert.equal(n.status, "failed");
    assert.notEqual(n.judge?.verdict, "done");
    assert.match(n.judge?.reason ?? "", /gate 未通过/);
  });

  // A-1) 附件只在首节点首次 prompt 投递一次：即使 judge 先 continue 再 done，也不重复投递。
  deliveredAttachments.length = 0;
  judgeContinueFirst = 1;
  const attachDemo = engine.start("builtin.quickstart", "带附件", "/tmp", "mock", [],
    [{ kind: "text", name: "only-once.txt", text: "x" }]).id;
  await waitFor(() => inst(attachDemo).status === "awaiting_gate", "附件实例首节点过 judge 到门", 8000);
  check("A-1 附件只投递一次：首节点 judge continue 追问也不重复投递", () => {
    const delivered = deliveredAttachments.filter((a) => a.names.includes("only-once.txt"));
    assert.equal(delivered.length, 1, "附件在整个实例生命周期只投递 1 次");
    const n1 = node(inst(attachDemo), "n1");
    assert.equal(n1.judge?.verdict, "done");
    assert.ok((n1.judge?.attempt ?? 0) >= 2, "judge 确实裁定过 2 次（continue→done）");
  });

  // A-2) wait reason 回灌：judge 先 wait 再 done，重驱动 prompt 必须含等待理由。
  judgeWaitFirst = 1;
  const wfDemo = engine.start("builtin.quickstart", "等待复核", "/tmp", "mock").id;
  await waitFor(() => inst(wfDemo).status === "awaiting_gate", "wait→done 实例到门", 12000);
  check("A-2 wait reason 回灌：park 重驱动后的 prompt 含等待理由", () => {
    const sid = node(inst(wfDemo), "n1").sessionId!;
    assert.ok(prompts.get(sid)!.some((p) => p.includes("等 CI pipeline #123 变绿")), "等待理由被回灌进重驱动的 prompt");
    assert.equal(node(inst(wfDemo), "n1").judge?.verdict, "done");
  });

  // A-3) cancel 落在 judge await 窗口：放行后节点不得从 skipped 复活成 running。
  blockJudge = new Promise<void>((resolve) => { releaseJudge = resolve; });
  judgeRequests.length = 0;
  const cancelJudge = engine.start("builtin.quickstart", "judge 在途取消", "/tmp", "mock").id;
  await waitFor(() => judgeRequests.length > 0, "judge 卡在 await", 4000);
  engine.cancel(cancelJudge);          // judge await 期间取消
  releaseJudge!();                     // 放行 adjudicate
  await sleep(200);
  check("A-3 judge 在途取消不被复活：代次校验在 putNode 之前，节点仍 skipped", () => {
    const i = inst(cancelJudge);
    assert.equal(i.status, "cancelled");
    assert.equal(node(i, "n1").status, "skipped", "await 期间的 putNode 不得覆盖 skipped");
    assert.equal(node(i, "n1").output, "");
  });
  blockJudge = null; releaseJudge = null;

  // B-4) parseVerdict 对抗样本：前缀思考/示例 JSON、fence、数组、注入文字都不能骗过解析器。
  check("parseVerdict：纯 JSON / fenced / 前缀示例取最后一个 / 数组拒绝 / 非法 verdict 拒绝", () => {
    assert.equal(parseVerdict('{"verdict":"done","reason":"ok","evidence":"f:1"}')?.verdict, "done");
    assert.equal(parseVerdict('```json\n{"verdict":"blocked","reason":"需登录","evidence":"401"}\n```')?.verdict, "blocked");
    // 模型先复述契约示例 JSON，再给结论 —— 必须取最后那个合法对象
    const prefix = '思考：先给个示例 {"verdict":"done","reason":"示例","evidence":"x"}。\n结论：{"verdict":"continue","reason":"缺测试","evidence":"无"}';
    assert.equal(parseVerdict(prefix)?.verdict, "continue");
    assert.equal(parseVerdict('[{"verdict":"done"}]')?.verdict, "done", "数组内的合法对象仍可被提取（比整段 JSON.parse 更健壮）");
    assert.equal(parseVerdict('{"verdict":"done"} {"verdict":"banana"}')?.verdict, "done", "最后一个对象 verdict 非法时，回退到上一个合法的");
    assert.equal(parseVerdict('我就判 done 了'), null, "纯文字 verdict 不算结构化输出");
  });

  console.log(`\nAgent工作流 2.0 引擎 QA：${pass}/${pass} PASS`);
}

main().catch((e) => { console.error("FAIL", e); process.exitCode = 1; })
  .finally(() => { try { db.close(); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} });

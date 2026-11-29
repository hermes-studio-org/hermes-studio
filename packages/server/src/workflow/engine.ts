/**
 * Agent工作流 2.0 引擎 —— 服务端状态机 + 节点隐藏 agent 会话编排。
 *
 * 边界（硬需求）：
 *  - Agent工作流与会话列表脱钩。每个节点在自己的隐藏会话（system session）里跑，不进 rail。
 *  - 服务端只管：拓扑推进、节点产出落库、人工门、放行权、驳回后续（rerun/terminate）、继续续跑。
 *  - 节点里的智能由后端 agent 提供：一次节点 = 对隐藏会话的一次 prompt，agent 调模型/工具。
 *  - 后续节点输入 = 上游节点产出自动拼接（暂不做复杂表单）。
 *  - 重启：in-flight 实例标 failed，可「重新继续」从当前节点人工续跑，不留孤儿。
 *
 * 独立 DB（workflow.sqlite）三张表；对现有代码只有 index.ts 的薄接缝。
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  GateRejectMode, PromptAttachment, WorkflowInstanceView, WorkflowNodeDef, WorkflowNodeRunView,
  WorkflowChatMessage, JudgeContract, JudgeVerdict, NodeVerify, NodeJudgeView, TurnOutcome,
} from "../../../shared/src/index.js";

type Emitter = (evt: import("../../../shared/src/index.js").ServerEvent) => void;
/** 发起时从新建会话输入区带过来的模型/模式/思考深度选择。 */
export interface WorkflowSetupPick { kind: "model" | "mode" | "config"; value: string; id?: string }
/** judge 裁定请求：只喂文本证据，不给工具、不改状态（结构性隔离）。 */
export interface JudgeRequest {
  task: string;
  answer: string;
  evidence: string;
  contract?: JudgeContract;
  rubric?: string;
  model?: string;
  backend?: string;          // mock 后端走确定性 judge（dev/E2E 快且稳），真实后端才调 aux LLM
  attempt: number;
  badTurn?: string; // 底层信号：错误回合/失败工具/cancelled/refusal 的原文，judge 不得据此判 done
}
/** judge 裁定结果。 */
export interface JudgeResult { verdict: JudgeVerdict; reason: string; evidence: string; failed?: boolean }
/** 验收能力，由 index.ts 注入：gate 跑命令，judge 调独立 aux 模型。 */
export interface JudgeOps {
  gate(command: string, cwd: string, timeoutMs: number): Promise<{ pass: boolean; output: string }>;
  adjudicate(req: JudgeRequest): Promise<JudgeResult>;
}
/** 会话能力，由 index.ts 注入（mgr 实例）。整个实例共用一个隐藏会话。 */
export interface SessionOps {
  createHidden(backend: string, title: string, cwd: string): Promise<{ id: string }>;
  awaitReady(id: string): Promise<void>;
  /** 唤醒一个可能已冷/已随服务重启消失的会话：resume + awaitReady；失败则抛错由调用方新建。 */
  wake(id: string): Promise<void>;
  /** 在共享会话里跑一轮。attachments 只随实例首个节点的 prompt 投递。
   *  回传真实终止原因（cancelled/refusal/error），回合结束 ≠ 任务完成。 */
  prompt(id: string, text: string, attachments?: PromptAttachment[]): Promise<TurnOutcome>;
  /** 把发起时选的模型/模式/思考深度应用到新会话（best-effort，单项失败不影响流程）。 */
  applySetup(id: string, setup: WorkflowSetupPick[]): Promise<void>;
  /** 会话里当前最大消息 seq（取产出窗口的起点）。 */
  lastSeq(id: string): number;
  /** 读某个 prompt 之后新增的消息（全 kinds），供节点详情回放；lastSeq 推进到窗口末尾。 */
  chatSince(id: string, afterSeq: number): { messages: WorkflowChatMessage[]; lastSeq: number };
  /** 取 afterSeq 之后最新一条 agent 正文，作为节点产出的权威来源。
   *  与 chatSince 解耦：回放窗口有行数上限，工具密集的一轮可能几百行把最后一句正文挤出窗口；
   *  这里直按 kind 查库，不受回放窗口截断影响（审查 A-H2）。 */
  finalAgentText(id: string, afterSeq: number): string;
  /** 关闭隐藏会话（实例终止时释放 agent 进程）。 */
  close(id: string): Promise<void>;
  /** 共享会话当前的名字 —— 走会话那套自动起名（agent 按内容生成的会话标题）。
   *  实例标题直接取它；模板名另以 defName 小字标注。返回空表示会话还没生成名字。 */
  sessionTitle(id: string): string;
}

interface DefRow { id: string; name: string; description: string; nodes: string; edges: string; backend: string; builtin: number; created_at: number; updated_at: number }
interface InstRow {
  id: string; def_id: string; def_name: string; title: string; status: string; initial_input: string;
  cwd: string; backend: string; order: string; cursor: number; error: string | null;
  session_id: string | null; setup: string; attachments: string;
  created_at: number; updated_at: number;
}
interface NodeRow {
  id: string; instance_id: string; node_id: string; kind: string; title: string;
  status: string; session_id: string | null; output: string; input: string;
  gate: string | null; error: string | null; started_at: number | null; finished_at: number | null;
  chat: string; judge: string | null; attempt: number; waits: number; continues: number;
  feedback: string; updated_at: number;
}

const now = (): number => Date.now();

/** 回放里只有 agent 的正文才是节点产出；工具调用/思考/状态行不是（否则会把工具标题当产出）。
 *  兼容 QA fixture 里没有 kind 字段、只有 role 的消息。 */
const isAgentText = (m: WorkflowChatMessage): boolean =>
  (m.kind ?? (m.role === "user" ? "user" : "agent")) === "agent";

/**
 * 上下文护栏：上游产出/prompt 不能无限滚雪球。
 * 真实 agent 会把上游总结后再输出，但 mock 后端逐字回显整段输入——不加护栏时每个节点的
 * 输入约翻倍（实测 n1 0.9K → n2 2.7K → n3 3.7K → …），dev 上一个 10 节点流程会跑到几分钟。
 * 截断只影响「拿多少上游文本拼进 prompt」和「落库多少产出」，会话里的完整记录仍在。
 */
const MAX_UPSTREAM_CHARS = 160;
const MAX_INPUT_CHARS = 700;
const MAX_OUTPUT_CHARS = 500;
/** wait 屏障最多 park 几次（有上限防卡死）。 */
const MAX_WAITS = 3;
const clip = (s: string, n: number): string =>
  s.length <= n ? s : `${s.slice(0, n)}…（已截断，完整内容见节点会话）`;

/** 内置模板（精简后两个）：demo 放第一个（极简上手），第二个是完整但短版的研发流程。 */
const BUILTINS: import("../../../shared/src/index.js").WorkflowDefView[] = [
  {
    id: "builtin.quickstart", name: "快速体验 Demo", builtin: true,
    description: "3 节点 / 1 人工门，几十秒跑完：开局产出 → 人工看产出放行 → 收尾出结果。用来快速体验画布、发起实例、节点产出、人工门。",
    backend: "mock", createdAt: 0, updatedAt: 0,
    nodes: [
      { id: "n1", kind: "agent", title: "开局：做点小事", prompt: "根据初始输入做一件小事：把输入浓缩成一句不超过 30 字的要点摘要，并说明你做了什么。", output: "一句话摘要", position: { x: 40, y: 120 } },
      { id: "n2", kind: "human", title: "人工门：看产出放行", prompt: "展示上一步产出，请人工确认是否继续。", output: "已确认的摘要（待人确认）", position: { x: 300, y: 120 } },
      { id: "n3", kind: "agent", title: "收尾：出结果", prompt: "基于已确认的摘要，输出这次快速体验的最终结果：一句话结论加一句话说明。", output: "最终结果", position: { x: 560, y: 120 } },
    ],
    edges: [["n1","n2"],["n2","n3"]].map(([source, target], i) => ({ id: `e${i + 1}`, source, target })),
  },
  {
    id: "builtin.release-lite", name: "GitHub 研发流程", builtin: true,
    description: "5 节点 / 2 人工门：读 GitHub issue → 定方案(人) → 实现自测 → 发版确认(人) → 出发布说明。保留「方案确认」和「发版确认」两个决策点，把分析/review/测试/成型合并进实现节点，几十秒跑完一个完整研发闭环。",
    backend: "mock", createdAt: 0, updatedAt: 0,
    nodes: [
      { id: "n1", kind: "agent", title: "读 issue + 分析", prompt: "读取本次要处理的 issue，总结目标、验收标准、根因与影响面。", output: "目标/验收/根因摘要", position: { x: 40, y: 120 } },
      { id: "n2", kind: "human", title: "定方案确认", prompt: "给出精简的实现方案供人工确认。", output: "方案（待人确认）", position: { x: 300, y: 120 } },
      { id: "n3", kind: "agent", title: "实现 + 自测", prompt: "按已确认方案实现改动，并跑相关测试、汇总结果。", output: "改动与测试结果", position: { x: 560, y: 120 } },
      { id: "n4", kind: "human", title: "发版确认", prompt: "汇总上线前检查项与发布项，供人工决定是否发版。", output: "发布清单（待人确认）", position: { x: 820, y: 120 } },
      { id: "n5", kind: "agent", title: "出发布说明", prompt: "整理变更与发布说明，输出这次研发闭环的最终结果。", output: "发布说明与最终结果", position: { x: 1080, y: 120 } },
    ],
    edges: [["n1","n2"],["n2","n3"],["n3","n4"],["n4","n5"]].map(([source, target], i) => ({ id: `e${i + 1}`, source, target })),
  },
];

export class WorkflowEngine {
  #db: DatabaseSync;
  #emit: Emitter;
  #sessions: SessionOps;
  #judge: JudgeOps;
  /** 正在进行节点 prompt 的实例 -> 防重入；也用于「重新继续」时判断在途。 */
  #running = new Set<string>();
  /** wait 屏障的唤醒计时器：instanceId -> timeout，park 到点后重新 #drive。 */
  #waitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 实例代次：cancel/terminate 递增；在途 prompt 返回后比对，防止被"复活"（审查 H1）。 */
  #generation = new Map<string, number>();

  constructor(db: DatabaseSync, emit: Emitter, sessions: SessionOps, judge?: JudgeOps) {
    this.#db = db;
    this.#emit = emit;
    this.#sessions = sessions;
    // 缺省 judge：QA fixture 不注入时用一组安全的占位实现（gate 恒过、judge fail-open 到 continue）。
    this.#judge = judge ?? {
      gate: async () => ({ pass: true, output: "" }),
      adjudicate: async () => ({ verdict: "continue", reason: "未配置 judge", evidence: "", failed: true }),
    };
    this.#migrate();
    this.#seed();
  }

  #migrate(): void {
    this.#db.exec(`
      create table if not exists wf_defs (
        id text primary key, name text not null, description text not null default '',
        nodes text not null, edges text not null, backend text not null default 'mock',
        builtin integer not null default 0, created_at integer not null, updated_at integer not null
      );
      create table if not exists wf_instances (
        id text primary key, def_id text not null, def_name text not null,
        title text not null default '', status text not null,
        initial_input text not null, cwd text not null, backend text not null,
        "order" text not null, cursor integer not null default 0, error text,
        session_id text, setup text not null default '[]', attachments text not null default '[]',
        created_at integer not null, updated_at integer not null
      );
      create index if not exists idx_wfi_created on wf_instances (created_at desc);
      create table if not exists wf_node_runs (
        id text primary key, instance_id text not null, node_id text not null,
        kind text not null, title text not null, status text not null,
        session_id text, output text not null default '', input text not null default '',
        gate text, error text, started_at integer, finished_at integer, updated_at integer not null,
        chat text not null default '[]', judge text, attempt integer not null default 0,
        waits integer not null default 0, continues integer not null default 0,
        feedback text not null default '',
        unique (instance_id, node_id)
      );
      create index if not exists idx_wfn_inst on wf_node_runs (instance_id);
    `);
    // 老库升级（列不存在时补上）：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列。
    // 只吞「duplicate column name」（幂等重跑）；锁库/只读/磁盘满等一律重抛，别静默成功到写入期才炸（B-9）。
    const addCol = (sql: string) => {
      try { this.#db.exec(sql); }
      catch (e) {
        if (e instanceof Error && /duplicate column name/i.test(e.message)) return;
        throw e;
      }
    };
    addCol(`alter table wf_instances add column session_id text`);
    addCol(`alter table wf_instances add column title text not null default ''`);
    // 老实例没有会话可取名：标题先退回模板名（绝不用用户原话截断），有新会话后 #view 会实时改走会话名。
    try {
      this.#db.prepare("update wf_instances set title=? where title = '' or title is null").run("");
    } catch { /* 老库尚无该列时忽略 */ }
    addCol(`alter table wf_instances add column setup text not null default '[]'`);
    addCol(`alter table wf_instances add column attachments text not null default '[]'`);
    addCol(`alter table wf_node_runs add column chat text not null default '[]'`);
    addCol(`alter table wf_node_runs add column judge text`);
    addCol(`alter table wf_node_runs add column attempt integer not null default 0`);
    addCol(`alter table wf_node_runs add column waits integer not null default 0`);
    addCol(`alter table wf_node_runs add column continues integer not null default 0`);
    addCol(`alter table wf_node_runs add column feedback text not null default ''`);
  }

  #seed(): void {
    // 内置模板的展示顺序必须稳定：listDefs 按 updated_at desc 排，若补种的新模板用 now()，
    // 老数据目录里它会顶到 demo 前面（全新库同批时间戳才碰巧按插入序）。用固定纪元 + 按下标
    // 递减的偏移，越靠前的 BUILTINS 下标时间戳越大 → 永远排越前；已存在的内置行每次启动也
    // 校正回这个稳定值（内置模板禁止原位覆盖，updated_at 只由 seed 写，校正不会冲掉用户改动）。
    const epoch = Date.UTC(2026, 0, 1);
    const liveIds = BUILTINS.map((d) => d.id);
    // 下线内置模板：老库里还留着已不在 BUILTINS 的内置行（release / issue-triage / news-holdings）
    // 要在启动时清掉，否则用户仍能在模板管理里看到这三个长模板。只删 builtin=1，
    // 用户自己另存的副本 builtin=0 保留；已有实例 def_name 是快照，删模板不影响历史实例。
    const holes = liveIds.map(() => "?").join(",");
    this.#db.prepare(`delete from wf_defs where builtin=1 and id not in (${holes})`).run(...liveIds);
    BUILTINS.forEach((def, idx) => {
      const at = epoch + (BUILTINS.length - idx);
      if (this.#db.prepare("select 1 from wf_defs where id=?").get(def.id)) {
        // 内置模板以代码为准：已有行也要刷新文案/结构，否则改名后老库仍显示旧名字。
        // 内置不允许原位覆盖（saveDef 会另存 custom_*），所以这里不会冲掉用户改动。
        this.#db.prepare(`update wf_defs set name=?, description=?, nodes=?, edges=?, backend=?, updated_at=?
          where id=? and builtin=1`)
          .run(def.name, def.description, JSON.stringify(def.nodes), JSON.stringify(def.edges), def.backend, at, def.id);
        return;
      }
      this.#db.prepare(`insert into wf_defs (id,name,description,nodes,edges,backend,builtin,created_at,updated_at)
        values (?,?,?,?,?,?,?,?,?)`)
        .run(def.id, def.name, def.description, JSON.stringify(def.nodes), JSON.stringify(def.edges),
          def.backend, 1, at, at);
    });
  }

  // ---------------- reads ----------------
  listDefs(): import("../../../shared/src/index.js").WorkflowDefView[] {
    const rows = this.#db.prepare("select * from wf_defs order by builtin desc, updated_at desc").all() as unknown as DefRow[];
    return rows.map((r) => ({
      id: r.id, name: r.name, description: r.description,
      nodes: JSON.parse(r.nodes) as WorkflowNodeDef[],
      edges: JSON.parse(r.edges) as import("../../../shared/src/index.js").WorkflowEdgeDef[],
      backend: r.backend, builtin: !!r.builtin, createdAt: r.created_at, updatedAt: r.updated_at,
    }));
  }

  listInstances(): WorkflowInstanceView[] {
    const rows = this.#db.prepare("select * from wf_instances order by created_at desc").all() as unknown as InstRow[];
    return rows.map((r) => this.#view(r));
  }

  getInstance(id: string): WorkflowInstanceView | null {
    const r = this.#db.prepare("select * from wf_instances where id=?").get(id) as unknown as InstRow | undefined;
    return r ? this.#view(r) : null;
  }

  #view(r: InstRow): WorkflowInstanceView {
    const nrows = this.#db.prepare("select * from wf_node_runs where instance_id=?").all(r.id) as unknown as NodeRow[];
    const nodes = nrows.map((n) => this.#nodeView(n));
    // 按 order 排序，保证前端 DAG 稳定。
    const order = JSON.parse(r.order) as string[];
    nodes.sort((a, b) => order.indexOf(a.nodeId) - order.indexOf(b.nodeId));
    // 实例名 = 共享会话那套自动起名（agent 按内容生成的会话标题）。模板名在 def_name，
    // 前端以「模板：…」小字另标。会话还没生成名字时退回模板名，绝不用用户原话截断。
    // 不读 r.title 兜底：老库可能被中间版本回填过用户原话，读了就会在会话无标题时把原话复活（审查 B-中1）。
    const sessionTitle = r.session_id ? this.#sessions.sessionTitle(r.session_id) : "";
    const v: WorkflowInstanceView = {
      id: r.id, defId: r.def_id, defName: r.def_name, title: sessionTitle || r.def_name,
      status: r.status as WorkflowInstanceView["status"],
      initialInput: r.initial_input, cwd: r.cwd, backend: r.backend,
      order, cursor: r.cursor, nodes, createdAt: r.created_at, updatedAt: r.updated_at,
    };
    if (r.error) v.error = r.error;
    return v;
  }

  #nodeView(n: NodeRow): WorkflowNodeRunView {
    const v: WorkflowNodeRunView = {
      id: n.id, instanceId: n.instance_id, nodeId: n.node_id,
      kind: n.kind as "agent" | "human", title: n.title,
      status: n.status as WorkflowNodeRunView["status"],
      sessionId: n.session_id, output: n.output, input: n.input, updatedAt: n.updated_at,
      chat: JSON.parse(n.chat || "[]") as WorkflowChatMessage[],
    };
    if (n.gate) v.gate = JSON.parse(n.gate) as WorkflowNodeRunView["gate"];
    if (n.error) v.error = n.error;
    if (n.judge) v.judge = JSON.parse(n.judge) as WorkflowNodeRunView["judge"];
    if (n.started_at) v.startedAt = n.started_at;
    if (n.finished_at) v.finishedAt = n.finished_at;
    return v;
  }

  /** 新连接后加入时补发所有实例快照。 */
  snapshot(): void {
    for (const inst of this.listInstances()) this.#emit({ t: "workflow-instance", instance: inst });
  }

  // ---------------- def mutations ----------------
  /** Returns the id actually stored: a builtin id is copied to a fresh custom_<uuid>, and the
   *  caller must be told that id (the cockpit REST route echoes it back to the CLI). */
  saveDef(def: import("../../../shared/src/index.js").WorkflowDefView): string {
    const at = now();
    const row = this.#db.prepare("select builtin,created_at from wf_defs where id=?").get(def.id) as unknown as { builtin: number; created_at: number } | undefined;
    const builtin = row?.builtin ?? 0;
    const created = row?.created_at ?? at;
    // L2：服务端也不允许原位覆盖内置模板（UI 会另存为，但 WS 命令可构造同 id）。
    const safeId = builtin ? (def.id.startsWith("custom_") ? def.id : `custom_${randomUUID()}`) : def.id;
    this.#db.prepare(`insert into wf_defs (id,name,description,nodes,edges,backend,builtin,created_at,updated_at)
      values (?,?,?,?,?,?,?,?,?)
      on conflict(id) do update set name=excluded.name, description=excluded.description,
        nodes=excluded.nodes, edges=excluded.edges, backend=excluded.backend, updated_at=excluded.updated_at`)
      .run(safeId, def.name, def.description, JSON.stringify(def.nodes), JSON.stringify(def.edges),
        def.backend || "mock", builtin && safeId === def.id ? 1 : 0, created, at);
    return safeId;
  }

  deleteDef(defId: string): void {
    const row = this.#db.prepare("select builtin from wf_defs where id=?").get(defId) as unknown as { builtin: number } | undefined;
    if (!row) return;
    if (row.builtin) throw new Error("内置模板不能删除，可新建副本后编辑");
    this.#db.prepare("delete from wf_defs where id=?").run(defId);
  }

  // ---------------- instance lifecycle ----------------
  start(defId: string, input: string, cwd: string, backendOverride?: string,
        setup: WorkflowSetupPick[] = [], attachments: PromptAttachment[] = []): WorkflowInstanceView {
    const defRow = this.#db.prepare("select * from wf_defs where id=?").get(defId) as unknown as DefRow | undefined;
    if (!defRow) throw new Error(`找不到模板：${defId}`);
    const nodes = JSON.parse(defRow.nodes) as WorkflowNodeDef[];
    if (!nodes.length) throw new Error("模板没有节点");
    const order = this.#topo(nodes, JSON.parse(defRow.edges) as import("../../../shared/src/index.js").WorkflowEdgeDef[]);
    const backend = backendOverride || defRow.backend || "mock";
    const id = `wfi_${randomUUID()}`;
    const at = now();
    // 实例名取共享 agent 会话那套自动起名（#view 里实时从 sessionTitle 读），这里没有会话，先留空。
    // 模板名单独存 def_name，前端小字另标 —— 绝不用用户初始输入截断当标题。
    const title = "";
    this.#db.prepare(`insert into wf_instances (id,def_id,def_name,title,status,initial_input,cwd,backend,"order",cursor,error,session_id,setup,attachments,created_at,updated_at)
      values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, defId, defRow.name, title, "running", input, cwd, backend, JSON.stringify(order), 0, null,
        null, JSON.stringify(setup), JSON.stringify(attachments), at, at);
    for (const nd of nodes) {
      this.#db.prepare(`insert into wf_node_runs (id,instance_id,node_id,kind,title,status,session_id,output,input,gate,error,started_at,finished_at,updated_at,chat)
        values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(`wfn_${randomUUID()}`, id, nd.id, nd.kind, nd.title, "pending", null, "", "", null, null, null, null, at, "[]");
    }
    const inst = this.getInstance(id)!;
    this.#emit({ t: "workflow-instance", instance: inst });
    void this.#drive(id);
    return inst;
  }

  /** 拓扑排序（Kahn）；不成环则用插入序兜底。 */
  #topo(nodes: WorkflowNodeDef[], edges: import("../../../shared/src/index.js").WorkflowEdgeDef[]): string[] {
    const ids = nodes.map((n) => n.id);
    const inDeg = new Map(ids.map((id) => [id, 0]));
    const adj = new Map(ids.map((id) => [id, [] as string[]]));
    for (const e of edges) {
      if (!inDeg.has(e.source) || !inDeg.has(e.target)) continue;
      adj.get(e.source)!.push(e.target);
      inDeg.set(e.target, inDeg.get(e.target)! + 1);
    }
    const queue = ids.filter((id) => inDeg.get(id) === 0);
    const out: string[] = [];
    while (queue.length) {
      const id = queue.shift()!;
      out.push(id);
      for (const t of adj.get(id)!) {
        inDeg.set(t, inDeg.get(t)! - 1);
        if (inDeg.get(t) === 0) queue.push(t);
      }
    }
    for (const id of ids) if (!out.includes(id)) out.push(id); // 环兜底
    return out;
  }

  #putInst(r: InstRow): void {
    this.#db.prepare(`update wf_instances set status=?,cursor=?,error=?,updated_at=? where id=?`)
      .run(r.status, r.cursor, r.error, r.updated_at, r.id);
    this.#emit({ t: "workflow-instance", instance: this.#view(r) });
  }

  #putNode(n: NodeRow): void {
    this.#db.prepare(`update wf_node_runs set status=?,session_id=?,output=?,input=?,gate=?,error=?,started_at=?,finished_at=?,updated_at=?,chat=?,judge=?,attempt=?,waits=?,continues=?,feedback=? where id=?`)
      .run(n.status, n.session_id, n.output, n.input, n.gate, n.error, n.started_at, n.finished_at, n.updated_at, n.chat, n.judge, n.attempt, n.waits, n.continues, n.feedback, n.id);
    this.#emit({ t: "workflow-node", instanceId: n.instance_id, nodeId: n.node_id });
  }

  #getInst(id: string): InstRow | null {
    return (this.#db.prepare("select * from wf_instances where id=?").get(id) as unknown as InstRow | undefined) ?? null;
  }
  #getNode(instId: string, nodeId: string): NodeRow | null {
    return (this.#db.prepare("select * from wf_node_runs where instance_id=? and node_id=?").get(instId, nodeId) as unknown as NodeRow | undefined) ?? null;
  }

  /** 实例进入终态时关闭它的那一个共享隐藏会话，释放 agent 进程（审查 M3）。失败不影响状态落库。 */
  #closeSessions(instanceId: string): void {
    const inst = this.#getInst(instanceId);
    if (inst?.session_id) void this.#sessions.close(inst.session_id).catch(() => undefined);
  }

  /** 整个实例共用一个隐藏会话：首次创建（并应用发起时的模型/模式/思考深度），
   *  之后 wake（resume+awaitReady）；wake 失败则新建。旧库的节点级 session_id 也迁移到这里。 */
  async #sessionFor(inst: InstRow): Promise<string> {
    if (inst.session_id) {
      try {
        await this.#sessions.wake(inst.session_id);
        return inst.session_id;
      } catch { /* 冷会话/进程已死 -> 下面新建 */ }
    }
    // 不塞自定义标题：让会话走标准自动起名（首轮 prompt 时 #autoTitleFrom / agent 的
    // session_info_update）。实例标题随后从会话名读取，模板名另以 defName 小字标注。
    const s = await this.#sessions.createHidden(inst.backend, "", inst.cwd);
    inst.session_id = s.id;
    await this.#sessions.awaitReady(s.id);
    const setup = JSON.parse(inst.setup || "[]") as WorkflowSetupPick[];
    if (setup.length) await this.#sessions.applySetup(s.id, setup);
    this.#db.prepare("update wf_instances set session_id=?,updated_at=? where id=?").run(s.id, now(), inst.id);
    // 所有节点都指向同一个共享会话（视图/续聊接口按实例会话读）。
    this.#db.prepare("update wf_node_runs set session_id=? where instance_id=?").run(s.id, inst.id);
    return s.id;
  }

  errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e); }

  /** 底层真实结局：错误回合 / cancelled / refusal / failed 工具 —— 都不能直接判 done。 */
  #badTurnReason(outcome: TurnOutcome, messages: WorkflowChatMessage[]): string | null {
    if (outcome.error) return `错误回合：${outcome.error}`;
    const sr = (outcome.stopReason || "").toLowerCase();
    // 只有这些是"正常走完"；cancelled / refusal / max_tokens / max_context 都是没交付完。
    if (sr && !["end_turn", "stop", "complete", "done"].includes(sr)) return `终止原因 ${outcome.stopReason}`;
    const failed = messages.find((m) => m.kind === "tool" && (m.status || "").toLowerCase().includes("fail"));
    if (failed) return `失败工具：${failed.title || failed.detail || "tool"}`;
    return null;
  }

  /** 从回放窗口提炼喂给 judge 的文本证据（工具输出 / note / plan），不给 judge 工具能力。 */
  #evidenceFrom(messages: WorkflowChatMessage[]): string {
    return messages
      .filter((m) => m.kind === "tool" || m.kind === "note" || m.kind === "plan")
      .map((m) => `[${m.kind}${m.title ? ` ${m.title}` : ""}${m.status ? ` ${m.status}` : ""}] ${m.detail || m.text}`.trim())
      .join("\n").slice(0, 4000);
  }

  /** wait 屏障的 park：到点或人工干预时重新驱动，先清掉旧计时器。 */
  #clearWaitTimer(instanceId: string): void {
    const t = this.#waitTimers.get(instanceId);
    if (t) { clearTimeout(t); this.#waitTimers.delete(instanceId); }
  }

  /** 驱动：从 cursor 找第一个 pending 节点跑；验收按 verify 分层（gate 前置 / judge 四分类）。 */
  async #drive(instanceId: string): Promise<void> {
    if (this.#running.has(instanceId)) return;
    const inst = this.#getInst(instanceId);
    if (!inst || inst.status !== "running") return;
    const order = JSON.parse(inst.order) as string[];
    const defRow = this.#db.prepare("select nodes from wf_defs where id=?").get(inst.def_id) as unknown as { nodes: string } | undefined;
    const defNodes = defRow ? (JSON.parse(defRow.nodes) as WorkflowNodeDef[]) : [];
    let idx = inst.cursor;
    while (idx < order.length) {
      const nr = this.#getNode(instanceId, order[idx]);
      if (nr && nr.status === "pending") break;
      idx++;
    }
    if (idx >= order.length) {
      inst.status = "completed"; inst.cursor = order.length; inst.updated_at = now();
      this.#putInst(inst);
      return;
    }
    const nodeId = order[idx];
    const nd = defNodes.find((n) => n.id === nodeId);
    if (!nd) { // 定义被删：跳过
      inst.cursor = idx + 1; inst.updated_at = now(); this.#putInst(inst);
      void this.#drive(instanceId); return;
    }
    const nr = this.#getNode(instanceId, nodeId)!;
    inst.cursor = idx; inst.updated_at = now();
    this.#putInst(inst);

    // 构造输入：初始输入 + 上游节点产出（自动传递）。
    const upstream = order.slice(0, idx).map((uid) => this.#getNode(instanceId, uid))
      .filter((u): u is NodeRow => !!u && u.status === "done" && !!u.output);
    // 驳回回灌：把人工理由放在最前面，保证截断时不被切掉（rerun 的核心就是让节点看到理由）。
    const gate = nr.gate ? JSON.parse(nr.gate) as { outcome: string; mode?: string; comment: string } : null;
    const rejectLine = gate?.outcome === "reject" && gate.mode === "rerun"
      ? `人工驳回，请按此要求重做本节点：${gate.comment || "未填理由"}`
      : "";
    const baseInput = clip([
      rejectLine,
      inst.initial_input ? `初始需求：${inst.initial_input}` : "",
      upstream.length
        ? `上游节点产出（自动传递）：\n${upstream.map((u) => `- ${u.title}：${clip(u.output, MAX_UPSTREAM_CHARS)}`).join("\n")}`
        : "",
      `当前节点任务：${clip(nd.prompt, MAX_UPSTREAM_CHARS)}${nd.output ? `\n期望产出：${clip(nd.output, MAX_UPSTREAM_CHARS)}` : ""}`,
      "（你只做当前节点任务；流程推进与人工门由服务端负责。）",
    ].filter(Boolean).join("\n\n"), MAX_INPUT_CHARS);
    const maxTurns = nd.maxTurns && nd.maxTurns > 0 ? nd.maxTurns : 3;
    const verify: NodeVerify = nd.verify ?? { kind: "judge" }; // 缺省：agent 节点走 judge（human 另判）

    const gen = this.#generation.get(instanceId) ?? 0;
    this.#running.add(instanceId);
    try {
      // 整个实例共用一个 agent 会话（操作者拍板：上下文连续 > 节点隔离）。
      const sid = await this.#sessionFor(inst);
      for (;;) {
        // 每次循环都查代次：gate/judge/wait 等待期间被 cancel/terminate 也要立即停。
        if ((this.#generation.get(instanceId) ?? 0) !== gen) { this.#running.delete(instanceId); return; }
        // 复核反馈以 nr.feedback 为唯一来源：continue 在同 drive 内、wait 经 park 后由新 drive
        // 重入都能读回，不会再出现「wait reason 写入局部变量即丢、回灌失效」（审查 A-2）。
        const promptText = nr.feedback
          ? `${baseInput}\n\n验收反馈（请据此继续/复核，只做本节点任务）：${nr.feedback}`
          : baseInput;
        const seq0 = this.#sessions.lastSeq(sid);
        nr.session_id = sid; nr.status = "running"; nr.input = promptText;
        nr.started_at = nr.started_at ?? now(); nr.updated_at = now();
        this.#putNode(nr);
        // 附件只随实例首个节点的首次 prompt 投递（新建会话输入区带来的文件）。
        // 一次性门闩：投递后立刻清空并落库，同 drive 的 continue 追问、rerun、重新 #drive
        // 都不会再投（审查 A-1）。宁可少投不可重复投——重复上传图片会触发 IMAGE_UNSUPPORTED/重复扣费。
        const attachments = idx === 0 ? JSON.parse(inst.attachments || "[]") as PromptAttachment[] : [];
        if (attachments.length) {
          inst.attachments = "[]";
          this.#db.prepare("update wf_instances set attachments='[]' where id=?").run(instanceId);
        }
        const outcome = await this.#sessions.prompt(sid, promptText, attachments);
        if ((this.#generation.get(instanceId) ?? 0) !== gen) { this.#running.delete(instanceId); return; }
        const win = this.#sessions.chatSince(sid, seq0);
        // 产出取权威来源：按 kind 直查最后一条 agent 正文，不受回放窗口行数上限截断（A-H2）。
        const authoritative = this.#sessions.finalAgentText
          ? this.#sessions.finalAgentText(sid, seq0) : "";
        const fallback = [...win.messages].reverse().find(isAgentText)?.text ?? "";
        nr.output = clip(authoritative || fallback, MAX_OUTPUT_CHARS);
        nr.chat = JSON.stringify(win.messages);
        nr.finished_at = now(); nr.updated_at = now();

        // human 节点本身即人工门：跑出给人工看的产出后停下，不跑 judge。
        if (nd.kind === "human") {
          nr.status = "awaiting_gate"; nr.error = null; inst.status = "awaiting_gate";
          this.#putNode(nr); inst.updated_at = now(); this.#putInst(inst);
          this.#running.delete(instanceId); return;
        }

        // ---- 验收分层 ----
        const badTurn = this.#badTurnReason(outcome, win.messages);
        let res: JudgeResult = { verdict: "continue", reason: "", evidence: "" };
        if (verify.kind === "gate") {
          // gate 前置：可外化节点跑命令看环境证据，exit 0 才过；红 gate 短路 judge。
          // 坏回合（错误/失败工具/cancelled）下命令结果不可信，直接判 continue 重试。
          if (badTurn) {
            res = { verdict: "continue", reason: `${badTurn}，不能凭此判完成，请重试本节点。`, evidence: "", failed: true };
          } else {
            let g: { pass: boolean; output: string } | null = null;
            try { g = await this.#judge.gate(verify.command, inst.cwd, 30_000); }
            catch (e) { res = { verdict: "continue", reason: `gate 执行失败：${this.errMsg(e)}`, evidence: "", failed: true }; }
            if (g) {
              res = g.pass
                ? { verdict: "done", reason: `gate 通过：${verify.command}`, evidence: g.output }
                : { verdict: "continue", reason: `gate 未通过（${verify.command}），按证据修正：\n${clip(g.output, 600)}`, evidence: g.output };
            }
          }
        } else {
          // 开放式节点：单 judge，独立 aux 模型，只喂文本证据，零温度由注入方保证。
          // 坏回合信号一并交给 judge（并记录在案、喂进 prompt），但绝不允许它据此判 done。
          try {
            res = await this.#judge.adjudicate({
              task: nd.prompt, answer: nr.output, evidence: this.#evidenceFrom(win.messages),
              contract: verify.contract, rubric: verify.rubric, model: verify.model ?? nd.model,
              backend: nd.backend || inst.backend,
              attempt: nr.attempt + 1, badTurn: badTurn ?? undefined,
            });
          } catch (e) {
            // fail-open：judge 不可达 -> continue，不误判 done；轮次耗尽会暂停报错。
            res = { verdict: "continue", reason: `judge 不可达（${this.errMsg(e)}），fail-open 到重试`, evidence: "", failed: true };
          }
          if (badTurn && res.verdict === "done") {
            // 底层有错误回合/失败工具，即使 judge 被误导也强制打回 continue。
            res = { verdict: "continue", reason: `${badTurn}，底层信号不通过，不能判完成，请重试本节点。`, evidence: res.evidence, failed: true };
          }
        }

        // 代次校验必须在任何 #putNode 之前：否则 cancel 落在 gate/judge await 期间时，
        // 会用旧的 nr（status=running）覆盖 cancel 刚写的 skipped，把节点复活（审查 A-3）。
        if ((this.#generation.get(instanceId) ?? 0) !== gen) { this.#running.delete(instanceId); return; }
        nr.attempt += 1;
        const jv: NodeJudgeView = {
          verdict: res.verdict, reason: res.reason, evidence: res.evidence || "",
          attempt: nr.attempt, at: now(), ...(res.failed ? { failed: true } : {}),
        };
        nr.judge = JSON.stringify(jv);
        this.#putNode(nr);

        if (res.verdict === "done") {
          nr.status = "done"; nr.error = null; inst.status = "running"; inst.error = null;
          this.#putNode(nr); inst.updated_at = now(); this.#putInst(inst);
          this.#running.delete(instanceId);
          void this.#drive(instanceId);
          return;
        }
        if (res.verdict === "blocked") {
          // 复用人工门：错误原文逐字写进节点 error（给人看），绝不 prompt 进会话 transcript。
          // 人处理后走引擎已有的 decide(rerun) 原地重跑本节点。
          const errText = badTurn ? `${res.reason}\n底层信号：${badTurn}` : res.reason;
          nr.status = "awaiting_gate"; nr.error = errText;
          inst.status = "awaiting_gate"; inst.error = errText;
          this.#putNode(nr); inst.updated_at = now(); this.#putInst(inst);
          this.#running.delete(instanceId);
          return;
        }
        if (res.verdict === "wait") {
          // 有上限的 park：到点重新驱动复核，超时则 failed 暂停，不无限等。
          if (nr.waits >= MAX_WAITS) {
            nr.status = "failed"; nr.error = `等待屏障超时（${MAX_WAITS} 次）：${res.reason}`;
            inst.status = "failed"; inst.error = nr.error;
            this.#putNode(nr); inst.updated_at = now(); this.#putInst(inst);
            this.#running.delete(instanceId); return;
          }
          nr.waits += 1; nr.status = "pending"; nr.error = null;
          // 把等待理由持久化到 feedback：park 计时器触发的新 #drive 会读回并回灌给 agent/judge。
          nr.feedback = `等待外部条件：${res.reason}`;
          this.#putNode(nr);
          this.#running.delete(instanceId);
          const delay = Math.min(2000 * nr.waits, 10_000);
          // park 计时器兜底吞错：优雅关库/teardown 时 db 可能已关，不能让延迟回调把进程打崩。
          const timer = setTimeout(() => {
            this.#waitTimers.delete(instanceId);
            void this.#drive(instanceId).catch(() => undefined);
          }, delay);
          this.#waitTimers.set(instanceId, timer);
          return;
        }
        // continue：用独立的 continues 计数（A-6：不再和 wait 共用 attempt 预算）；
        // 耗尽则 failed 暂停报错。attempt 仅作为「第 N 次裁定」的展示序号。
        nr.continues += 1;
        if (nr.continues >= maxTurns) {
          nr.status = "failed";
          nr.error = `验收未通过（已重试 ${nr.continues} 轮，上限 ${maxTurns}）：${res.reason}`;
          inst.status = "failed"; inst.error = nr.error;
          this.#putNode(nr); inst.updated_at = now(); this.#putInst(inst);
          this.#running.delete(instanceId); return;
        }
        // 复核理由落 feedback：下一轮（同 drive）从 nr.feedback 读回拼进 prompt。
        nr.feedback = `验收反馈：${res.reason}${res.evidence ? `\n证据：${clip(res.evidence, 400)}` : ""}`;
        this.#putNode(nr);
        // for(;;) 下一轮：同一隐藏会话追问。
      }
    } catch (err) {
      this.#running.delete(instanceId);
      if ((this.#generation.get(instanceId) ?? 0) !== gen) return; // 已被取消，错误也不写回
      nr.status = "failed"; nr.error = this.errMsg(err); nr.updated_at = now();
      this.#putNode(nr);
      inst.status = "failed"; inst.error = nr.error; inst.updated_at = now();
      this.#putInst(inst);
    }
  }

  /** 节点详情里续聊：对实例共享会话再 prompt 一轮。
   *  续聊的消息追加到本节点显示的 chat 窗口里；不覆盖 nr.output —— 那是下游权威产出（审查 H2）。 */
  async chat(instanceId: string, nodeId: string, text: string): Promise<void> {
    const inst = this.#getInst(instanceId);
    const nr = this.#getNode(instanceId, nodeId);
    if (!inst || !nr) throw new Error("找不到节点");
    // 终态实例（cancel/reject-terminate）已经关掉共享会话；在途 drive / 本节点运行中若还续聊，
    // 一边 prompt 一边 #drive 会写回覆盖窗口（审查 r2-M2）。统一拒绝这些形状。
    if (["cancelled", "rejected"].includes(inst.status)) throw new Error("实例已结束，不能续聊");
    if (this.#running.has(instanceId)) throw new Error("实例正在推进，请稍后再续聊");
    if (nr.status === "running") throw new Error("这个节点正在运行，请稍后再续聊");
    const sid = inst.session_id ?? nr.session_id;
    if (!sid) throw new Error("节点还没有运行会话");
    const seq0 = this.#sessions.lastSeq(sid);
    await this.#sessions.prompt(sid, text);
    const win = this.#sessions.chatSince(sid, seq0);
    // 写回前重读节点：合并到最新的 chat 窗口，而不是覆盖可能在等待期间追加的内容。
    const fresh = this.#getNode(instanceId, nodeId) ?? nr;
    const prior = JSON.parse(fresh.chat || "[]") as WorkflowChatMessage[];
    fresh.chat = JSON.stringify([...prior, ...win.messages]);
    fresh.updated_at = now();
    this.#putNode(fresh);
  }

  getChat(instanceId: string, nodeId: string): WorkflowChatMessage[] {
    const nr = this.#getNode(instanceId, nodeId);
    if (!nr) return [];
    return JSON.parse(nr.chat || "[]") as WorkflowChatMessage[];
  }

  /** 实例共用的那个 agent 会话 id —— 节点详情只读回放直接读它的原始转录。 */
  getSessionId(instanceId: string): string | null {
    return this.#getInst(instanceId)?.session_id ?? null;
  }

  /** 人工门放行/驳回。驳回可选 rerun（理由回灌本节点重跑）或 terminate（整个实例结束）。 */
  decide(instanceId: string, nodeId: string, decision: "approve" | "reject", decisionId: string, mode?: GateRejectMode, comment = ""): WorkflowInstanceView {
    const inst = this.#getInst(instanceId);
    if (!inst) throw new Error("找不到实例");
    const nr = this.#getNode(instanceId, nodeId);
    if (!nr) throw new Error("找不到节点");
    // 幂等先于状态校验：同一 decisionId 的重放（网络重试/双重点击）直接返回既有结果。
    const existing = nr.gate ? JSON.parse(nr.gate) as { decisionId: string } : null;
    if (existing?.decisionId === decisionId) return this.#view(inst);
    if (nr.status !== "awaiting_gate") throw new Error("这个节点不在等待放行状态");
    const at = now();
    const gate = { outcome: decision, mode: decision === "reject" ? (mode || "rerun") : undefined, comment, decidedAt: at, decisionId };
    nr.gate = JSON.stringify(gate); nr.updated_at = at;
    if (decision === "approve") {
      nr.status = "done"; nr.finished_at = at;
      this.#putNode(nr);
      inst.status = "running"; inst.error = null; inst.updated_at = at;
      this.#putInst(inst);
      void this.#drive(instanceId);
      return this.#view(inst);
    }
    // reject
    if (mode === "terminate") {
      // 代次 +1：若有在途 prompt（本节点不会，但防御），其产出返回后不写回（审查 H1）。
      this.#generation.set(instanceId, (this.#generation.get(instanceId) ?? 0) + 1);
      this.#clearWaitTimer(instanceId);
      nr.status = "skipped"; this.#putNode(nr);
      const order = JSON.parse(inst.order) as string[];
      for (const uid of order) {
        const other = this.#getNode(instanceId, uid);
        if (other && other.status === "pending") { other.status = "skipped"; other.updated_at = at; this.#putNode(other); }
      }
      inst.status = "rejected"; inst.error = `人工驳回（结束实例）：${comment || "未填理由"}`; inst.updated_at = at;
      this.#putInst(inst);
      this.#closeSessions(instanceId);
      return this.#view(inst);
    }
    // rerun：理由回灌本节点，重跑一次（复用同一隐藏会话）。清空上一轮验收记录与计数，
    // 让人工处理（含 judge-blocked）后真正从头重判，而不是带着旧的 failed/continue verdict。
    nr.status = "pending"; nr.output = ""; nr.input = `${nr.input}\n\n人工驳回，要求修改：${comment || "未填理由"}`;
    nr.error = null; nr.judge = null; nr.attempt = 0; nr.waits = 0; nr.continues = 0; nr.feedback = "";
    nr.started_at = null; nr.finished_at = null; nr.updated_at = at;
    this.#clearWaitTimer(instanceId);
    this.#putNode(nr);
    const idx = (JSON.parse(inst.order) as string[]).indexOf(nodeId);
    inst.cursor = idx; inst.status = "running"; inst.error = null; inst.updated_at = at;
    this.#putInst(inst);
    void this.#drive(instanceId);
    return this.#view(inst);
  }

  /** 重新继续：停住/失败后从当前节点人工续跑。 */
  continue(instanceId: string): WorkflowInstanceView {
    const inst = this.#getInst(instanceId);
    if (!inst) throw new Error("找不到实例");
    if (inst.status === "running") throw new Error("实例正在运行中");
    if (inst.status === "completed") throw new Error("已完成的实例不能续跑");
    const order = JSON.parse(inst.order) as string[];
    // 人工门是硬门：实例正处于 awaiting_gate（门在等人裁决）时不许「重新继续」绕过（r2-H1）。
    // 注意只按实例状态判断：recover() 后的 failed 实例里可能留有 awaiting_gate 节点，那是崩溃中断
    // 的合法续跑点（B1），续跑后仍会重新停在门上等人裁决，不构成绕过。
    if (inst.status === "awaiting_gate") {
      throw new Error("实例停在人工门，请先放行或驳回，不能用「重新继续」绕过审批");
    }
    // 找到第一个未完成节点作为续跑点（含 cancel/terminate 后 skipped 的节点）；全部 done 则收尾。
    let idx = order.findIndex((nid) => {
      const nr = this.#getNode(instanceId, nid);
      return !!nr && nr.status !== "done";
    });
    if (idx < 0) {
      inst.status = "completed"; inst.error = null; inst.updated_at = now();
      this.#putInst(inst); return this.#view(inst);
    }
    const nr = this.#getNode(instanceId, order[idx])!;
    // 失败/等待中的节点重置为 pending 再跑（复用隐藏会话）；清掉旧门裁决与验收计数，
    // 否则之前 reject-rerun 的理由会在下次 #drive 又被拼进 prompt（审查 L2），
    // 旧的 judge verdict / wait park 也会干扰新一轮验收。
    nr.status = "pending"; nr.error = null; nr.gate = null; nr.judge = null;
    nr.attempt = 0; nr.waits = 0; nr.continues = 0; nr.feedback = ""; nr.updated_at = now();
    this.#clearWaitTimer(instanceId);
    this.#putNode(nr);
    inst.cursor = idx; inst.status = "running"; inst.error = null; inst.updated_at = now();
    this.#putInst(inst);
    void this.#drive(instanceId);
    return this.#view(inst);
  }

  cancel(instanceId: string): WorkflowInstanceView {
    const inst = this.#getInst(instanceId);
    if (!inst) throw new Error("找不到实例");
    if (["completed", "rejected", "cancelled"].includes(inst.status)) return this.#view(inst);
    // 代次 +1：在途 prompt 返回后比对，不再写回/推进——否则取消会被"复活"（审查 H1）。
    this.#generation.set(instanceId, (this.#generation.get(instanceId) ?? 0) + 1);
    this.#clearWaitTimer(instanceId);
    const at = now();
    const order = JSON.parse(inst.order) as string[];
    for (const uid of order) {
      const nr = this.#getNode(instanceId, uid);
      if (nr && ["pending", "running", "awaiting_gate"].includes(nr.status)) { nr.status = "skipped"; nr.updated_at = at; this.#putNode(nr); }
    }
    inst.status = "cancelled"; inst.error = "操作者取消"; inst.updated_at = at;
    this.#putInst(inst);
    this.#closeSessions(instanceId);
    return this.#view(inst);
  }

  /** 启动恢复：in-flight 实例标 failed，可人工「重新继续」；节点态保留。 */
  recover(): void {
    const active = this.#db.prepare("select * from wf_instances where status in ('running','awaiting_gate')").all() as unknown as InstRow[];
    for (const inst of active) {
      this.#clearWaitTimer(inst.id);
      inst.status = "failed"; inst.error = "服务重启导致 Agent工作流中断，可在节点详情里点「重新继续」"; inst.updated_at = now();
      this.#db.prepare("update wf_instances set status=?,error=?,updated_at=? where id=?")
        .run(inst.status, inst.error, inst.updated_at, inst.id);
      this.#emit({ t: "workflow-instance", instance: this.#view(inst) });
    }
    this.#running.clear();
  }
}

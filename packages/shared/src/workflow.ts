/**
 * Agent工作流 2.0 线上契约 —— 面板自洽形态。
 * 实例与会话列表脱钩：每个节点在自己的隐藏 agent 会话里跑，节点产出 = 该会话最后一条 agent 文本。
 * 服务端只管拓扑推进、人工门、放行权、产出落库；节点内的智能由后端 agent 提供。
 */

/** 节点验收方式（操作者拍板：废弃「prompt 返回即完成」，按节点类型分层验收）。
 *  - gate：可外化节点（写代码/测试/生成文件），跑一条命令看环境证据，exit 0 才过。
 *  - judge：开放式节点（调研/文案/判断），交给独立 aux 模型按完成契约裁定四分类 verdict。
 *  缺省（没写 verify）：agent 节点按开放式处理走 judge，human 节点仍是人工门。 */
export type NodeVerify =
  | { kind: "gate"; command: string; expectation?: string }
  | { kind: "judge"; contract?: JudgeContract; rubric?: string; model?: string };

/** 完成契约五字段（仿 Codex strong goal / Hermes completion contract）：
 *  把「done 的定义」写清楚，judge 才有可判定的依据，避免 vague goal → vague judging。 */
export interface JudgeContract {
  outcome: string;       // 要达成什么
  verification: string;  // 用什么证明（命令输出 / 文件片段 / 测试结果这类具体证据）
  constraints?: string;  // 必须遵守的约束
  boundaries?: string;   // 不许越过的边界
  stopWhen?: string;     // 何时停下来问人（blocked）
}

/** judge 的四分类裁决（Hermes goal 模式）：done / blocked / continue / wait。 */
export type JudgeVerdict = "done" | "blocked" | "continue" | "wait";

/** 节点的一次验收记录（给人看 judge 为什么这么裁）。 */
export interface NodeJudgeView {
  verdict: JudgeVerdict;
  reason: string;
  /** 逐条具体证据（命令输出 / 文件片段 / 测试结果），拒绝「都完成了」这种空话。 */
  evidence: string;
  attempt: number;      // 第几次裁定（含 continue 追问轮次）
  at: number;
  /** fail-open：judge 不可达/解析失败时兜底为 continue，不误判 done。 */
  failed?: boolean;
}

/** 一轮 agent prompt 的真实结局 —— 回合结束 ≠ 任务完成，Agent工作流验收要用。
 *  stopReason 是 agent 报告的终止原因（end_turn / cancelled / refusal / max_tokens 等）；
 *  error 是这一轮抛错的原文。两者都不代表「交付物做出来了」。服务端 session-manager 与
 *  Agent工作流引擎共用这一份定义，避免两处重复声明漂移。 */
export interface TurnOutcome {
  stopReason: string | null;
  error?: string;
  /** 0.55.0：这一发是忙时插话（Hermes steer）—— 进了正在跑的那一回合，没有另起新回合。 */
  steered?: boolean;
  /** 本轮有没有失败的工具调用（由调用方按消息填，非必填）。 */
  failedTool?: boolean;
}

/** 模板里的一个节点。 */
export interface WorkflowNodeDef {
  id: string;              // 模板内稳定 id（拖拽后不变）
  kind: "agent" | "human"; // human = 跑完 agent 后必须人工放行
  title: string;
  /** 该节点要 agent 做的事（任务指令）。 */
  prompt: string;
  /** 期望输出说明（给人看，配置/详情里展示）。 */
  output: string;
  /** 验收方式；缺省按 kind 走默认（agent→judge / human→人工门）。 */
  verify?: NodeVerify;
  /** continue 追问的最大轮次（含首次），默认 3；耗尽则暂停报错，不无限烧 token。 */
  maxTurns?: number;
  /** 用哪个后端跑；缺省回落到实例默认后端。 */
  backend?: string;
  /** 可选模型 id。 */
  model?: string;
  /** 画布坐标，React Flow 保存。 */
  position?: { x: number; y: number };
}

/** 一条连线。 */
export interface WorkflowEdgeDef {
  id: string;
  source: string;
  target: string;
}

export interface WorkflowDefView {
  id: string;
  name: string;
  description: string;
  nodes: WorkflowNodeDef[];
  edges: WorkflowEdgeDef[];
  /** 实例默认后端（节点未覆盖时用）。 */
  backend: string;
  builtin: boolean;
  createdAt: number;
  updatedAt: number;
}

export type InstanceStatus =
  | "running" | "awaiting_gate" | "completed"
  | "rejected" | "failed" | "cancelled";

export type NodeRunStatus =
  | "pending" | "running" | "done" | "awaiting_gate"
  | "failed" | "skipped";

/** 驳回时给人选的两种后续。 */
export type GateRejectMode = "rerun" | "terminate";

export interface GateDecision {
  outcome: "approve" | "reject";
  mode?: GateRejectMode; // reject 时必填
  comment: string;
  decidedAt: number;
  decisionId: string;
}

/** 节点的一次运行（每实例每节点一条）。 */
export interface WorkflowNodeRunView {
  id: string;
  instanceId: string;
  nodeId: string;
  kind: "agent" | "human";
  title: string;
  status: NodeRunStatus;
  /** 隐藏 agent 会话 id（点开续聊就 prompt 它）。 */
  sessionId: string | null;
  /** 节点产出（最后一条 agent 文本）。 */
  output: string;
  /** 这个节点自身那一段的对话（共享会话里按 seq 切出来的窗口 + 续聊），续聊不污染 output。 */
  chat: WorkflowChatMessage[];
  /** 上游输出自动拼成的本次输入（给人看）。 */
  input: string;
  gate?: GateDecision;
  error?: string;
  /** 最近一次验收裁决（judge 四分类或 gate 结果），给人看为什么过/为什么拦。 */
  judge?: NodeJudgeView;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
}

export interface WorkflowInstanceView {
  id: string;
  defId: string;
  defName: string;
  /** 实例名：取共享 agent 会话那套自动起名（agent 按内容生成的会话标题）。
   *  模板名单独存在 defName，前端以「模板：…」小字另标，不互相覆盖。 */
  title: string;
  status: InstanceStatus;
  /** 发起时人工填的初始输入（一句 prompt）。 */
  initialInput: string;
  cwd: string;
  backend: string;
  /** 拓扑顺序的节点 id。 */
  order: string[];
  /** 当前走到 order 的下标。 */
  cursor: number;
  nodes: WorkflowNodeRunView[];
  createdAt: number;
  updatedAt: number;
  error?: string;
}

/**
 * 隐藏节点会话里的一条消息。节点详情里既做「像会话一样续聊」，也做「从初始指令到结束」的完整回放。
 * role/text/at 是基础字段（QA fixture 只有这三个也能跑）；kind/title/status/detail 让回放能把
 * 工具调用、思考、状态行分开渲染，像会话页那样一段段看清楚。
 */
export interface WorkflowChatMessage {
  role: "user" | "agent";
  text: string;
  at: number;
  /** 消息种类；缺省时按 role 当作 user/agent 文本（兼容旧库与 QA fixture）。 */
  kind?: "user" | "agent" | "tool" | "thought" | "note" | "plan" | "other";
  /** tool 调用标题 / note 类别。 */
  title?: string;
  /** tool 状态（in_progress / completed / failed ...）。 */
  status?: string;
  /** tool 输出详情。 */
  detail?: string;
}

/** 状态文案的唯一来源 —— 网页 WorkflowPanel 与 CLI（经服务端 capabilities/params 下发）共用。
 *  0.31.0 前这三张表只活在 WorkflowPanel.tsx 里，CLI 若自己抄一份必然漂移。
 *  交集里的 Record<string,string> 是给网页用的：它的 status 来自 React Flow 的宽松 data，
 *  索引表达式是普通 string，不能因为收紧成枚举就编译不过。 */
export const NODE_STATUS_LABEL: Record<NodeRunStatus, string> & Record<string, string> = {
  pending: "待运行", running: "运行中", done: "已完成", awaiting_gate: "待放行",
  failed: "失败", skipped: "已跳过",
};
export const INSTANCE_STATUS_LABEL: Record<InstanceStatus, string> & Record<string, string> = {
  running: "运行中", awaiting_gate: "等待人工放行", completed: "已完成",
  rejected: "已驳回结束", failed: "失败", cancelled: "已取消",
};
export const JUDGE_VERDICT_LABEL: Record<JudgeVerdict, string> & Record<string, string> = {
  done: "完成", blocked: "需人工介入", continue: "继续完善", wait: "等待外部条件",
};

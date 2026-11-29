/**
 * Agent工作流面板 2.0 —— 独立全局主区视图，与会话列表脱钩。
 *
 * 两块：模板管理（可编辑 DAG 画布）/ 实例列表（实例 DAG + 节点详情）。
 * 节点详情：看产出、像对话一样续聊、通过/驳回（可选 rerun/terminate）、停住/失败后重新继续。
 * 数据自取（REST + WS 命令），不进会话 state，也不改会话列表本体。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow, ReactFlowProvider, Background, Controls, MiniMap, Handle, Position,
  addEdge, useNodesState, useEdgesState, useReactFlow, useNodesInitialized,
  type Connection, type Edge, type Node, type NodeProps, type NodeTypes,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type {
  GateRejectMode, PromptAttachment, WorkflowDefView, WorkflowEdgeDef,
  WorkflowInstanceView, WorkflowNodeDef, WorkflowNodeRunView,
} from "../../shared/src/index.js";
import { cockpit, type MsgView } from "./state";
import { dictation, useDictation, useVoicePrefs, type VoicePrefs } from "./voice";
import { DictLevel } from "./DictLevel";
import { IconClose, IconMic, IconPlus, IconRefresh } from "./Icons";
import "./workflow-panel.css";

/** 发起实例时复用「新建会话」输入组件的契约（由 App 把 StartPage 作为 Composer 传进来）。 */
export interface LaunchSubmit {
  text: string;
  backend: string;
  cwd: string;
  /** 模型 / 权限模式 / 思考深度，透传到实例的唯一 agent 会话。 */
  setup: { kind: "model" | "mode" | "config"; value: string; id?: string }[];
  attachments: PromptAttachment[];
}
export interface WorkflowComposerProps {
  cwd?: string;
  onClose: () => void;
  /** 注入后走「发起Agent工作流实例」而不是新建会话。 */
  onSubmit?: (p: LaunchSubmit) => void | Promise<void>;
  showAttachments?: boolean;
  title?: string;
  submitLabel?: string;
  /** 后端默认 id（Agent工作流要 hermes）。 */
  defaultBackend?: string;
  hint?: string;
  /** 是否由组件自己接管 Esc（作为面板内弹层时关掉，避免连面板一起关）。 */
  closeOnEscape?: boolean;
}
export type WorkflowComposer = (props: WorkflowComposerProps) => JSX.Element;

/** 会话页那个聊天记录窗口的渲染器（由 App 把 TranscriptRows 传进来）。
 *  节点详情的只读回放直接用它渲染 MsgView[]，跟会话页长得一模一样；
 *  App 注入而非本模块 import，避免 WorkflowPanel ↔ App 循环依赖（CallMode 同款）。 */
export type TranscriptRenderer = (p: {
  msgs: MsgView[]; sid: string; backend: string; busy: boolean; base: string; speaking?: boolean;
}) => JSX.Element | null;

// ---------- 小工具 ----------
const uid = (prefix: string): string => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
const fmtTime = (n?: number): string => (n ? new Date(n).toLocaleTimeString() : "—");

const statusLabel: Record<string, string> = {
  pending: "待运行", running: "运行中", done: "已完成", awaiting_gate: "待放行",
  failed: "失败", skipped: "已跳过",
};
const instanceLabel: Record<string, string> = {
  running: "运行中", awaiting_gate: "等待人工放行", completed: "已完成",
  rejected: "已驳回结束", failed: "失败", cancelled: "已取消",
};
const judgeVerdictLabel: Record<string, string> = {
  done: "完成", blocked: "需人工介入", continue: "继续完善", wait: "等待外部条件",
};

// ---------- React Flow 自定义节点 ----------
type WfNodeData = { def: WorkflowNodeDef; status?: string };
type FlowNode = Node<WfNodeData, "wf">;

function WfNode({ data, selected }: NodeProps<FlowNode>): JSX.Element {
  const kind = data.def.kind;
  const status = data.status ?? "";
  return (
    <div className={`wfp-node ${kind === "human" ? "is-human" : "is-agent"} ${status ? `st-${status}` : ""} ${selected ? "is-sel" : ""}`}>
      <Handle type="target" position={Position.Left} className="wfp-handle" />
      <div className="wfp-node-kind">{kind === "human" ? "人工节点" : "Agent 节点"}</div>
      <div className="wfp-node-title">{data.def.title || "未命名节点"}</div>
      {status && <div className="wfp-node-status">{statusLabel[status] ?? status}</div>}
      <Handle type="source" position={Position.Right} className="wfp-handle" />
    </div>
  );
}
const NODE_TYPES: NodeTypes = { wf: WfNode as never };

/** fitView 在节点被测量前调用会按 0 尺寸算，导致首尾节点被裁掉（视觉复核实测）。
 *  等 useNodesInitialized 为真后再 fit，切模板/切实例/节点数变化时重算。 */
function useFitOnReady(dep: unknown): void {
  const rf = useReactFlow();
  const ready = useNodesInitialized();
  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => { void rf.fitView({ padding: 0.18, duration: 0, maxZoom: 1 }); }, 60);
    return () => clearTimeout(t);
  }, [ready, dep, rf]);
}

// ---------- 模板画布（可编辑） ----------
function TemplateCanvas({ def, onSaved }: { def: WorkflowDefView; onSaved: () => void }): JSX.Element {
  const [name, setName] = useState(def.name);
  const [description, setDescription] = useState(def.description);
  const [backend, setBackend] = useState(def.backend || "mock");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const initialNodes: FlowNode[] = useMemo(() => def.nodes.map((n) => ({
    id: n.id, type: "wf" as const,
    position: n.position ?? { x: 40, y: 120 },
    data: { def: n },
  })), [def]);
  const initialEdges: Edge[] = useMemo(() => def.edges.map((e) => ({
    id: e.id, source: e.source, target: e.target,
  })), [def]);
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>(initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(initialEdges);
  const onConnect = useCallback((c: Connection) => setEdges((es) => addEdge({ ...c, id: uid("e") }, es)), [setEdges]);
  useFitOnReady(`${def.id}:${nodes.length}`);

  const addNode = (kind: "agent" | "human") => {
    const id = uid("n");
    const defNode: WorkflowNodeDef = {
      id, kind, title: kind === "human" ? "新人工节点" : "新 Agent 节点",
      prompt: kind === "human" ? "给出结果供人工确认。" : "执行当前节点任务。",
      output: "节点产出说明", position: { x: 60 + nodes.length * 40, y: 80 + (nodes.length % 4) * 110 },
    };
    setNodes((ns) => [...ns, { id, type: "wf", position: defNode.position!, data: { def: defNode } }]);
    setSelectedId(id);
  };

  const removeSelected = () => {
    if (!selectedId) return;
    setNodes((ns) => ns.filter((n) => n.id !== selectedId));
    setEdges((es) => es.filter((e) => e.source !== selectedId && e.target !== selectedId));
    setSelectedId(null);
  };

  const patchDef = (patch: Partial<WorkflowNodeDef>) => {
    if (!selectedId) return;
    setNodes((ns) => ns.map((n) => n.id === selectedId ? { ...n, data: { ...n.data, def: { ...n.data.def, ...patch } } } : n));
  };

  const save = () => {
    const defNodes: WorkflowNodeDef[] = nodes.map((n) => ({ ...n.data.def, position: n.position }));
    const defEdges: WorkflowEdgeDef[] = edges.map((e) => ({ id: e.id, source: e.source, target: e.target }));
    const next: WorkflowDefView = {
      ...def, name: name.trim() || def.name, description, backend,
      nodes: defNodes, edges: defEdges, builtin: def.builtin, updatedAt: Date.now(),
    };
    if (def.builtin) {
      // 内置模板只读：保存即另存为副本，避免改坏种子。
      next.id = uid("custom"); next.name = `${next.name}（副本）`; next.builtin = false;
    }
    cockpit.send({ t: "workflow-save-def", def: next });
    setTimeout(onSaved, 120);
  };

  const selected = nodes.find((n) => n.id === selectedId)?.data.def;

  return (
    <div className="wfp-canvas-wrap">
      <div className="wfp-toolbar">
        <input className="wfp-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="模板名称" />
        <input className="wfp-backend" value={backend} onChange={(e) => setBackend(e.target.value)} placeholder="后端(默认 mock)" title="节点内部用哪个 agent 后端跑" />
        <button className="wfp-btn" onClick={() => addNode("agent")}><IconPlus size={13} /> Agent 节点</button>
        <button className="wfp-btn" onClick={() => addNode("human")}><IconPlus size={13} /> 人工节点</button>
        <button className="wfp-btn danger" onClick={removeSelected} disabled={!selectedId}>删节点</button>
        <button className="wfp-btn primary" onClick={save}>保存{def.builtin ? "为副本" : ""}</button>
      </div>
      <input className="wfp-desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="模板说明（一句话）" />
      <div className="wfp-canvas">
        <ReactFlow
          nodes={nodes} edges={edges} nodeTypes={NODE_TYPES}
          onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect}
          onNodeClick={(_, n) => setSelectedId(n.id)}
          onPaneClick={() => setSelectedId(null)}
          fitView fitViewOptions={{ padding: 0.2, maxZoom: 1 }} minZoom={0.12}
          deleteKeyCode={["Backspace", "Delete"]}
        >
          <Background />
          <Controls />
          <MiniMap pannable zoomable />
        </ReactFlow>
      </div>
      {selected && (
        <div className="wfp-config">
          <div className="wfp-config-head">节点配置 <button className="wfp-x" onClick={() => setSelectedId(null)}><IconClose size={13} /></button></div>
          <label>标题<input value={selected.title} onChange={(e) => patchDef({ title: e.target.value })} /></label>
          <label>类型
            <select value={selected.kind} onChange={(e) => patchDef({ kind: e.target.value as "agent" | "human" })}>
              <option value="agent">Agent 节点（自动跑）</option>
              <option value="human">人工节点（跑完要放行）</option>
            </select>
          </label>
          <label>任务指令 / 输入说明<textarea rows={3} value={selected.prompt} onChange={(e) => patchDef({ prompt: e.target.value })} /></label>
          <label>期望产出 / 输出说明<textarea rows={2} value={selected.output} onChange={(e) => patchDef({ output: e.target.value })} /></label>
          <label>后端覆盖（留空用模板默认）<input value={selected.backend ?? ""} onChange={(e) => patchDef({ backend: e.target.value })} placeholder="mock / hermes / ..." /></label>
          <p className="wfp-hint">拖动节点排布，从节点右侧圆点拖到另一个节点左侧圆点即可连线。删除键删选中节点。</p>
        </div>
      )}
    </div>
  );
}

// ---------- 节点详情（只读执行回放 + 续聊 + 门三按钮 + 续跑） ----------
/** 一条带语音的输入框：麦克风 + 电平 + 转写 chip，跟新建会话那套语音能力一致。
 *  target 决定转写落在续聊框还是放行理由框；同一时刻只有一个字段拥有 wf sink。 */
function WfVoiceInput({ target, value, onChange, placeholder, rows = 2, active, listening, dict,
  onStart, micRef }: {
  target: "chat" | "gate"; value: string; onChange: (s: string) => void; placeholder: string; rows?: number;
  active: boolean; listening: boolean; dict: ReturnType<typeof useDictation>;
  onStart: (t: "chat" | "gate") => void; micRef: React.RefObject<HTMLButtonElement>;
}): JSX.Element {
  return (
    <div className="wfp-voice-input">
      <textarea rows={rows} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />
      <div className="wfp-voice-bar">
        <button
          className={`icon-btn dict-mic ${active && listening ? "on rec" : ""}`}
          title={dict.error ? dict.error : listening ? "停止语音输入" : "语音输入"}
          aria-label={`语音输入${target === "gate" ? "放行理由" : "续聊"}`}
          ref={micRef}
          onClick={() => onStart(target)}
        >
          <IconMic size={14} />
        </button>
        {active && (listening || dict.status === "transcribing" || dict.error) ? (
          <div className={`dict-chip ${dict.error ? "err" : ""}`}>
            <IconMic size={12} />
            <DictLevel sink="wf" glowRef={micRef} />
            {dict.error
              ? dict.error
              : dict.status === "requesting"
                ? "等待麦克风…"
                : dict.status === "transcribing"
                  ? "转写中…"
                  : <>{dict.text} <span className="interim">{dict.interim}</span></>}
            {listening ? <button className="dict-stop" onClick={() => dictation.stop()}>stop</button> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function NodeDetail({ instance, node, onDirty, Transcript }: {
  instance: WorkflowInstanceView; node: WorkflowNodeRunView; onDirty: () => void; Transcript?: TranscriptRenderer;
}): JSX.Element {
  const [replay, setReplay] = useState<MsgView[]>([]);
  const [replayTruncated, setReplayTruncated] = useState(false);
  const [text, setText] = useState("");
  const [comment, setComment] = useState("");
  const [err, setErr] = useState("");
  // 语音：本面板打开时接管 wf sink（chat 页此刻没挂载），转写按最后一次按下的麦克风落到续聊框或放行框。
  const dict = useDictation();
  const [prefs] = useVoicePrefs();
  const voiceTarget = useRef<"chat" | "gate">("chat");
  const [activeVoice, setActiveVoice] = useState<"chat" | "gate">("chat");
  const chatMicRef = useRef<HTMLButtonElement>(null);
  const gateMicRef = useRef<HTMLButtonElement>(null);

  // 只读回放：直接读共享 agent 会话的原始 StoredMessage[]，用会话页同一套 ingest + TranscriptRows 渲染。
  const loadReplay = useCallback(() => {
    fetch(`/api/workflow/node-transcript?instance=${encodeURIComponent(instance.id)}`)
      .then((r) => r.json()).then((j) => {
        setReplay(cockpit.buildTranscript(j.messages ?? []));
        setReplayTruncated(!!j.hasOlder);
      }).catch(() => {});
  }, [instance.id]);
  useEffect(() => { loadReplay(); }, [loadReplay]);

  useLayoutEffect(() => {
    dictation.setOwner("wf");
    return () => dictation.setOwner("chat");
  }, []);
  useEffect(() => {
    if (!dictation.owns("wf")) return;
    if (dict.status !== "idle" || !dict.text) return;
    const heard = dictation.consume();
    if (!heard) return;
    if (voiceTarget.current === "gate") setComment((c) => (c.trim() ? `${c.trim()} ${heard}` : heard));
    else setText((c) => (c.trim() ? `${c.trim()} ${heard}` : heard));
  }, [dict.status, dict.text]);
  const startVoice = (t: "chat" | "gate") => {
    voiceTarget.current = t; setActiveVoice(t);
    // 按麦克风那一刻重新认领 owner：注入的 StartPage(owner=start)关闭时会把 owner 复位成
    // "chat"，而Agent工作流面板打开时 chat composer 根本没挂载、没人认领 "wf"。在这里绑定
    // owner 与真正收字的框，天然抗任何外部 clobber（审查 A-H1）。
    dictation.setOwner("wf");
    dictation.cancel(); void dictation.start(prefs);
  };
  const listening = dict.status === "listening" || dict.status === "recording" || dict.status === "requesting";

  const sendChat = () => {
    const t = text.trim(); if (!t) return;
    if (listening && activeVoice === "chat") dictation.stop();
    cockpit.send({ t: "workflow-node-chat", instanceId: instance.id, nodeId: node.nodeId, text: t });
    // 续聊写进共享会话，回放刷新一次即可看到新消息（发送仍走这个续聊框，不在回放窗口里发）。
    setText(""); setTimeout(loadReplay, 400);
  };
  /** 三个平级按钮：通过 / 驳回（理由回灌重跑，理由选填）/ 终止（整个实例结束，无需理由）。 */
  const decide = (decision: "approve" | "reject", mode?: GateRejectMode) => {
    if (listening && activeVoice === "gate") dictation.stop();
    setErr("");
    cockpit.send({
      t: "workflow-gate-decide", instanceId: instance.id, nodeId: node.nodeId,
      decision, mode: decision === "reject" ? (mode ?? "rerun") : undefined, comment,
      decisionId: uid("dec"),
    });
    setTimeout(onDirty, 200);
  };
  // 人工门未裁决时不允许续跑（r2-H1）：只按实例状态判断，recover 后的 failed 可续跑。
  const pendingGate = instance.status === "awaiting_gate";
  // 「终止（结束）」= rejected 是终态，不再显示「重新继续」（低危 L2）；取消/失败仍可人工续跑。
  const canContinue = ["failed", "cancelled"].includes(instance.status)
    || ["failed", "awaiting_gate"].includes(node.status);

  // 续聊输入：人工门时与门卡一起进 sticky dock（否则 sticky 门卡会盖住「发送」按钮）。
  const chatInput = (
    <div className="wfp-chat-input">
      <WfVoiceInput target="chat" value={text} onChange={setText} placeholder="继续跟这个节点聊…"
        active={activeVoice === "chat"} listening={listening} dict={dict} onStart={startVoice} micRef={chatMicRef} />
      <button className="wfp-btn primary" onClick={sendChat} disabled={!text.trim()}>发送</button>
    </div>
  );

  return (
    <div className="wfp-detail">
      <div className="wfp-detail-head">
        <div><b>{node.title}</b> <span className={`wfp-chip st-${node.status}`}>{statusLabel[node.status] ?? node.status}</span></div>
        <span className="wfp-dim">{node.kind === "human" ? "人工节点" : "Agent 节点"}</span>
      </div>
      <section className="wfp-sec">
        <h4>节点产出（下游权威输入）</h4>
        <pre className="wfp-pre out">{node.output || "（暂无产出）"}</pre>
      </section>
      {node.error && <section className="wfp-sec"><h4>错误</h4><pre className="wfp-pre err">{node.error}</pre></section>}
      {node.judge && (
        <section className="wfp-sec wfp-judge">
          <h4>验收裁定 <span className={`wfp-judge-v vd-${node.judge.verdict}`}>{judgeVerdictLabel[node.judge.verdict] ?? node.judge.verdict}</span>
            <span className="wfp-dim"> · 第 {node.judge.attempt} 次</span></h4>
          {node.judge.reason && <div className="wfp-judge-reason">{node.judge.reason}</div>}
          {node.judge.evidence && <pre className="wfp-pre judge-ev">{node.judge.evidence}</pre>}
          {node.judge.failed && <div className="wfp-dim">judge 未正常返回，已按「继续」兜底，不会误判完成。</div>}
          {node.judge.verdict === "blocked" && <div className="wfp-dim">卡在权限/登录/审批 — 请在下方人工放行后原地重跑本节点。</div>}
        </section>
      )}

      <section className="wfp-sec wfp-chat">
        <h4>执行过程回放（初始指令 → 结束 · 只读）</h4>
        <div className="wfp-chat-log wfp-replay-log">
          {replayTruncated && <div className="wfp-dim">仅显示最近的执行记录（更早部分已省略）。</div>}
          {replay.length === 0 && <div className="wfp-dim">还没有执行记录。</div>}
          {Transcript && node.sessionId
            ? <div className="wfp-transcript">{Transcript({ msgs: replay, sid: node.sessionId, backend: instance.backend, busy: false, base: instance.cwd })}</div>
            : null}
        </div>
        {node.status !== "awaiting_gate" && chatInput}
      </section>

      {node.status === "awaiting_gate" ? (
        <div className="wfp-detail-dock">
          {chatInput}
          <section className="wfp-sec wfp-gate">
            <h4>人工放行</h4>
            <WfVoiceInput target="gate" value={comment} onChange={setComment} placeholder="理由选填：驳回会回灌给本节点重跑；终止无需填写"
              active={activeVoice === "gate"} listening={listening} dict={dict} onStart={startVoice} micRef={gateMicRef} />
            {err && <div className="wfp-err">{err}</div>}
            <div className="wfp-gate-actions three">
              <button className="wfp-btn ok" onClick={() => decide("approve")}>通过</button>
              <button className="wfp-btn warn" onClick={() => decide("reject", "rerun")}>驳回</button>
              <button className="wfp-btn danger" onClick={() => decide("reject", "terminate")}>终止（结束）</button>
            </div>
          </section>
        </div>
      ) : (
        canContinue && !pendingGate && <section className="wfp-sec">
          <button className="wfp-btn primary" onClick={() => { cockpit.send({ t: "workflow-continue", instanceId: instance.id }); setTimeout(onDirty, 200); }}>
            重新继续（从当前节点续跑）
          </button>
        </section>
      )}
    </div>
  );
}

/** 节点详情开/关会改变画布宽度，宽度变化后重新 fit，避免 DAG 被挤窄后节点跑出视口（#2）。
 *  不依赖 useNodesInitialized：宽度变窄时它会短暂翻 false，正好把这次 refit 吞掉。 */
function RefitOnDetail({ dep }: { dep: string }): null {
  const rf = useReactFlow();
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; } // 首次挂载交给 ReactFlow 的 fitView
    const t = setTimeout(() => { void rf.fitView({ padding: 0.12, duration: 0, maxZoom: 1 }); }, 140);
    return () => clearTimeout(t);
  }, [dep, rf]);
  return null;
}

// ---------- 实例 DAG（只读，按状态着色） ----------
function InstanceView({ instance, onDirty, Transcript }: {
  instance: WorkflowInstanceView; onDirty: () => void; Transcript?: TranscriptRenderer;
}): JSX.Element {
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const nodes: FlowNode[] = instance.nodes.map((nr, i) => ({
    id: nr.nodeId, type: "wf",
    position: { x: 40 + (i % 5) * 200, y: 60 + Math.floor(i / 5) * 150 },
    data: { def: { id: nr.nodeId, kind: nr.kind, title: nr.title, prompt: "", output: "" }, status: nr.status },
  }));
  const edges: Edge[] = instance.order.slice(1).map((id, i) => ({ id: `ie${i}`, source: instance.order[i], target: id }));
  const selected = instance.nodes.find((n) => n.nodeId === selectedNodeId);
  useFitOnReady(`${instance.id}:${instance.nodes.length}`);

  return (
    <div className="wfp-instance">
      <div className="wfp-instance-head">
        <div className="wfp-instance-title"><b>{instance.title}</b> <span className={`wfp-chip st-${instance.status}`}>{instanceLabel[instance.status] ?? instance.status}</span> <small className="wfp-dim">模板：{instance.defName}</small></div>
        <div className="wfp-instance-actions">
          {instance.status === "running" ? (
            <button className="wfp-btn danger" onClick={() => { cockpit.send({ t: "workflow-cancel", instanceId: instance.id }); setTimeout(onDirty, 200); }}>取消实例</button>
          ) : instance.status === "awaiting_gate" ? (
            <span className="wfp-dim">请在节点详情放行/驳回</span>
          ) : ["failed", "cancelled"].includes(instance.status) ? (
            <button className="wfp-btn primary" onClick={() => { cockpit.send({ t: "workflow-continue", instanceId: instance.id }); setTimeout(onDirty, 200); }}>重新继续</button>
          ) : null}
          <span className="wfp-dim">发起于 {fmtTime(instance.createdAt)}</span>
        </div>
      </div>
      <div className="wfp-instance-initial"><b>初始输入：</b>{instance.initialInput}</div>
      {instance.error && <div className="wfp-err">{instance.error}</div>}
      <div className="wfp-instance-body">
        <div className="wfp-canvas">
          <ReactFlow nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} onNodeClick={(_, n) => setSelectedNodeId(n.id)} fitView fitViewOptions={{ padding: 0.15, maxZoom: 1 }} minZoom={0.12} nodesDraggable={false}>
            <Background /><Controls /><MiniMap pannable zoomable />
            <RefitOnDetail dep={`${instance.id}:${instance.nodes.length}:${selectedNodeId ?? "none"}`} />
          </ReactFlow>
          {/* 没选中节点时的提示做成画布内浮层，不再作为 flex 兄弟占满宽度把 DAG 挤成 0（试玩 #2）。 */}
          {!selected && <div className="wfp-canvas-hint">点开任意节点看产出、续聊、放行 / 驳回。</div>}
        </div>
        {selected && <NodeDetail key={`${instance.id}:${selected.nodeId}`} instance={instance} node={selected} onDirty={onDirty} Transcript={Transcript} />}
      </div>
    </div>
  );
}

// ---------- 面板主体 ----------
export function WorkflowPanel({ onClose, Composer, Transcript }: {
  onClose: () => void; Composer?: WorkflowComposer; Transcript?: TranscriptRenderer;
}): JSX.Element {
  const [tab, setTab] = useState<"templates" | "instances">("templates");
  const [defs, setDefs] = useState<WorkflowDefView[]>([]);
  const [instances, setInstances] = useState<WorkflowInstanceView[]>([]);
  const [defId, setDefId] = useState<string | null>(null);
  const [instId, setInstId] = useState<string | null>(null);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [err, setErr] = useState("");

  const loadDefs = useCallback(() => {
    fetch("/api/workflow/defs").then((r) => r.json()).then((j) => {
      setDefs(j.defs ?? []);
      setDefId((cur) => cur && (j.defs ?? []).some((d: WorkflowDefView) => d.id === cur) ? cur : (j.defs?.[0]?.id ?? null));
    }).catch((e) => setErr(String(e)));
  }, []);
  const loadInstances = useCallback(() => {
    fetch("/api/workflow/instances").then((r) => r.json()).then((j) => {
      setInstances(j.instances ?? []);
      setInstId((cur) => cur && (j.instances ?? []).some((i: WorkflowInstanceView) => i.id === cur) ? cur : (j.instances?.[0]?.id ?? null));
    }).catch(() => {});
  }, []);

  useEffect(() => { loadDefs(); loadInstances(); }, [loadDefs, loadInstances]);
  // 发起回执：拿到服务端明确给出的新实例 id，直接选中并跳到实例列表，不靠列表顺序/时序猜（#1）。
  useEffect(() => {
    const onStarted = (ev: Event) => {
      const id = (ev as CustomEvent<string>).detail;
      if (!id) return;
      setInstId(id);
      setTab("instances");
      void loadInstances();
    };
    window.addEventListener("hermes-studio:workflow-started", onStarted);
    return () => window.removeEventListener("hermes-studio:workflow-started", onStarted);
  }, [loadInstances]);
  // 实例状态靠轮询刷新（节点推进/门/产出）；模板画布不做轮询，避免拖动时被回写打断。
  useEffect(() => {
    const t = setInterval(loadInstances, 900);
    return () => clearInterval(t);
  }, [loadInstances]);

  const def = defs.find((d) => d.id === defId) ?? null;
  const inst = instances.find((i) => i.id === instId) ?? null;
  // 注入提交回调：复用「新建会话」输入组件（App 传入的 Composer），拿到的 prompt/setup/附件
  // 全部透传到 workflow-start，再由服务端应用到实例共用的那一个 agent 会话。
  const onSubmitLaunch = (p: LaunchSubmit) => {
    if (!def) { setErr("选一个模板再发起"); return; }
    setErr("");
    cockpit.send({
      t: "workflow-start", defId: def.id, input: p.text,
      cwd: p.cwd || undefined, backend: p.backend || undefined,
      setup: p.setup, attachments: p.attachments,
    });
    // 跳转/选中由服务端 workflow-started 回执驱动（见上），不再用 250ms 后取列表第一条猜。
  };

  return (
    <ReactFlowProvider>
      <section className="wfp-panel" data-workflow-panel>
        <header className="wfp-head">
          <h2>Agent工作流</h2>
          <div className="wfp-tabs">
            <button className={tab === "templates" ? "on" : ""} onClick={() => setTab("templates")}>模板管理</button>
            <button className={tab === "instances" ? "on" : ""} onClick={() => setTab("instances")}>实例列表</button>
          </div>
          <button className="wfp-close" onClick={onClose} title="关闭（Esc）"><IconClose size={16} /></button>
        </header>
        {err && <div className="wfp-err global">{err}</div>}
        <div className="wfp-layout">
          <aside className="wfp-list">
            {tab === "templates" ? (
              <>
                <div className="wfp-list-title">模板库 <button className="wfp-icon-btn" title="刷新" onClick={loadDefs}><IconRefresh size={13} /></button></div>
                {defs.map((d) => (
                  <button key={d.id} className={`wfp-list-item ${d.id === defId ? "on" : ""}`} onClick={() => setDefId(d.id)}>
                    <b>{d.name}</b><small>{d.nodes.length} 节点 · {d.nodes.filter((n) => n.kind === "human").length} 人工门{d.builtin ? " · 内置" : ""}</small>
                  </button>
                ))}
                <div className="wfp-start-box">
                  <div className="wfp-list-title">发起实例</div>
                  {def ? <div className="wfp-dim">模板：{def.name}</div> : null}
                  <button className="wfp-btn primary wide" onClick={() => setLaunchOpen(true)} disabled={!def}>
                    发起实例
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="wfp-list-title">实例 <button className="wfp-icon-btn" title="刷新" onClick={loadInstances}><IconRefresh size={13} /></button></div>
                {instances.length === 0 && <div className="wfp-dim pad">还没有实例。去「模板管理」选模板填一句 prompt 发起。</div>}
                {instances.map((i) => (
                  <button key={i.id} className={`wfp-list-item ${i.id === instId ? "on" : ""}`} onClick={() => setInstId(i.id)}>
                    <b>{i.title}</b><small>模板：{i.defName} · <span className={`wfp-chip st-${i.status}`}>{instanceLabel[i.status] ?? i.status}</span> · {fmtTime(i.createdAt)}</small>
                  </button>
                ))}
              </>
            )}
          </aside>
          <div className="wfp-content">
            {tab === "templates"
              ? (def ? <TemplateCanvas key={def.id} def={def} onSaved={loadDefs} /> : <div className="wfp-empty">没有模板</div>)
              : (inst ? <InstanceView key={inst.id} instance={inst} onDirty={loadInstances} Transcript={Transcript} /> : <div className="wfp-empty">选一个实例查看 DAG</div>)}
          </div>
        </div>
        {launchOpen && Composer ? (
          <Composer
            onClose={() => setLaunchOpen(false)}
            onSubmit={(p) => { setLaunchOpen(false); onSubmitLaunch(p); }}
            defaultBackend="hermes"
            title="发起 Agent工作流实例"
            submitLabel="发起实例 (Enter)"
            hint={def ? `模板「${def.name}」· 这里的输入/模型/后端/附件会沿实例全程共用` : ""}
            closeOnEscape={false}
          />
        ) : null}
      </section>
    </ReactFlowProvider>
  );
}

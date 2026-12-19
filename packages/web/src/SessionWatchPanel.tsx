// Session-scoped proactive watch panel (v0.61.0, redesign v0.61.1).
// Opened from the session head icon+count entry or the single BackgroundRow watch row.
// Creates and drives real runtime watches (owner = this session): create/pause/resume/patrol/stop/
// finish/edit/detail, attention actions, run timeline. The server owns scheduling/wake/outbox; this
// panel only renders state and sends intents, and never shows a create form the runtime cannot run.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { WatchView } from "../../shared/src/index.js";
import { cockpit } from "./state";
import { useEscape } from "./useDismiss";
import { IconActivity, IconClose, IconEye, IconPlus, IconRefresh } from "./Icons";

const ago = (ts?: number | null): string => {
  if (!ts) return "—";
  const d = Math.max(0, Date.now() - ts);
  if (d < 60_000) return "刚刚";
  if (d < 3_600_000) return `${Math.round(d / 60_000)} 分钟前`;
  if (d < 86_400_000) return `${Math.round(d / 3_600_000)} 小时前`;
  return `${Math.round(d / 86_400_000)} 天前`;
};
const when = (ts?: number | null): string => {
  if (!ts) return "—";
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const isTerminal = (s: string): boolean => s === "done" || s === "closed_no_change" || s === "failed" || s === "stopped";

async function req(path: string, method: "POST" | "PATCH" | "GET" = "POST", body?: unknown): Promise<{ ok: boolean; body: any; error?: string }> {
  try {
    const res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const out = await res.json().catch(() => ({}));
    return res.ok ? { ok: true, body: out } : { ok: false, body: out, error: String(out.error ?? out.code ?? `HTTP ${res.status}`) };
  } catch (e) {
    return { ok: false, body: {}, error: String((e as Error)?.message ?? e) };
  }
}

export function SessionWatchPanel({
  sessionId,
  onClose,
  anchorRef,
}: {
  sessionId: string;
  onClose: () => void;
  anchorRef?: RefObject<HTMLButtonElement | null>;
}): JSX.Element {
  const snap = useSyncExternalStore(cockpit.subscribe, cockpit.getSnapshot);
  const readOnly = Boolean(snap.authInfo?.readOnly);
  const runtime = snap.runtime;
  const runtimeOk = runtime?.enabled !== false;
  const observerOk = runtime?.observerAvailable !== false;
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<"supervise" | "scheduled" | "patrol">("supervise");
  const [goal, setGoal] = useState("");
  const [instruction, setInstruction] = useState("");
  const [scheduleKind, setScheduleKind] = useState<"interval" | "once" | "cron">("interval");
  const [intervalSec, setIntervalSec] = useState("600");
  const [onceAt, setOnceAt] = useState("");
  const [cron, setCron] = useState("0 3 * * *");
  const [timezone, setTimezone] = useState("");
  const [patrolOn, setPatrolOn] = useState(true);
  const [patrolMin, setPatrolMin] = useState("10");
  const [wakeMode, setWakeMode] = useState<"never" | "attention" | "terminal" | "both">("both");
  const [detail, setDetail] = useState<WatchView | null>(null);
  const [editId, setEditId] = useState("");
  const [editTitle, setEditTitle] = useState("");
  const [editInstruction, setEditInstruction] = useState("");
  const [finishId, setFinishId] = useState("");
  const [finishOutcome, setFinishOutcome] = useState<"done" | "closed_no_change" | "failed">("done");
  const [finishSummary, setFinishSummary] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [coords, setCoords] = useState({ top: 56, left: 8, maxH: 660 });

  useEscape(true, onClose);

  // Keep the desktop floating panel inside the viewport at every width; phones override position
  // with the fixed bottom-sheet rules in theme.css (the custom properties are ignored there).
  useLayoutEffect(() => {
    const place = (): void => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const gap = 8;
      const width = Math.min(540, vw - gap * 2);
      const anchor = anchorRef?.current ?? document.querySelector<HTMLElement>("[data-session-watch-toggle]");
      const r = anchor?.getBoundingClientRect();
      const left = Math.max(gap, Math.min(r ? r.left : gap, vw - width - gap));
      const top = Math.max(gap, Math.min(r ? r.bottom + 8 : 56, vh - 200));
      setCoords({ top, left, maxH: Math.max(240, vh - top - gap) });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchorRef]);

  const watches = useMemo(
    () => snap.watches.filter((w) => w.ownerSessionId === sessionId || w.targets.some((t) => t.id === sessionId)),
    [snap.watches, sessionId],
  );
  const sortKey = (w: WatchView): number => (isTerminal(w.state) ? 2 : w.state === "paused" || w.state === "waiting" ? 1 : 0);
  const sorted = useMemo(() => [...watches].sort((a, b) => sortKey(a) - sortKey(b) || b.updatedAt - a.updatedAt), [watches]);
  const activeCount = watches.filter((w) => !isTerminal(w.state) && w.state !== "paused" && w.state !== "waiting").length;
  const attentionCount = watches.filter((w) => !isTerminal(w.state)).reduce((n, w) => n + w.attentions.length, 0);

  const run = useCallback(async (key: string, path: string, method: "POST" | "PATCH" = "POST", body: unknown = {}): Promise<boolean> => {
    if (readOnly) return false;
    setBusy(key); setErr("");
    const out = await req(path, method, body);
    setBusy("");
    if (!out.ok) { setErr(out.error ?? "failed"); return false; }
    void cockpit.refreshWatches();
    if (detail) void openDetail(detail.id);
    return true;
  }, [readOnly, detail]);

  const openDetail = async (id: string): Promise<void> => {
    const out = await req(`/api/watches/${encodeURIComponent(id)}`, "GET");
    if (out.ok) setDetail(out.body as WatchView);
  };

  const create = async (): Promise<void> => {
    if (!title.trim()) { setErr("标题必填"); return; }
    const body: Record<string, unknown> = {
      title: title.trim(), mode, ownerSessionId: sessionId,
      ...(goal.trim() ? { goal: goal.trim() } : {}),
      ...(instruction.trim() ? { instruction: instruction.trim() } : {}),
      targets: [{ id: sessionId, kind: "session" }],
      wakePolicy: { mode: wakeMode },
    };
    if (mode === "scheduled") {
      if (scheduleKind === "interval") {
        const ms = Number(intervalSec) * 1000;
        if (!Number.isFinite(ms) || ms < 60_000) { setErr("定时间隔至少 60 秒"); return; }
        body.schedule = { intervalMs: ms, ...(timezone.trim() ? { timezone: timezone.trim() } : {}) };
      } else if (scheduleKind === "once") {
        const t = Date.parse(onceAt);
        if (!Number.isFinite(t)) { setErr("请选择有效的到点时间"); return; }
        body.schedule = { onceAt: t, ...(timezone.trim() ? { timezone: timezone.trim() } : {}) };
      } else {
        if (!cron.trim()) { setErr("cron 必填"); return; }
        body.schedule = { cron: cron.trim(), ...(timezone.trim() ? { timezone: timezone.trim() } : {}) };
      }
      body.patrol = { enabled: false };
    } else {
      const mins = Number(patrolMin);
      if (!Number.isFinite(mins) || mins < 1) { setErr("巡检间隔至少 1 分钟"); return; }
      body.patrol = {
        enabled: patrolOn,
        intervalMs: Math.round(mins * 60_000),
        idleBackoffMs: Math.round(mins * 60_000 * 3),
      };
      if (mode === "patrol") body.schedule = null;
    }
    const ok = await run("create", "/api/watches", "POST", body);
    if (ok) {
      setTitle(""); setGoal(""); setInstruction(""); setShowForm(false);
    }
  };

  const saveEdit = async (id: string): Promise<void> => {
    const body: Record<string, unknown> = {};
    if (editTitle.trim()) body.title = editTitle.trim();
    body.instruction = editInstruction.trim();
    if (await run(`edit:${id}`, `/api/watches/${encodeURIComponent(id)}`, "PATCH", body)) { setEditId(""); }
  };

  const submitFinish = async (id: string): Promise<void> => {
    if (await run(`finish:${id}`, `/api/watches/${encodeURIComponent(id)}/finish`, "POST", { outcome: finishOutcome, summary: finishSummary.trim() })) {
      setFinishId(""); setFinishSummary("");
    }
  };

  const runtimeText = runtimeOk
    ? observerOk
      ? `${activeCount} 进行中${attentionCount ? ` · ${attentionCount} 待处理` : ""}`
      : "巡检降级"
    : "Runtime 不可用";

  const panel = (
    <>
      <div className="watch-panel-scrim" data-watch-panel-scrim onClick={onClose} />
      <div
        className="watch-panel"
        data-session-watch-panel
        role="dialog"
        aria-modal="false"
        aria-label="会话关注"
        style={{ "--watch-panel-top": `${coords.top}px`, "--watch-panel-left": `${coords.left}px`, "--watch-panel-max-h": `${coords.maxH}px` } as CSSProperties}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="watch-panel-head">
          <span className="watch-panel-title">
            <span className="watch-panel-mark" aria-hidden><IconEye size={15} /></span>
            <strong>关注</strong>
          </span>
          <span className="watch-panel-sub" data-watch-runtime-state={runtimeOk ? (observerOk ? "ok" : "degraded") : "unavailable"}>
            <span className="watch-runtime-dot" aria-hidden />
            {runtimeText}
          </span>
          <span className="watch-panel-spacer" />
          <button
            type="button" className="icon-btn watch-head-icon"
            title="在 Activity 查看全部关注" aria-label="在 Activity 查看全部关注"
            data-watch-open-activity
            onClick={() => { window.dispatchEvent(new CustomEvent("hermes-studio:open-activity")); onClose(); }}
          ><IconActivity size={15} /></button>
          <button
            type="button" className="icon-btn watch-head-icon" title="刷新" aria-label="刷新关注"
            onClick={() => { void cockpit.refreshWatches(); if (detail) void openDetail(detail.id); }}
          ><IconRefresh size={15} /></button>
          <button
            type="button" className="icon-btn watch-head-icon" title="关闭" aria-label="关闭关注面板"
            onClick={onClose} data-watch-panel-close
          ><IconClose size={16} /></button>
          <button type="button" className="watch-btn primary watch-new-btn" disabled={readOnly || !runtimeOk} onClick={() => setShowForm((v) => !v)} data-watch-new-toggle>
            <IconPlus size={13} />{showForm ? "收起" : "新建"}
          </button>
        </div>
        <div className="watch-panel-body">
          {err ? <p className="watch-alert" role="alert" data-watch-panel-error>{err}</p> : null}
          {!runtimeOk ? <p className="watch-note" data-watch-runtime-note>服务端 Watch Runtime 当前不可用，创建入口已隐藏（不会出现能建却不能运行的空壳）。</p> : null}
          {runtimeOk && !observerOk ? <p className="watch-note" data-watch-observer-note>LLM Patrol 当前不可用：确定性 Sensor 继续工作，巡检会标记降级。</p> : null}
          {showForm && runtimeOk ? (
            <div className="watch-form" data-watch-form>
              <div className="watch-form-grid">
                <label className="watch-field wide">
                  <span className="watch-label">关注什么</span>
                  <input className="act-input" placeholder="例如：跟进上游 Release / 完成部署" value={title} onChange={(e) => setTitle(e.target.value)} data-watch-title disabled={readOnly} />
                </label>
                <label className="watch-field">
                  <span className="watch-label">类型</span>
                  <select className="act-input" value={mode} onChange={(e) => setMode(e.target.value as typeof mode)} data-watch-mode disabled={readOnly}>
                    <option value="supervise">监督会话（Sensor + 巡检）</option>
                    <option value="scheduled">定时关注（到点唤醒本会话）</option>
                    <option value="patrol">周期巡检（只读观察者）</option>
                  </select>
                </label>
                <label className="watch-field">
                  <span className="watch-label">目标（可选）</span>
                  <input className="act-input" placeholder="想达成什么" value={goal} onChange={(e) => setGoal(e.target.value)} data-watch-goal disabled={readOnly} />
                </label>
                <label className="watch-field wide">
                  <span className="watch-label">给本会话的指令（到点 / 唤醒时收到）</span>
                  <input className="act-input" placeholder="例如：检查上游 Release 并更新文档" value={instruction} onChange={(e) => setInstruction(e.target.value)} data-watch-instruction disabled={readOnly} />
                </label>
              </div>
              {mode === "scheduled" ? (
                <div className="watch-form-grid">
                  <label className="watch-field">
                    <span className="watch-label">触发方式</span>
                    <select className="act-input" value={scheduleKind} onChange={(e) => setScheduleKind(e.target.value as typeof scheduleKind)} data-watch-schedule-kind disabled={readOnly}>
                      <option value="interval">固定间隔</option>
                      <option value="once">到点一次</option>
                      <option value="cron">cron</option>
                    </select>
                  </label>
                  <label className="watch-field">
                    <span className="watch-label">{scheduleKind === "interval" ? "间隔（秒，≥60）" : scheduleKind === "once" ? "到点时间" : "cron（5 字段）"}</span>
                    {scheduleKind === "interval" ? (
                      <input className="act-input" type="number" min={60} value={intervalSec} onChange={(e) => setIntervalSec(e.target.value)} data-watch-interval-sec disabled={readOnly} title="秒（≥60）" />
                    ) : scheduleKind === "once" ? (
                      <input className="act-input" type="datetime-local" value={onceAt} onChange={(e) => setOnceAt(e.target.value)} data-watch-once-at disabled={readOnly} />
                    ) : (
                      <input className="act-input" placeholder="5 字段 cron" value={cron} onChange={(e) => setCron(e.target.value)} data-watch-cron disabled={readOnly} />
                    )}
                  </label>
                  <label className="watch-field wide">
                    <span className="watch-label">时区（可选）</span>
                    <input className="act-input" placeholder="Asia/Shanghai" value={timezone} onChange={(e) => setTimezone(e.target.value)} data-watch-timezone disabled={readOnly} />
                  </label>
                </div>
              ) : (
                <div className="watch-form-grid">
                  <label className="watch-field">
                    <span className="watch-label">巡检</span>
                    <span className="watch-field-inline">
                      <label className="watch-check" title="周期性只读巡检；关闭后只剩确定性 Sensor">
                        <input type="checkbox" checked={patrolOn} onChange={(e) => setPatrolOn(e.target.checked)} data-watch-patrol-enabled disabled={readOnly} /> 开启 LLM 巡检
                      </label>
                    </span>
                  </label>
                  <label className="watch-field">
                    <span className="watch-label">巡检间隔（分钟）</span>
                    <input className="act-input" type="number" min={1} value={patrolMin} onChange={(e) => setPatrolMin(e.target.value)} data-watch-patrol-min disabled={readOnly} title="巡检间隔（分钟，活跃期默认 10）" />
                  </label>
                </div>
              )}
              <div className="watch-form-grid">
                <label className="watch-field wide">
                  <span className="watch-label">唤醒策略</span>
                  <select className="act-input" value={wakeMode} onChange={(e) => setWakeMode(e.target.value as typeof wakeMode)} data-watch-wake-mode disabled={readOnly}>
                    <option value="both">重要进展唤醒本会话（attention + 完成）</option>
                    <option value="attention">仅 attention 唤醒</option>
                    <option value="terminal">仅完成唤醒</option>
                    <option value="never">不唤醒（只记面板 / 早报）</option>
                  </select>
                </label>
              </div>
              <div className="watch-form-foot">
                <span className="watch-form-hint">创建后由 Watch Runtime 持久运行</span>
                <button type="button" className="watch-btn" onClick={() => setShowForm(false)}>取消</button>
                <button type="button" className="watch-btn primary" disabled={readOnly || busy === "create" || !title.trim()} onClick={() => void create()} data-watch-create>创建关注</button>
              </div>
            </div>
          ) : null}
          <div className="watch-panel-list" data-watch-list>
            {sorted.length ? sorted.map((w) => (
              <div key={w.id} className="watch-item" data-session-watch={w.id} data-watch-state={w.state} data-watch-phase={w.state} data-watch-mode={w.mode ?? "external"}>
                <div className="watch-item-head">
                  <span className={`watch-dot ${w.state}`} aria-hidden />
                  <strong className="watch-item-title" title={w.title}>{w.title}</strong>
                  <span className="watch-tag mode" data-watch-mode-badge>{w.mode ?? "external"}</span>
                  <span className={`watch-tag state-${w.state}`} data-watch-state-badge>{w.state}</span>
                  {w.sensorBound ? <span className="watch-tag" data-watch-sensor-bound>Sensor 已绑定</span> : null}
                  {w.runtimeNote ? <span className="watch-tag danger" data-watch-runtime-note-item>{w.runtimeNote}</span> : null}
                  {w.attentions.length ? <span className="watch-tag danger">待处理 {w.attentions.length}</span> : null}
                </div>
                <div className="watch-meta" data-watch-summary>{w.progress || w.summary || w.goal || "（暂无进展）"}</div>
                <div className="watch-meta watch-meta-sub">
                  {w.mode === "scheduled" && w.nextRunAt ? <span data-watch-next-run={w.nextRunAt} data-watch-next-kind="wake">下次唤醒 {when(w.nextRunAt)}</span> : null}
                  {w.mode !== "scheduled" && w.patrol?.enabled ? <span data-watch-next-run={w.nextRunAt ?? ""} data-watch-next-kind="patrol">巡检 {Math.round(w.patrol.intervalMs / 60_000)} 分钟/次 · 下次巡检 {when(w.nextRunAt)}</span> : null}
                  {w.lastLookAt ? <span>上次巡检 {ago(w.lastLookAt)}</span> : null}
                  {w.wakePolicy ? <span data-watch-wake-policy={w.wakePolicy.mode}>唤醒={w.wakePolicy.mode} · 预算 {w.wakePolicy.maxPerHour}/时 {w.wakePolicy.maxPerDay}/日</span> : null}
                  {w.wakePaused ? <span className="watch-warn">主动唤醒已暂停（连续无互动）</span> : null}
                  <span>更新 {ago(w.updatedAt)}</span>
                </div>
                {w.attentions.length ? (
                  <ul className="watch-attn-list">
                    {w.attentions.map((a) => (
                      <li key={a.fingerprint} data-watch-attention={a.fingerprint}>
                        <span className="watch-attn-mark" aria-hidden />
                        <div className="watch-attn-main">
                          <span className="watch-attn-text">{a.summary}</span>
                          {a.urgency === "later" ? <span className="watch-tag">稍后</span> : null}
                        </div>
                        <div className="watch-attn-acts">
                          <button type="button" className="watch-btn" disabled={readOnly || busy === `ack:${w.id}:${a.fingerprint}`}
                            onClick={() => void run(`ack:${w.id}:${a.fingerprint}`, `/api/watches/${encodeURIComponent(w.id)}/ack`, "POST", { fingerprint: a.fingerprint })}
                            data-watch-ack>知道了</button>
                          <button type="button" className="watch-btn" disabled={readOnly || busy === `resolve:${w.id}:${a.fingerprint}`}
                            onClick={() => void run(`resolve:${w.id}:${a.fingerprint}`, `/api/watches/${encodeURIComponent(w.id)}/resolve`, "POST", { fingerprint: a.fingerprint })}
                            data-watch-resolve>已解决</button>
                          <button type="button" className="watch-btn accent" disabled={readOnly || busy === `wake:${w.id}`}
                            onClick={() => void run(`wake:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/wake-now`, "POST", { summary: a.summary })}
                            data-watch-wake-now>回到会话处理</button>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {editId === w.id ? (
                  <div className="watch-form-row" data-watch-edit-form={w.id}>
                    <input className="act-input" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} placeholder="标题" data-watch-edit-title disabled={readOnly} />
                    <input className="act-input" value={editInstruction} onChange={(e) => setEditInstruction(e.target.value)} placeholder="指令" data-watch-edit-instruction disabled={readOnly} />
                    <button type="button" className="watch-btn primary" disabled={readOnly || busy === `edit:${w.id}`} onClick={() => void saveEdit(w.id)} data-watch-edit-save>保存</button>
                    <button type="button" className="watch-btn" onClick={() => setEditId("")}>取消</button>
                  </div>
                ) : null}
                {finishId === w.id ? (
                  <div className="watch-form-row" data-watch-finish-form={w.id}>
                    <select className="act-input" value={finishOutcome} onChange={(e) => setFinishOutcome(e.target.value as typeof finishOutcome)} data-watch-finish-outcome disabled={readOnly}>
                      <option value="done">done · 完成</option>
                      <option value="closed_no_change">closed_no_change · 无变化结束</option>
                      <option value="failed">failed · 失败</option>
                    </select>
                    <input className="act-input" placeholder="结束摘要" value={finishSummary} onChange={(e) => setFinishSummary(e.target.value)} data-watch-finish-summary disabled={readOnly} />
                    <button type="button" className="watch-btn primary" disabled={readOnly || busy === `finish:${w.id}`} onClick={() => void submitFinish(w.id)} data-watch-finish-submit>确认结束</button>
                    <button type="button" className="watch-btn" onClick={() => setFinishId("")}>取消</button>
                  </div>
                ) : null}
                <div className="watch-item-acts">
                  {!isTerminal(w.state) && w.state !== "paused" ? (
                    <button type="button" className="watch-btn" disabled={readOnly || busy === `pause:${w.id}`}
                      onClick={() => void run(`pause:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/pause`, "POST", {})} data-watch-pause>暂停</button>
                  ) : null}
                  {!isTerminal(w.state) && w.state === "paused" ? (
                    <button type="button" className="watch-btn accent" disabled={readOnly || busy === `resume:${w.id}`}
                      onClick={() => void run(`resume:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/resume`, "POST", {})} data-watch-resume>继续</button>
                  ) : null}
                  {!isTerminal(w.state) && w.state !== "paused" && w.mode !== "external" ? (
                    <button type="button" className="watch-btn" disabled={readOnly || busy === `patrol:${w.id}`}
                      onClick={() => void run(`patrol:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/patrol`, "POST", {})} data-watch-patrol-now>立即巡检</button>
                  ) : null}
                  {!isTerminal(w.state) ? (
                    <button type="button" className="watch-btn quiet" disabled={readOnly} onClick={() => { setEditId(w.id); setEditTitle(w.title); setEditInstruction(w.instruction ?? ""); }} data-watch-edit>编辑</button>
                  ) : null}
                  {!isTerminal(w.state) ? (
                    <button type="button" className="watch-btn quiet" disabled={readOnly} onClick={() => { setFinishId(w.id); setFinishOutcome("done"); setFinishSummary(""); }} data-watch-finish>结束…</button>
                  ) : null}
                  <button type="button" className="watch-btn" onClick={() => void openDetail(w.id)} data-watch-detail>详情</button>
                  {!isTerminal(w.state) ? (
                    <button type="button" className="watch-btn danger" disabled={readOnly || busy === `stop:${w.id}`}
                      onClick={() => void run(`stop:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/stop`, "POST", {})} data-watch-stop>停止</button>
                  ) : null}
                </div>
              </div>
            )) : (
              <div className="watch-empty" data-watch-empty>
                <IconEye size={20} />
                <p>这个会话还没有关注事项。</p>
                <span>新建一个，或由本会话调用 hermes-studio watch create。</span>
              </div>
            )}
          </div>
          {detail ? (
            <div className="watch-detail" data-session-watch-detail={detail.id}>
              <div className="watch-detail-head">
                <div className="watch-detail-title">
                  <span className="watch-detail-eyebrow">详情</span>
                  <strong>{detail.title}</strong>
                  <span className="watch-tag mode">{detail.mode}</span>
                  <span className={`watch-tag state-${detail.state}`}>{detail.state}</span>
                </div>
                <button type="button" className="watch-btn" onClick={() => setDetail(null)}>收起</button>
              </div>
              <div className="watch-detail-meta">
                {detail.goal ? `目标：${detail.goal} · ` : ""}
                owner {detail.ownerSessionId ?? "无"} · phase {detail.state} · 下次 {when(detail.nextRunAt)} · 唤醒计数 {detail.wakeNoInteraction ?? 0}
                {detail.wakePolicy ? ` · 唤醒策略=${detail.wakePolicy.mode} · 冷却 ${Math.round(detail.wakePolicy.cooldownMs / 1000)}s · 合并 ${Math.round(detail.wakePolicy.mergeWindowMs / 1000)}s · 预算 ${detail.wakePolicy.maxPerHour}/时 ${detail.wakePolicy.maxPerDay}/日` : ""}
              </div>
              <ul className="watch-timeline" data-watch-runs>
                {(detail.runs ?? []).slice().reverse().slice(0, 30).map((r) => (
                  <li key={r.id} data-watch-run-kind={r.kind} data-watch-run-verdict={r.verdict ?? ""}>
                    <span className="watch-tag">{r.kind}</span>
                    {r.verdict ? <span className="watch-tag">{r.verdict}</span> : null}
                    <span className="watch-dim">{when(r.at)}</span>
                    {r.durationMs != null ? <span className="watch-dim">{r.durationMs}ms</span> : null}
                    <span className="watch-run-summary">{r.summary ?? r.decision ?? ""}</span>
                    {r.error ? <span className="watch-tag danger">{r.error}</span> : null}
                  </li>
                ))}
                {(detail.runs ?? []).length === 0 ? <li className="watch-dim">还没有巡检 / 唤醒记录。</li> : null}
              </ul>
              {(detail.wakeAttempts ?? []).length ? (
                <ul className="watch-timeline" data-watch-wake-attempts data-watch-wake-receipts>
                  {(detail.wakeAttempts ?? []).slice().reverse().slice(0, 10).map((a) => (
                    <li key={a.id}>
                      <span className={`watch-tag ${a.delivered ? "ok" : "danger"}`}>{a.delivered ? "已唤醒" : "唤醒失败"}</span>
                      <span className="watch-dim">{when(a.at)} · {a.channel} · {a.reason ?? ""}</span>
                      {a.error ? <span className="watch-tag danger">{a.error}</span> : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </>
  );

  return createPortal(panel, document.body);
}

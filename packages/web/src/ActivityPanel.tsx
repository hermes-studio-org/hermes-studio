// Activity panel (issue #157 full contract): global overview + sections + detail timeline + actions,
// observer looks / learned rules / feedback, and read-only role handling. The page renders state and
// sends intents; the server owns routing, outbox, quiet hours, and the single notification channel.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { ObserverStateView, ProactivitySettings, WatchView } from "../../shared/src/index.js";
import { cockpit } from "./state";
import { IconClose, IconRefresh } from "./Icons";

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

async function post(path: string, body: unknown, method: "POST" | "PATCH" | "PUT" = "POST"): Promise<string> {
  try {
    const res = await fetch(path, {
      method, credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const out = (await res.json().catch(() => ({}))) as { error?: string };
    return res.ok ? "" : (out.error ?? `HTTP ${res.status}`);
  } catch (e) {
    return String((e as Error)?.message ?? e);
  }
}

export function ActivityPanel({ onClose, focusSessionId }: { onClose: () => void; focusSessionId?: string | null }): JSX.Element {
  const snap = useSyncExternalStore(cockpit.subscribe, cockpit.getSnapshot);
  const readOnly = Boolean(snap.authInfo?.readOnly);
  const watches = snap.watches;
  const reminders = snap.reminders;
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [proactivity, setProactivity] = useState<ProactivitySettings | null>(null);
  const [observer, setObserver] = useState<ObserverStateView | null>(null);
  const [reminderText, setReminderText] = useState("");
  const [reminderAt, setReminderAt] = useState("");
  const [detail, setDetail] = useState<WatchView | null>(null);
  const [ruleDraft, setRuleDraft] = useState<Record<string, string>>({});
  const [ruleTest, setRuleTest] = useState("");
  const [ruleMatches, setRuleMatches] = useState<Array<{ watchId: string; kind: string; summary: string; at: number }> | null>(null);

  const loadMeta = useCallback(async (): Promise<void> => {
    try {
      const [sres, ores] = await Promise.all([
        fetch("/api/settings", { credentials: "same-origin" }),
        fetch("/api/observer-state", { credentials: "same-origin" }),
      ]);
      if (sres.ok) {
        const body = (await sres.json()) as { proactivity?: ProactivitySettings };
        if (body.proactivity) setProactivity(body.proactivity);
      }
      if (ores.ok) setObserver((await ores.json()) as ObserverStateView);
    } catch { /* panel still works without meta */ }
  }, []);
  useEffect(() => { void loadMeta(); }, [loadMeta]);

  const act = async (key: string, path: string, body: unknown, method: "POST" | "PATCH" | "PUT" = "POST"): Promise<void> => {
    if (readOnly) return;
    setBusy(key);
    setErr("");
    const e = await post(path, body, method);
    if (e) setErr(e);
    setBusy("");
    if (!e) void loadMeta();
  };

  const openDetail = async (id: string): Promise<void> => {
    try {
      const res = await fetch(`/api/watches/${encodeURIComponent(id)}`, { credentials: "same-origin" });
      if (res.ok) setDetail((await res.json()) as WatchView);
    } catch { /* ignore */ }
  };

  const refresh = (): void => {
    void loadMeta();
    void cockpit.refreshWatches();
    if (detail) void openDetail(detail.id);
  };

  const toggleProactivity = (): void => {
    if (!proactivity || readOnly) return;
    const next = { ...proactivity, enabled: !proactivity.enabled, level: proactivity.enabled ? "off" as const : "default" as const };
    setProactivity(next);
    void act("proactivity", "/api/settings", { proactivity: next }, "PUT");
  };

  const isTerminal = (s: string): boolean => s === "done" || s === "closed_no_change" || s === "failed" || s === "stopped";
  const needs = watches.filter((w) => !isTerminal(w.state) && w.attentions.length > 0);
  const stale = watches.filter((w) => w.state === "stale");
  const active = watches.filter((w) => w.state === "active" || w.state === "stale");
  const paused = watches.filter((w) => w.state === "paused" || w.state === "waiting");
  const recent = watches.filter((w) => isTerminal(w.state));
  const runtime = snap.runtime;
  const pendingReminders = reminders.filter((r) => r.deliveredAt == null);

  const addReminder = async (): Promise<void> => {
    if (readOnly) return;
    const text = reminderText.trim();
    if (!text) return;
    const body: Record<string, unknown> = { text };
    if (reminderAt) {
      const t = Date.parse(reminderAt);
      if (Number.isFinite(t)) body.deliverAt = t;
    }
    const e = await post("/api/reminders", body);
    if (e) setErr(e);
    else { setReminderText(""); setReminderAt(""); void loadMeta(); }
  };

  const feedback = async (w: WatchView, value: "useful" | "not_useful" | "dismiss"): Promise<void> => {
    await act(`fb:${w.id}:${value}`, "/api/watch-feedback", { watchId: w.id, value }, "POST");
  };

  const row = (w: WatchView): JSX.Element => (
    <div key={w.id} className="act-row" data-act-watch={w.id} data-act-state={w.state} data-act-phase={w.state}>
      <div className="act-row-main">
        <div className="act-title">
          <span className={`act-dot ${w.state}`} aria-hidden />
          {w.title}
          {w.level ? <span className="act-tag" title="此 watch 单独覆盖的档位">{w.level}</span> : null}
          {w.mode && w.mode !== "external" ? <span className="act-tag" data-act-mode={w.mode}>{w.mode}</span> : null}
          {w.runtimeNote ? <span className="act-tag danger" data-act-runtime-note>{w.runtimeNote}</span> : null}
          {w.sensorBound ? <span className="act-tag" title="确定性 Sensor 已绑定到目标会话">Sensor</span> : null}
          {w.chatDigest ? <span className="act-tag" title="进度摘要会折进聊天（服务端 note，不进模型回合）">进度摘要</span> : null}
          {w.snoozeUntil && w.snoozeUntil > Date.now() ? <span className="act-tag" title={`暂停到 ${when(w.snoozeUntil)}`}>已暂停</span> : null}
        </div>
        <div className="act-meta">
          {(w.state === "active" || w.state === "stale" ? (w.progress || w.summary) : (w.summary || w.progress)) || "（还没有进度）"}
        </div>
        <div className="act-meta act-dim">
          {w.ownerSessionId ? `会话 ${w.ownerSessionId.slice(0, 8)}` : "无归属会话"}
          {` · 更新 ${ago(w.updatedAt)}`}
          {w.lastEventAt ? ` · 最后事件 ${ago(w.lastEventAt)}` : ""}
          {w.lastTickAt ? ` · 心跳 ${ago(w.lastTickAt)}` : ""}
          {w.lastLookAt ? ` · 上次巡检 ${ago(w.lastLookAt)}` : ""}
          {w.mode === "scheduled"
            ? (w.nextRunAt ? <span data-act-next-run={w.nextRunAt} data-act-next-kind="wake"> · 下次唤醒 {when(w.nextRunAt)}</span> : null)
            : (w.patrol?.enabled && w.nextRunAt ? <span data-act-next-run={w.nextRunAt} data-act-next-kind="patrol"> · 下次巡检 {when(w.nextRunAt)}</span> : null)}
          {w.nextRunAt == null ? "" : null}
          {w.wakePolicy ? <span data-act-wake-policy={w.wakePolicy.mode}> · 唤醒={w.wakePolicy.mode} · 预算 {w.wakePolicy.maxPerHour}/时 {w.wakePolicy.maxPerDay}/日</span> : null}
          {` · r${w.revision}`}
        </div>
        {w.targets.length ? (
          <ul className="act-targets">
            {w.targets.map((t) => (
              <li key={t.id}>
                <span className="act-target-id">{t.label || t.id}</span>
                {t.state ? <span className="act-tag">{t.state}</span> : null}
                {t.summary ? <span className="act-dim"> {t.summary}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div className="act-acts">
        <button type="button" className="act-btn" onClick={() => void openDetail(w.id)} data-act-detail={w.id}>详情</button>
        {w.ownerSessionId ? (
          <button type="button" className="act-btn" onClick={() => { cockpit.setActive(w.ownerSessionId!); onClose(); }} data-act-open-session>打开会话</button>
        ) : null}
        <button
          type="button" className="act-btn" disabled={readOnly || busy === `digest:${w.id}`}
          title="每窗进度摘要：开=折进聊天的服务端 note；关=只进 Activity 面板"
          onClick={() => void act(`digest:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}`, { chatDigest: !w.chatDigest }, "PATCH")}
        >{w.chatDigest ? "关进度摘要" : "开进度摘要"}</button>
        {w.state === "active" || w.state === "stale" ? (
          <>
            <button
              type="button" className="act-btn" disabled={readOnly || busy === `patrol:${w.id}`}
              title="立即让只读观察者巡检一次"
              onClick={() => void act(`patrol:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/patrol`, {})}
              data-act-patrol-now
            >立即巡检</button>
            <button
              type="button" className="act-btn" disabled={readOnly || busy === `pause:${w.id}`}
              onClick={() => void act(`pause:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/pause`, {})}
              data-act-pause
            >暂停</button>
            <button
              type="button" className="act-btn" disabled={readOnly || busy === `snooze:${w.id}`}
              onClick={() => void act(`snooze:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/snooze`, { minutes: 60 })}
            >暂停 1h</button>
            <button
              type="button" className="act-btn danger" disabled={readOnly || busy === `stop:${w.id}`}
              onClick={() => void act(`stop:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/stop`, {})}
            >停止</button>
          </>
        ) : null}
        {w.state === "paused" || w.state === "waiting" ? (
          <button
            type="button" className="act-btn" disabled={readOnly || busy === `resume:${w.id}`}
            onClick={() => void act(`resume:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/resume`, {})}
            data-act-resume
          >继续</button>
        ) : null}
        {!isTerminal(w.state) && w.ownerSessionId ? (
          <button
            type="button" className="act-btn" disabled={readOnly || busy === `wake:${w.id}`}
            title="立即让 owner 会话处理这个关注（忙碌时会排队，不打断）"
            onClick={() => void act(`wake:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/wake-now`, {})}
            data-act-wake-now
          >唤醒会话</button>
        ) : null}
      </div>
    </div>
  );

  return (
    <section className="activity-panel" data-activity-panel aria-label="Activity">
      <header className="cron-head">
        <strong>Activity</strong>
        <span className="cron-sub">
          {active.length} 个进行中 · {stale.length} 个失联 · {needs.reduce((n, w) => n + w.attentions.length, 0)} 条待处理
          {readOnly ? " · 只读角色" : ""}
        </span>
        <span className="cron-spacer" />
        {proactivity ? (
          <button
            type="button"
            className={`act-toggle ${proactivity.enabled ? "on" : ""}`}
            data-act-proactivity
            aria-pressed={proactivity.enabled}
            disabled={readOnly || busy === "proactivity"}
            title={proactivity.enabled ? "暂停主动提示（watch 继续记状态，不推通知、不写 digest；显式 reminder 不受影响）" : "恢复主动提示"}
            onClick={toggleProactivity}
          >主动提示：{proactivity.enabled ? (proactivity.level ?? "default") : "off"}</button>
        ) : null}
        <button type="button" className="icon-btn" title="刷新" aria-label="刷新 Activity" onClick={refresh}>
          <IconRefresh size={14} />
        </button>
        <button type="button" className="icon-btn" title="关闭（Esc）" aria-label="关闭 Activity" onClick={onClose}>
          <IconClose size={15} />
        </button>
      </header>

      {snap.conn !== "online" ? (
        <p className="cron-error" role="status" data-act-stale-conn>
          WebSocket 连接断开，显示的是上次快照；正在每 10 秒轮询补进度（游标 r{snap.watchesCursor}）。
        </p>
      ) : null}
      {err ? <p className="cron-error" role="alert">{err}</p> : null}
      {runtime && (!runtime.enabled || !runtime.observerAvailable) ? (
        <p className="set-hint" data-act-runtime-status={runtime.enabled ? "degraded" : "unavailable"}>
          {!runtime.enabled
            ? "Watch Runtime 不可用：主动关注/巡检/唤醒已停用，只保留旧事件账本。"
            : "LLM 巡检暂时不可用：确定性 Sensor 继续工作，巡检会标记降级（不会假装有进展）。"}
        </p>
      ) : null}

      <div className="cron-body act-body">
        <section className="act-block" data-act-overview>
          <div className="act-overview">
            <div className="act-stat" data-act-stat="attention"><strong>{needs.reduce((n, w) => n + w.attentions.length, 0)}</strong><span>需要处理</span></div>
            <div className="act-stat" data-act-stat="active"><strong>{active.length}</strong><span>进行中</span></div>
            <div className="act-stat" data-act-stat="stale"><strong>{stale.length}</strong><span>失联</span></div>
            <div className="act-stat" data-act-stat="done"><strong>{recent.length}</strong><span>最近结束</span></div>
          </div>
        </section>
        {focusSessionId ? <p className="set-hint" data-act-focus-session>当前会话：{focusSessionId.slice(0, 8)}</p> : null}

        <section className="act-block" data-act-needs>
          <h4>需要处理 <span className="cron-sub">· {needs.length}</span></h4>
          {needs.length ? needs.map((w) => (
            <div key={w.id} className="act-attn" data-act-attention={w.id}>
              <div className="act-attn-head">
                <strong>{w.title}</strong>
                <span className="act-dim">{w.ownerSessionId ? `会话 ${w.ownerSessionId.slice(0, 8)}` : "无归属会话"}</span>
                {w.ownerSessionId ? (
                  <button type="button" className="act-btn" onClick={() => { cockpit.setActive(w.ownerSessionId!); onClose(); }} data-act-attn-open>回到会话</button>
                ) : null}
              </div>
              <ul className="act-attn-list">
                {w.attentions.map((a) => (
                  <li key={a.fingerprint} data-act-fingerprint={a.fingerprint}>
                    <span className="act-attn-text">{a.summary}</span>
                    {a.urgency === "later" ? <span className="act-tag">稍后</span> : null}
                    {a.escalatedAt ? <span className="act-tag" title="已升级一次">已升级</span> : null}
                    <span className="act-dim"> · {ago(a.since)}</span>
                    <button
                      type="button" className="act-btn"
                      disabled={readOnly || busy === `ack:${w.id}:${a.fingerprint}`}
                      onClick={() => void act(`ack:${w.id}:${a.fingerprint}`, `/api/watches/${encodeURIComponent(w.id)}/ack`, { fingerprint: a.fingerprint })}
                    >知道了（停止升级）</button>
                    <button
                      type="button" className="act-btn"
                      disabled={readOnly || busy === `resolve:${w.id}:${a.fingerprint}`}
                      onClick={() => void act(`resolve:${w.id}:${a.fingerprint}`, `/api/watches/${encodeURIComponent(w.id)}/resolve`, { fingerprint: a.fingerprint })}
                    >已解决</button>
                    <button type="button" className="act-btn" disabled={readOnly} onClick={() => void feedback(w, "useful")} data-act-fb="useful">有用</button>
                    <button type="button" className="act-btn" disabled={readOnly} onClick={() => void feedback(w, "not_useful")} data-act-fb="not_useful">不需要</button>
                    <button type="button" className="act-btn" disabled={readOnly} onClick={() => void feedback(w, "dismiss")} data-act-fb="dismiss">忽略</button>
                  </li>
                ))}
              </ul>
            </div>
          )) : <p className="cron-empty">没有待处理事项。</p>}
        </section>

        <section className="act-block" data-act-stale>
          <h4>失联 watcher <span className="cron-sub">· {stale.length}</span></h4>
          {stale.length ? stale.map(row) : <p className="cron-empty">没有失联的监督对象。</p>}
        </section>

        <section className="act-block" data-act-active>
          <h4>进行中 <span className="cron-sub">· {active.length}</span></h4>
          {active.length ? active.map(row) : <p className="cron-empty">没有正在监督的对象。</p>}
        </section>

        <section className="act-block" data-act-paused>
          <h4>暂停 / 等待依赖 <span className="cron-sub">· {paused.length}</span></h4>
          {paused.length ? paused.map(row) : <p className="cron-empty">没有暂停或等待依赖的关注。</p>}
        </section>

        {detail ? (
          <section className="act-block act-detail" data-act-detail-drawer data-act-detail-id={detail.id}>
            <h4>详情 · {detail.title} <span className="cron-sub">· r{detail.revision}</span>
              <button type="button" className="act-btn" onClick={() => setDetail(null)}>收起</button></h4>
            {detail.result ? (
              <p className="act-result" data-act-result>
                结果（{detail.result.final ? "final" : "progress"}{detail.result.quiet ? " · quiet" : ""}）：{detail.result.body}
              </p>
            ) : null}
            <p className="act-meta" data-act-detail-meta>归属会话：{detail.ownerSessionId ?? "无"} · 最近心跳：{when(detail.lastTickAt)} · 模式：{detail.mode ?? "external"} · phase：{detail.state} · 下次：{when(detail.nextRunAt)} · 巡检次数：{detail.patrolChecks ?? 0}{detail.wakePolicy ? ` · 唤醒策略=${detail.wakePolicy.mode} · 冷却 ${Math.round(detail.wakePolicy.cooldownMs / 1000)}s · 合并 ${Math.round(detail.wakePolicy.mergeWindowMs / 1000)}s · 预算 ${detail.wakePolicy.maxPerHour}/时 ${detail.wakePolicy.maxPerDay}/日` : ""} · 门限：escalate {detail.escalateAfterMs ?? "默认"}/stale {detail.staleAfterMs ?? "默认"}</p>
            {(detail.runs ?? []).length ? (
              <ul className="act-timeline" data-act-runs>
                {(detail.runs ?? []).slice().reverse().slice(0, 30).map((r) => (
                  <li key={r.id} data-act-run-kind={r.kind}>
                    <span className="act-tag">{r.kind}</span>
                    {r.verdict ? <span className="act-tag">{r.verdict}</span> : null}
                    <span className="act-dim"> {when(r.at)}{r.durationMs != null ? ` · ${r.durationMs}ms` : ""}</span>
                    <span> {r.summary ?? r.decision ?? ""}</span>
                    {r.error ? <span className="act-tag danger">{r.error}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {(detail.wakeAttempts ?? []).length ? (
              <p className="act-meta" data-act-wake-attempts data-act-wake-receipts>唤醒回执：{(detail.wakeAttempts ?? []).slice(-5).map((a) => `${when(a.at)} ${a.channel} ${a.delivered ? "已送达" : "失败"}${a.error ? `(${a.error})` : ""}`).join("；")}</p>
            ) : null}
            <ul className="act-timeline">
              {(detail.events ?? []).slice().reverse().map((e) => (
                <li key={e.id} data-act-event-kind={e.kind}>
                  <span className="act-tag">{e.kind}</span>
                  <span className="act-dim"> {when(e.at)}</span>
                  {e.quiet ? <span className="act-tag">quiet</span> : null}
                  <span> {e.summary ?? ""}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section className="act-block" data-act-reminders>
          <h4>提醒 <span className="cron-sub">· {pendingReminders.length} 条未送达</span></h4>
          <div className="act-reminder-add">
            <input
              className="act-input" placeholder="显式提醒（不受 watch 开关/静默时段吞掉）"
              value={reminderText} onChange={(e) => setReminderText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void addReminder(); }}
              data-act-reminder-input disabled={readOnly}
            />
            <input
              className="act-input act-input-time" type="datetime-local"
              value={reminderAt} onChange={(e) => setReminderAt(e.target.value)}
              title="留空 = 立即提醒；静默时段内会推到窗口结束补一次"
              aria-label="提醒时间（可留空）" disabled={readOnly}
            />
            <button type="button" className="act-btn" disabled={readOnly || !reminderText.trim()} onClick={() => void addReminder()} data-act-reminder-add>添加</button>
          </div>
          {pendingReminders.length ? (
            <ul className="act-reminder-list">
              {pendingReminders.map((r) => (
                <li key={r.id} data-act-reminder={r.id}>
                  <span>{r.text}</span>
                  <span className="act-dim"> · {when(r.deliverAt)}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="act-block" data-act-observer>
          <h4>观察员与规则 <span className="cron-sub">· {observer?.looks?.length ?? 0} 次观察</span></h4>
          {observer ? (
            <>
              <div className="act-observer-head">
                <span className={`act-tag ${observer.paused ? "danger" : ""}`} data-act-observer-state={observer.paused ? "paused" : "active"}>
                  {observer.paused ? `已自动暂停：${observer.pausedReason ?? ""}` : "运行中"}
                </span>
                <span className="act-dim"> · 无互动计数 {observer.raisedWithoutInteraction} / 3 · 预算 {observer.budget.perHour}/h · {observer.budget.perDay}/d</span>
                {observer.paused ? (
                  <button type="button" className="act-btn" disabled={readOnly} onClick={() => void act("observer-resume", "/api/observer", { resume: true }, "POST")} data-act-observer-resume>一键恢复</button>
                ) : null}
              </div>
              {observer.heldBack.length ? <p className="act-meta" data-act-held-back>被压住（held back）：{observer.heldBack.slice(0, 3).join("；")}</p> : null}
              <ul className="act-looks" data-act-looks>
                {observer.looks.slice(0, 5).map((l) => (
                  <li key={l.id} data-act-look={l.verdict}>
                    <span className="act-tag">{l.verdict}</span>
                    <span className="act-dim"> {when(l.at)} · {l.durationMs ?? 0}ms · {l.budgetUsed ?? 0} 步</span>
                    {l.error ? <span className="act-tag danger">observer_error</span> : null}
                    <span> {l.summary}</span>
                    {l.heldBack ? <span className="act-dim"> · 压住：{l.heldBack}</span> : null}
                  </li>
                ))}
              </ul>
              <h4>学到的规则 <span className="cron-sub">· {observer.learned.length}</span></h4>
              <ul className="act-rules" data-act-rules>
                {observer.learned.map((r) => (
                  <li key={r.id} data-act-rule={r.id}>
                    <input
                      className="act-input" defaultValue={r.text}
                      onChange={(e) => setRuleDraft({ ...ruleDraft, [r.id]: e.target.value })}
                      disabled={readOnly}
                    />
                    <label className="act-check">
                      <input type="checkbox" checked={r.enabled} disabled={readOnly}
                        onChange={(e) => void act(`rule:${r.id}`, `/api/rules/${encodeURIComponent(r.id)}`, { enabled: e.target.checked }, "PATCH")} />
                      启用
                    </label>
                    <button type="button" className="act-btn" disabled={readOnly || ruleDraft[r.id] === undefined}
                      onClick={() => void act(`rule:${r.id}`, `/api/rules/${encodeURIComponent(r.id)}`, { text: ruleDraft[r.id] }, "PATCH")}
                    >保存</button>
                  </li>
                ))}
              </ul>
              <div className="act-reminder-add">
                <input className="act-input" placeholder="用一段规则文字试跑最近事件" value={ruleTest}
                  onChange={(e) => setRuleTest(e.target.value)} data-act-rule-test-input />
                <button type="button" className="act-btn" disabled={!ruleTest.trim()}
                  onClick={() => {
                    void fetch("/api/rules/test", {
                      method: "POST", credentials: "same-origin",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({ text: ruleTest }),
                    }).then(async (r) => {
                      if (!r.ok) return null;
                      const body = (await r.json()) as { matches?: Array<{ watchId: string; kind: string; summary: string; at: number }> };
                      return body.matches ?? [];
                    }).then((m) => { if (m) setRuleMatches(m); }).catch(() => undefined);
                  }} data-act-rule-test>试跑</button>
              </div>
              {ruleMatches ? (
                <ul className="act-looks" data-act-rule-test-result>
                  {ruleMatches.length ? ruleMatches.slice(0, 5).map((m, i) => (
                    <li key={i}><span className="act-tag">{m.kind}</span><span className="act-dim"> {when(m.at)}</span><span> {m.summary}</span></li>
                  )) : <li className="cron-empty">最近事件里没有命中。</li>}
                </ul>
              ) : null}
            </>
          ) : <p className="cron-empty">观察员状态读取中…</p>}
        </section>

        <section className="act-block" data-act-recent>
          <h4>最近结束 <span className="cron-sub">· {recent.length}</span></h4>
          {recent.length ? recent.map(row) : <p className="cron-empty">还没有结束的监督。</p>}
        </section>
      </div>
    </section>
  );
}

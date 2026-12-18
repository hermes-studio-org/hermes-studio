// Activity panel (issue #157): a READ-ONLY view of the watch/attention/reminder state, plus the
// operator actions that steer it (resolve / snooze / stop / chatDigest / global pause). No agent is
// woken from here: the server owns routing, the page only renders state and sends intents.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { ProactivitySettings, WatchView } from "../../shared/src/index.js";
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

export function ActivityPanel({ onClose }: { onClose: () => void }): JSX.Element {
  const snap = useSyncExternalStore(cockpit.subscribe, cockpit.getSnapshot);
  const watches = snap.watches;
  const reminders = snap.reminders;
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [proactivity, setProactivity] = useState<ProactivitySettings | null>(null);
  const [reminderText, setReminderText] = useState("");
  const [reminderAt, setReminderAt] = useState("");

  const loadSettings = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch("/api/settings", { credentials: "same-origin" });
      if (!res.ok) return;
      const body = (await res.json()) as { proactivity?: ProactivitySettings };
      if (body.proactivity) setProactivity(body.proactivity);
    } catch { /* panel still works without the switch */ }
  }, []);
  useEffect(() => { void loadSettings(); }, [loadSettings]);

  const act = async (key: string, path: string, body: unknown, method: "POST" | "PATCH" | "PUT" = "POST"): Promise<void> => {
    setBusy(key);
    setErr("");
    const e = await post(path, body, method);
    if (e) setErr(e);
    setBusy("");
  };

  const toggleProactivity = (): void => {
    if (!proactivity) return;
    const next = { ...proactivity, enabled: !proactivity.enabled };
    setProactivity(next);
    void act("proactivity", "/api/settings", { proactivity: next }, "PUT");
  };

  const refresh = (): void => {
    // The WS snapshot is the source of truth; this pulls the same REST snapshot and reloads the switch.
    void loadSettings();
    void cockpit.refreshWatches();
  };

  const needs = watches.filter((w) => w.state === "active" && w.attentions.length > 0);
  const active = watches.filter((w) => w.state === "active");
  const recent = watches.filter((w) => w.state !== "active");
  const pendingReminders = reminders.filter((r) => r.deliveredAt == null);

  const addReminder = async (): Promise<void> => {
    const text = reminderText.trim();
    if (!text) return;
    const body: Record<string, unknown> = { text };
    if (reminderAt) {
      const t = Date.parse(reminderAt);
      if (Number.isFinite(t)) body.deliverAt = t;
    }
    const e = await post("/api/reminders", body);
    if (e) setErr(e);
    else { setReminderText(""); setReminderAt(""); }
  };

  const row = (w: WatchView): JSX.Element => (
    <div key={w.id} className="act-row" data-act-watch={w.id} data-act-state={w.state}>
      <div className="act-row-main">
        <div className="act-title">
          <span className={`act-dot ${w.state}`} aria-hidden />
          {w.title}
          {w.chatDigest ? <span className="act-tag" title="进度摘要会折进聊天（服务端 note，不进模型回合）">进度摘要</span> : null}
          {w.snoozeUntil && w.snoozeUntil > Date.now() ? <span className="act-tag" title={`暂停到 ${when(w.snoozeUntil)}`}>已暂停</span> : null}
        </div>
        <div className="act-meta">
          {(w.state === "active" ? (w.progress || w.summary) : (w.summary || w.progress)) || "（还没有进度）"}
        </div>
        <div className="act-meta act-dim">
          {w.ownerSessionId ? `会话 ${w.ownerSessionId.slice(0, 8)}` : "无归属会话"}
          {` · 更新 ${ago(w.updatedAt)}`}
          {w.lastEventAt ? ` · 最后事件 ${ago(w.lastEventAt)}` : ""}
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
        {w.ownerSessionId ? (
          <button type="button" className="act-btn" onClick={() => { cockpit.setActive(w.ownerSessionId!); onClose(); }}>打开会话</button>
        ) : null}
        <button
          type="button" className="act-btn" disabled={busy === `digest:${w.id}`}
          title="每窗进度摘要：开=折进聊天的服务端 note；关=只进 Activity 面板"
          onClick={() => void act(`digest:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}`, { chatDigest: !w.chatDigest }, "PATCH")}
        >{w.chatDigest ? "关进度摘要" : "开进度摘要"}</button>
        {w.state === "active" ? (
          <>
            <button
              type="button" className="act-btn" disabled={busy === `snooze:${w.id}`}
              onClick={() => void act(`snooze:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/snooze`, { minutes: 60 })}
            >暂停 1h</button>
            <button
              type="button" className="act-btn danger" disabled={busy === `stop:${w.id}`}
              onClick={() => void act(`stop:${w.id}`, `/api/watches/${encodeURIComponent(w.id)}/stop`, {})}
            >停止</button>
          </>
        ) : null}
      </div>
    </div>
  );

  return (
    <section className="activity-panel" data-activity-panel aria-label="Activity">
      <header className="cron-head">
        <strong>Activity</strong>
        <span className="cron-sub">
          {active.length} 个进行中 · {needs.reduce((n, w) => n + w.attentions.length, 0)} 条待处理
        </span>
        <span className="cron-spacer" />
        {proactivity ? (
          <button
            type="button"
            className={`act-toggle ${proactivity.enabled ? "on" : ""}`}
            data-act-proactivity
            aria-pressed={proactivity.enabled}
            title={proactivity.enabled
              ? "全局主动提示开着：点一下暂停（watch 继续记状态，不推通知、不写 digest；显式 reminder 不受影响）"
              : "全局主动提示暂停中：点一下恢复"}
            disabled={busy === "proactivity"}
            onClick={toggleProactivity}
          >主动提示：{proactivity.enabled ? "开" : "关"}</button>
        ) : null}
        <button type="button" className="icon-btn" title="刷新" aria-label="刷新 Activity" onClick={refresh}>
          <IconRefresh size={14} />
        </button>
        <button type="button" className="icon-btn" title="关闭（Esc）" aria-label="关闭 Activity" onClick={onClose}>
          <IconClose size={15} />
        </button>
      </header>

      {err ? <p className="cron-error" role="alert">{err}</p> : null}

      <div className="cron-body act-body">
        <section className="act-block" data-act-needs>
          <h4>需要处理 <span className="cron-sub">· {needs.length}</span></h4>
          {needs.length ? needs.map((w) => (
            <div key={w.id} className="act-attn" data-act-attention={w.id}>
              <div className="act-attn-head">
                <strong>{w.title}</strong>
                <span className="act-dim">{w.ownerSessionId ? `会话 ${w.ownerSessionId.slice(0, 8)}` : "无归属会话"}</span>
              </div>
              <ul className="act-attn-list">
                {w.attentions.map((a) => (
                  <li key={a.fingerprint} data-act-fingerprint={a.fingerprint}>
                    <span className="act-attn-text">{a.summary}</span>
                    <span className="act-dim"> · {ago(a.since)}</span>
                    <button
                      type="button" className="act-btn"
                      disabled={busy === `resolve:${w.id}:${a.fingerprint}`}
                      onClick={() => void act(`resolve:${w.id}:${a.fingerprint}`, `/api/watches/${encodeURIComponent(w.id)}/resolve`, { fingerprint: a.fingerprint })}
                    >知道了</button>
                  </li>
                ))}
              </ul>
            </div>
          )) : <p className="cron-empty">没有待处理事项。</p>}
        </section>

        <section className="act-block" data-act-active>
          <h4>进行中 <span className="cron-sub">· {active.length}</span></h4>
          {active.length ? active.map(row) : <p className="cron-empty">没有正在监督的对象。</p>}
        </section>

        <section className="act-block" data-act-reminders>
          <h4>提醒 <span className="cron-sub">· {pendingReminders.length} 条未送达</span></h4>
          <div className="act-reminder-add">
            <input
              className="act-input" placeholder="显式提醒（不受 watch 开关/静默时段吞掉）"
              value={reminderText} onChange={(e) => setReminderText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void addReminder(); }}
              data-act-reminder-input
            />
            <input
              className="act-input act-input-time" type="datetime-local"
              value={reminderAt} onChange={(e) => setReminderAt(e.target.value)}
              title="留空 = 立即提醒；静默时段内会推到窗口结束补一次"
              aria-label="提醒时间（可留空）"
            />
            <button type="button" className="act-btn" disabled={!reminderText.trim()} onClick={() => void addReminder()} data-act-reminder-add>添加</button>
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

        <section className="act-block" data-act-recent>
          <h4>最近结束 <span className="cron-sub">· {recent.length}</span></h4>
          {recent.length ? recent.map(row) : <p className="cron-empty">还没有结束的监督。</p>}
        </section>
      </div>
    </section>
  );
}

// Proactivity settings card (issue #157): ONE global switch + quiet-hours window. Per-watch
// `chatDigest` lives on the watch row in Activity; there is no 4-level matrix.
import { useCallback, useEffect, useState } from "react";
import type { ProactivitySettings } from "../../shared/src/index.js";

export function ProactivitySettingsCard(): JSX.Element {
  const [value, setValue] = useState<ProactivitySettings | null>(null);
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch("/api/settings", { credentials: "same-origin" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { proactivity?: ProactivitySettings };
      if (body.proactivity) setValue(body.proactivity);
    } catch (e) {
      setErr(`读不到主动提示设置：${String((e as Error)?.message ?? e)}`);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const save = async (next: ProactivitySettings): Promise<void> => {
    setValue(next);
    setNote("");
    setErr("");
    try {
      const res = await fetch("/api/settings", {
        method: "PUT", credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proactivity: next }),
      });
      const out = (await res.json().catch(() => ({}))) as { error?: string; proactivity?: ProactivitySettings };
      if (!res.ok) throw new Error(out.error ?? `HTTP ${res.status}`);
      if (out.proactivity) setValue(out.proactivity);
      setNote("已保存");
    } catch (e) {
      setErr(`保存失败：${String((e as Error)?.message ?? e)}`);
    }
  };

  if (!value) {
    return (
      <section className="set-card" id="set-proactivity" data-setgroup="notify" data-proactivity-card>
        <h3>主动提示（Activity）</h3>
        {err ? <p className="set-hint">{err}</p> : <p className="set-hint">读取中…</p>}
      </section>
    );
  }

  return (
    <section className="set-card" id="set-proactivity" data-setgroup="notify" data-proactivity-card>
      <h3>主动提示（Activity）</h3>
      <p className="set-hint">
        watch 只收事件（由 cron / watcher 脚本推送），驾驶舱不自建调度器。全局开关关掉时 watch
        仍记录状态并出现在 Activity 面板，但不推通知、不写进度摘要；显式提醒永远不受开关或静默时段吞掉。
      </p>
      <div className="set-row">
        <label>主动提示档位</label>
        <select
          className="settings-input"
          value={value.level ?? (value.enabled ? "default" : "off")}
          data-proactivity-level
          onChange={(e) => {
            const level = e.target.value as ProactivitySettings["level"];
            void save({ ...value, level, enabled: level !== "off" });
          }}
        >
          <option value="off">off — 只记录状态与配置，不推通知、不写摘要（显式提醒仍送达）</option>
          <option value="low">low — 只在需要处理 / 结束时触达</option>
          <option value="default">default — attention + 进度摘要（每 watch chatDigest 决定）</option>
          <option value="high">high — 每个窗口都有摘要（含心跳）</option>
        </select>
      </div>
      <div className="set-row">
        <label>静默时段</label>
        <div className="set-pair">
          <label className="set-check">
            <input
              type="checkbox" checked={value.quietHours.enabled}
              onChange={(e) => void save({ ...value, quietHours: { ...value.quietHours, enabled: e.target.checked } })}
              data-proactivity-quiet
            />
            启用
          </label>
          <input
            className="settings-input" type="time" value={value.quietHours.start}
            disabled={!value.quietHours.enabled}
            onChange={(e) => void save({ ...value, quietHours: { ...value.quietHours, start: e.target.value } })}
            aria-label="静默开始"
          />
          <span className="set-hint">→</span>
          <input
            className="settings-input" type="time" value={value.quietHours.end}
            disabled={!value.quietHours.enabled}
            onChange={(e) => void save({ ...value, quietHours: { ...value.quietHours, end: e.target.value } })}
            aria-label="静默结束"
          />
        </div>
      </div>
      <p className="set-hint">
        静默时段里：attention / 进度摘要 / 显式提醒都排队到窗口结束补投一次；会话忙或正在看时只入面板与队列，不打断当前回合。每个 watch 还可单独覆盖档位。
      </p>
      {note ? <p className="set-hint" data-proactivity-note>{note}</p> : null}
      {err ? <p className="set-hint" role="alert">{err}</p> : null}
    </section>
  );
}

import { useState } from "react";
import type { PersistentReasoningMeta, ReasoningMeta } from "../../shared/src/index";
import { cockpit } from "./state";

const SOURCE_LABEL: Record<string, string> = {
  session: "仅本次会话",
  "model-default": "模型默认（已保存）",
  override: "profile 模型覆盖",
  profile: "profile 默认",
  unset: "profile 未设",
  unresolved: "无法确认（未套用默认）",
};

const PERSISTENT_LABEL: Record<string, string> = {
  running: "运行中",
  active: "已启用",
  stopped: "已停（可恢复）",
  fallback: "不可用，已回退为普通档位",
  idle: "可用，未启用",
  unavailable: "不可用",
};

function minutes(seconds: number | null | undefined): string | null {
  if (typeof seconds !== "number" || seconds <= 0) return null;
  const m = Math.round(seconds / 60);
  return `${m} 分钟`;
}

/** Source/default and Persistent status under the reasoning picker (issue #190). */
export function ReasoningControls(props: {
  meta: ReasoningMeta | null;
  value: string | null | undefined;
  backend?: string | null;
  testId?: string;
  onInherit?: () => void;
  onStop?: () => void;
  onResume?: () => void;
  onSaved?: (effort: string) => void;
  onCleared?: () => void;
}) {
  const { meta, value, backend, testId = "reasoning" } = props;
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  if (!meta) return null;
  const source = meta.unresolved ? "unresolved" : (meta.source || meta.inheritedSource || "unset");
  const inherited = meta.inherited || "";
  const effective = meta.effective || "";
  const persistent: PersistentReasoningMeta | undefined = meta.persistent;
  const chosen = String(value || "").trim().toLowerCase();
  const saveValue = chosen && chosen !== "default" ? chosen : "";
  const canSave = Boolean(saveValue && meta.model && meta.provider && !meta.unresolved
    && !(saveValue === "persistent" && persistent && persistent.eligible === false));
  const canClear = meta.inheritedSource === "model-default" || (meta.sessionOverride != null && meta.inheritedSource === "model-default");
  const hasOverride = meta.source === "session" || Boolean(meta.sessionOverride);
  const showPersistent = Boolean(persistent && (persistent.eligible || persistent.selected || persistent.active || persistent.fallback));
  const budget = minutes(persistent?.budgetSeconds);
  const act = async (fn: () => Promise<unknown>, okText: string) => {
    if (busy) return;
    setBusy(true);
    setNote("");
    try {
      await fn();
      setNote(okText);
    } catch (e) {
      setNote(`失败：${(e as Error).message || String(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="reasoning-meta" data-testid={`${testId}-panel`}>
      <div className="reasoning-meta-source" data-testid={`${testId}-source`}>
        <span>默认 {inherited || "未设"}{` · 来源：${SOURCE_LABEL[source] ?? source}`}</span>
        {effective && effective !== inherited && <span className="reasoning-meta-effective">{`（当前生效 ${effective}）`}</span>}
      </div>
      {persistent && showPersistent && (
        <div className="reasoning-meta-persistent" data-testid={`${testId}-persistent`}>
          <span data-testid={`${testId}-persistent-state`}>{`Persistent：${PERSISTENT_LABEL[persistent.state ?? ""] ?? persistent.state ?? "不可用"}`}</span>
          {persistent.eligible && (
            <span data-testid={`${testId}-persistent-budget`}>
              {budget ? `时间预算 ${budget}` : "时间预算不可用"}
            </span>
          )}
          {persistent.canStop && props.onStop && (
            <button type="button" data-testid={`${testId}-persistent-stop`} disabled={busy} onClick={props.onStop}>停止</button>
          )}
          {persistent.canResume && props.onResume && (
            <button type="button" data-testid={`${testId}-persistent-resume`} disabled={busy} onClick={props.onResume}>恢复</button>
          )}
        </div>
      )}
      <div className="reasoning-meta-actions">
        {hasOverride && props.onInherit && (
          <button type="button" data-testid={`${testId}-inherit`} disabled={busy} onClick={props.onInherit}>恢复继承</button>
        )}
        <button
          type="button"
          data-testid={`${testId}-save-default`}
          disabled={busy || !canSave}
          title={!meta.provider || !meta.model ? "无法确认模型路由" : undefined}
          onClick={() => { void act(async () => {
            await cockpit.saveReasoningDefault({
              backend: backend ?? undefined, provider: meta.provider, model: meta.model,
              baseUrl: meta.baseUrl, apiMode: meta.apiMode, effort: saveValue,
            });
            props.onSaved?.(saveValue);
          }, "已保存为模型默认"); }}
        >设为模型默认</button>
        {canClear && (
          <button
            type="button"
            data-testid={`${testId}-clear-default`}
            disabled={busy}
            onClick={() => { void act(() => cockpit.clearReasoningDefault({
              backend: backend ?? undefined, provider: meta.provider, model: meta.model,
              baseUrl: meta.baseUrl, apiMode: meta.apiMode,
            }), "已清除模型默认"); props.onCleared?.(); }}
          >清除模型默认</button>
        )}
        {note && <span className="reasoning-meta-note" data-testid={`${testId}-note`}>{note}</span>}
      </div>
    </div>
  );
}

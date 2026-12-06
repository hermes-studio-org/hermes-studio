// Usage preview — a light popover on the composer's usage row (0.43.0 task A).
//
// Answers 「最近用了哪些 skill / 工具、各多少次」 — an aggregate preview, not another per-call
// transcript (that already exists in the chat). Three ranges (session / last turn / last day), then
// tap a row to switch to its detail INSIDE the same popover (no second layer, no 4th tab):
//  * skill  → session-scoped GET /api/sessions/:id/skill-content (SKILL.md in the session's own
//              backend home/profile) rendered with the app's Markdown.
//  * tool   → existing GET /api/tools/schema (fork-pushed inputSchema) + one real call's input/output
//             from the server-side aggregate, so nothing here says 「未上报」 as a placeholder.
//
// Counts come from the server (GET /api/sessions/:id/tool-usage), not the client's loaded v.msgs — a
// page reload or a second device must see the same numbers. The agent's tool inventory is capability
// metadata the fork pushes at attach; this component only reads it, never writes it.
import { useCallback, useEffect, useRef, useState } from "react";
import { Markdown } from "./Markdown";
import { useDismiss, usePopoverFit } from "./useDismiss";

type Range = "session" | "day" | "turn:1";
type UsageItem = {
  name: string;
  kind: "skill" | "tool";
  mcp: boolean;
  count: number;
  lastAt: number;
};

const RANGES: { value: Range; label: string }[] = [
  { value: "session", label: "本会话" },
  { value: "turn:1", label: "最近一轮" },
  { value: "day", label: "最近一天" },
];

function when(at: number): string {
  if (!at) return "";
  const d = Date.now() - at;
  if (d < 60_000) return "刚刚";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`;
  return `${Math.floor(d / 86_400_000)} 天前`;
}

/**
 * The panel lives in its OWN component so `usePopoverFit`'s mount-only layout effect sees the
 * `.tb-list` div on first mount. If the div were conditionally rendered inside the always-mounted
 * trigger component, that effect would run while the ref was still null and the popover would never
 * be positioned (measured 2026-12-06: it fell below the trigger and off the bottom of the viewport).
 */
function UsageToolsPopover({ sessionId, onClose }: { sessionId: string; onClose: () => void }): JSX.Element {
  const [range, setRange] = useState<Range>("session");
  const [items, setItems] = useState<UsageItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<UsageItem | null>(null);
  const [detail, setDetail] = useState("");
  const [schema, setSchema] = useState<Record<string, unknown> | null>(null);
  const [sample, setSample] = useState<Record<string, unknown> | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  // Request-generation guards (review m7): a slow response from an old range/row must not overwrite
  // the state of a newer click. Increment on every request; only the latest generation may commit.
  const loadGen = useRef(0);
  const detailGen = useRef(0);
  // Refit when the async body changes height (loading → list → detail round-trip), else the
  // mount-time fit leaves a stale top and pushes the panel off the viewport (measured 2026-12-06).
  // Detail loads asynchronously (schema + sample + skill body): refit every time the panel's
  // content height can change, or a short list that grew a long detail would hang off-screen.
  const fitRef = usePopoverFit<HTMLDivElement>([loading, selected, items.length, detailLoading, detail, schema, sample]);

  const load = useCallback(async () => {
    const gen = ++loadGen.current;
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/tool-usage?range=${encodeURIComponent(range)}`, { credentials: "same-origin" });
      const body = await res.json().catch(() => ({})) as { items?: UsageItem[]; error?: string };
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      if (gen !== loadGen.current) return; // a newer range request superseded this one
      setItems(body.items ?? []);
    } catch (e) {
      if (gen !== loadGen.current) return;
      setError((e as Error).message);
      setItems([]);
    } finally {
      if (gen === loadGen.current) setLoading(false);
    }
  }, [sessionId, range]);
  useEffect(() => { void load(); }, [load]);

  const openDetail = useCallback(async (item: UsageItem) => {
    const gen = ++detailGen.current;
    setSelected(item);
    setDetail("");
    setSchema(null);
    setSample(null);
    setDetailLoading(true);
    try {
      if (item.kind === "skill") {
        const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-content?name=${encodeURIComponent(item.name)}`, { credentials: "same-origin" });
        const body = await res.json().catch(() => ({})) as { content?: string; error?: string; message?: string };
        if (!res.ok) throw new Error(body.error ?? body.message ?? `HTTP ${res.status}`);
        if (gen !== detailGen.current) return;
        setDetail(body.content ?? "");
      } else {
        const res = await fetch(`/api/tools/schema?session=${encodeURIComponent(sessionId)}&name=${encodeURIComponent(item.name)}`, { credentials: "same-origin" });
        const body = await res.json().catch(() => ({})) as { schema?: Record<string, unknown>; sample?: Record<string, unknown>; error?: string };
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        if (gen !== detailGen.current) return;
        setSchema(body.schema ?? null);
        setSample(body.sample ?? null);
      }
    } catch (e) {
      if (gen !== detailGen.current) return;
      setDetail(`（读取失败：${(e as Error).message}）`);
    } finally {
      if (gen === detailGen.current) setDetailLoading(false);
    }
  }, [sessionId]);

  const skills = items.filter((i) => i.kind === "skill");
  const tools = items.filter((i) => i.kind === "tool");
  const renderRow = (item: UsageItem): JSX.Element => (
    <button
      key={`${item.kind}:${item.name}`}
      className={`tb-opt ${selected?.name === item.name && selected?.kind === item.kind ? "sel" : ""}`}
      onClick={() => void openDetail(item)}
      title={`${item.kind === "skill" ? "skill" : item.mcp ? "MCP 工具" : "工具"} · ${item.name} · ${item.count} 次`}
    >
      <span className="tb-opt-name">
        {item.kind === "skill" ? "◈ " : item.mcp ? "◇ " : "· "}{item.name}
      </span>
      <span className="tb-opt-hint">×{item.count}{item.lastAt ? ` · ${when(item.lastAt)}` : ""}</span>
    </button>
  );

  return (
    <div className="tb-list usage-tools" role="dialog" aria-label="工具与技能使用汇总" ref={fitRef}>
      {selected ? (
        <div className="usage-tools-detail">
          <div className="usage-tools-head">
            <button className="usage-tools-back" onClick={() => setSelected(null)}>‹ 返回</button>
            <span className="usage-tools-title">
              {selected.kind === "skill" ? "skill" : selected.mcp ? "MCP 工具" : "工具"} · {selected.name} · ×{selected.count}
            </span>
          </div>
          {detailLoading ? (
            <div className="tb-empty">读取中…</div>
          ) : selected.kind === "skill" ? (
            <div className="usage-tools-md"><Markdown text={detail || "（无 SKILL.md 正文）"} /></div>
          ) : (
            <div className="usage-tools-schema">
              <div className="usage-tools-sub">说明 / description</div>
              <div className="usage-tools-desc">{String(schema?.description ?? "（该 agent 未上报描述）")}</div>
              <div className="usage-tools-sub">入参 schema / inputSchema</div>
              <pre>{schema ? JSON.stringify(schema.inputSchema ?? schema.parameters ?? schema, null, 2) : "（该 agent 尚未上报工具清单；升级到支持 tool_inventory 的 Hermes 后可见）"}</pre>
              <div className="usage-tools-sub">一次真实调用的入参出参</div>
              <pre>{sample ? JSON.stringify({
                input: sample.rawInput ?? sample.input ?? null,
                output: sample.rawOutput ?? sample.detail ?? null,
                // Hermes ACP rows carry the call's text in `content` (an array of content blocks),
                // not an `input`/`detail` pair — show it too so the detail is never empty on real data.
                content: sample.content ?? null,
              }, null, 2) : "（本会话暂无该工具的调用记录）"}</pre>
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="usage-tools-head">
            <span className="usage-tools-title">工具 / 技能使用汇总</span>
            <button className="usage-tools-close" onClick={onClose} aria-label="关闭">×</button>
          </div>
          <div className="usage-tools-ranges">
            {RANGES.map((r) => (
              <button key={r.value} className={`usage-chip ${range === r.value ? "sel" : ""}`} onClick={() => { setRange(r.value); setSelected(null); }}>
                {r.label}
              </button>
            ))}
          </div>
          {loading ? <div className="tb-empty">读取中…</div> : error ? <div className="tb-empty">读取失败：{error}</div> : items.length === 0 ? (
            <div className="tb-empty">这个范围还没有工具 / 技能调用</div>
          ) : (
            <div className="tb-scroll">
              {skills.length > 0 ? <div className="usage-tools-group">技能 skill（仅统计显式 skill_view）</div> : null}
              {skills.map(renderRow)}
              {tools.length > 0 ? <div className="usage-tools-group">工具 tool / MCP</div> : null}
              {tools.map(renderRow)}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function UsageToolsPanel({ sessionId }: { sessionId: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useDismiss(open, [rootRef], () => setOpen(false));

  return (
    <div className="tb-wrap" ref={rootRef}>
      {/* The trigger is the wrapper's first child — usePopoverFit anchors the panel to it. */}
      <button
        className="usage-tools-trigger"
        onClick={() => setOpen((o) => !o)}
        title="最近用了哪些工具 / 技能，各多少次"
        aria-expanded={open}
      >
        <IconUsage size={12} /> 工具/技能
      </button>
      {open ? <UsageToolsPopover sessionId={sessionId} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

/** Small inline glyph for the usage-tools trigger — a stack of chips, distinct from the gauge. */
function IconUsage({ size = 12 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x="2" y="3" width="12" height="3" rx="1" />
      <rect x="2" y="7.5" width="8" height="3" rx="1" />
      <rect x="2" y="12" width="10" height="2" rx="1" />
    </svg>
  );
}

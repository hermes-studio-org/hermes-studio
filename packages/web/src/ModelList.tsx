// The model list — one implementation, both composers.
//
// The chat page always had the rich version: grouped by provider, a filter box once the agent
// advertises more than a dozen models, the current model's group first. The new-session dialog had
// a plain id list instead, and with an agent that knows 439 models that is not a list, it is a
// wall — measured 2026-10-15: 439 flat rows, no filter, no grouping, the current model on row 245
// and therefore invisible. That is the whole of the operator's "显示不清楚是什么模型". So both call
// sites render this, and it carries the fit logic that keeps the box on screen where the dialog
// sits near the top of the window (usePopoverFit, which also brings the current row into view).
//
// Two layout details worth keeping: the filter box is pinned above the scroll area rather than
// scrolling away with 439 rows (AionUi's model list does the same), and group headings stay
// visible while their body scrolls, so the reader always knows which provider they are in.
import { useEffect, useMemo, useRef, useState } from "react";
import { IconChevronRight } from "./Icons";
import { modelProvider, rowModelName } from "./modelNames";
import { usePopoverFit } from "./useDismiss";
import {
  formatMoney, formatSpend, isQuotaExhausted, remainingPercent, resetCountdown, spendCycleText,
  summaryForUsage, usageForGroup, usageTone, type AccountUsageMap,
} from "./accountUsage";
import type { AccountUsageView, ModelSwitchScope } from "../../shared/src/index";

export type ModelItem = { modelId: string; name?: string | null; description?: string | null };

/** Does this picker row ARE the profile default? The config holds the bare model name while the
 *  picker's ids may be qualified (`custom:<entry>:<model>`, `provider:model`), so compare on the
 *  whole id and on the model half — nothing looser. */
export function isProfileDefaultRow(modelId: string, defaultModel: string | null | undefined): boolean {
  const d = (defaultModel ?? "").trim();
  if (!d) return false;
  if (d === modelId) return true;
  if (modelId.endsWith(`:${d}`)) return true;
  if (d.endsWith(`:${modelId}`)) return true;
  return false;
}

/** Above this many models the list gets a filter box. */
const FILTER_FROM = 12;

/** Click-to-open details for one provider group. Kept inside the group (not a second popover) so
 *  it cannot be clipped by the parent model-list sheet, and stays reachable at 320px. */
function UsageDetail({ doc, nowMs, innerRef }: {
  doc: AccountUsageView; nowMs: number; innerRef?: (el: HTMLDivElement | null) => void;
}): JSX.Element {
  const notes = doc.details.filter((d) => {
    if (doc.reset_credits !== null && /reset(?:s)?\s+banked|reset\s+credits?\s+banked/i.test(d)) return false;
    if (doc.balance && /^\s*balance:/i.test(d)) return false;
    // The structured spend block below already says all of this; drop the raw CLI echo
    // (the fork prints "OpenAI API spend: 0.50 USD (…)").
    if (doc.spend && /^\s*(?:openai api\s+)?spend:/i.test(d)) return false;
    return true;
  });
  return (
    <div className="tb-usage-detail" data-usage-detail={doc.provider} ref={innerRef}>
      {doc.plan ? <div className="tb-usage-plan">Plan <b>{doc.plan}</b></div> : null}
      {doc.windows.map((w, i) => {
        const remain = remainingPercent(w.used_percent);
        const cd = resetCountdown(w.resets_at, nowMs);
        const tone = usageTone(w.used_percent);
        return (
          <div className="tb-usage-window" key={`${w.label}-${i}`} data-usage-window={w.label}>
            <div className="tb-usage-window-top">
              <span className="tb-usage-window-label">{w.label}</span>
              <span className={`tb-usage-window-left ${tone}`}>{remain === null ? "—" : `${remain}% left`}</span>
            </div>
            <div className="tb-usage-meter" aria-hidden="true"><i className={tone} style={{ width: `${remain ?? 0}%` }} /></div>
            <div className="tb-usage-window-meta">
              {w.used_percent !== null ? <span>{Math.round(w.used_percent)}% used</span> : null}
              {w.resets_at ? <span>resets in {cd || w.resets_at}</span> : (w.detail ? <span>{w.detail}</span> : null)}
            </div>
          </div>
        );
      })}
      {doc.reset_credits !== null ? (
        <div className="tb-usage-credit">Reset credits <b>{doc.reset_credits}</b></div>
      ) : null}
      {doc.spend ? (
        <div
          className="tb-usage-spend"
          data-usage-spend={doc.provider}
          data-spend-amount={doc.spend.amount.toFixed(2)}
          data-spend-currency={doc.spend.currency.toLowerCase()}
          data-spend-cycle={`${doc.spend.cycle_start}..${doc.spend.cycle_end}`}
        >
          <div className="tb-usage-spend-head">本周期消费</div>
          <div className="tb-usage-spend-row">
            <b>{formatSpend(doc.spend.currency, doc.spend.amount)}</b>
            <span>{spendCycleText(doc.spend.cycle_start, doc.spend.cycle_end)}</span>
          </div>
          {doc.spend.today_amount !== null ? (
            <div className="tb-usage-spend-today" data-spend-today={doc.spend.today_amount.toFixed(2)}>
              今日已花费 <b>{formatSpend(doc.spend.currency, doc.spend.today_amount)}</b>
            </div>
          ) : null}
        </div>
      ) : null}
      {doc.balance ? (
        <div className="tb-usage-balance">
          <div className="tb-usage-balance-head">
            Balance
            {doc.balance.available ? null : <span className="tb-usage-crit">unavailable</span>}
          </div>
          {doc.balance.entries.length ? doc.balance.entries.map((e, i) => (
            <div className="tb-usage-balance-row" key={`${e.currency}-${i}`}>
              <b>{formatMoney(e.currency, e.total_balance)}</b>
              <span>granted {formatMoney(e.currency, e.granted_balance)} · topped up {formatMoney(e.currency, e.topped_up_balance)}</span>
            </div>
          )) : <div className="tb-usage-notes">No balance reported</div>}
          {doc.balance.available ? null : <div className="tb-usage-notes tb-usage-crit">Not available for API calls</div>}
        </div>
      ) : null}
      {notes.length ? <div className="tb-usage-notes">{notes.map((d, i) => <div key={i}>{d}</div>)}</div> : null}
    </div>
  );
}

export function ModelList({ models, current, defaultModel = null, usage = {}, accountUsage = {}, pending = null, onPick, bad = {}, err = null, scopeMenu = true }: {
  models: ModelItem[];
  current: string;
  /** #176: the profile's persisted default (config.yaml model.default) — shown as a "Default"
   *  badge, distinct from the current session's checkmark. */
  defaultModel?: string | null;
  /** #62-1 热度：`modelId → 成功切换次数`。两层排序 —— 组按累计热度，组内按各自热度。 */
  usage?: Record<string, number>;
  /** #175 account quotas/balances for this backend, keyed by provider slug. */
  accountUsage?: AccountUsageMap;
  /** #62-2 冷会话上选定但还没生效的模型（没有 agent 可以发 set_model，等 resume 重放） */
  pending?: string | null;
  /** the pick; the caller decides whether the list closes (a refusal keeps it open, to be read).
   *  #176: `scope` is the action's scope — a plain click is "global" (old #62 semantics); the
   *  right-click / long-press menu gives "session" and "global" explicitly. */
  onPick: (modelId: string, scope: ModelSwitchScope) => void;
  /** ids this agent has already refused, with the sentence it gave */
  bad?: Record<string, string>;
  /** the refusal being shown right now, pinned above the list: the row may be filtered away */
  err?: { id: string; text: string } | null;
  /** #176: right-click / long-press scope menu. Off in the new-session dialog (no session yet). */
  scopeMenu?: boolean;
}): JSX.Element {
  const [query, setQuery] = useState("");
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const [usageOpen, setUsageOpen] = useState<Record<string, boolean>>({});
  // #176: the two-item scope menu (fixed-position so the scrolling sheet cannot clip it).
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  // Touch long-press bookkeeping: one timer for the row currently being pressed, plus the row
  // whose long-press already opened the menu (so the trailing click does not also pick).
  const press = useRef<{ timer: number | null; fired: string | null; firedAt: number; x: number; y: number }>({ timer: null, fired: null, firedAt: 0, x: 0, y: 0 });
  const clearPress = (): void => { if (press.current.timer) { window.clearTimeout(press.current.timer); press.current.timer = null; } };
  useEffect(() => () => clearPress(), []);
  /** A long-press opens the menu under the finger; the browser then delivers ONE synthetic click
   *  at that point. If it is allowed through it hits the row (a second pick) or the backdrop (which
   *  would close the menu that was just opened) — so the first click within 700ms is swallowed. */
  const swallowGhost = (): boolean => {
    if (!press.current.fired) return false;
    const recent = Date.now() - press.current.firedAt < 700;
    press.current.fired = null;
    return recent;
  };
  // Opened details live inside the scrolling model sheet; when the provider is near the bottom of
  // the list, bring the newly opened panel into view instead of making the operator hunt for it.
  const detailRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const listRef = usePopoverFit<HTMLDivElement>();

  // Reset countdowns stay honest while a picker is left open (30s is enough for m/h labels).
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Filtering opens every matching group; otherwise the operator's own groups stay as they are.
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? models.filter((m) => `${m.modelId} ${m.name} ${m.description ?? ""}`.toLowerCase().includes(q))
      : models;
    const byProvider = new Map<string, ModelItem[]>();
    for (const m of filtered) {
      const key = modelProvider(m);
      const list = byProvider.get(key);
      if (list) list.push(m);
      else byProvider.set(key, [m]);
    }
    const here = models.find((m) => m.modelId === current);
    const hereKey = here ? modelProvider(here) : "";
    const heat = (id: string): number => usage[id] ?? 0;
    return [...byProvider.entries()]
      .map(([provider, list]) => {
        // 组内：常用在前。同分时按 id，保证顺序稳定（不会因为 Map 迭代顺序抖动）。
        const sorted = [...list].sort((a, b) => (heat(b.modelId) - heat(a.modelId)) || a.modelId.localeCompare(b.modelId));
        return {
          provider,
          list: sorted.slice(0, 200),
          truncated: sorted.length > 200,
          current: provider === hereKey,
          // 组热度 = 组内累计：一个供应商用了很多次，哪怕单个模型分散，也该浮上来。
          heat: sorted.reduce((n, m) => n + heat(m.modelId), 0),
          usageDoc: usageForGroup(accountUsage, provider, sorted),
        };
      })
      // 当前模型所在的组永远置首（原有语义），其余按热度，最后才按名字。
      .sort((a, b) => (a.current !== b.current ? (a.current ? -1 : 1) : (b.heat - a.heat) || a.provider.localeCompare(b.provider)));
  }, [models, query, current, usage, accountUsage]);

  return (
    <div className="tb-list wide stacked" ref={listRef}>
      {err ? (
        <div className="tb-err" role="alert" data-model-err={err.id}>
          <span className="tb-err-id">{err.id}</span>
          <span className="tb-err-text">{err.text}</span>
        </div>
      ) : null}
      {models.length > FILTER_FROM ? (
        <input
          className="tb-search"
          autoFocus
          value={query}
          placeholder={`filter ${models.length} models…`}
          aria-label="filter models"
          onChange={(e) => setQuery(e.target.value)}
        />
      ) : null}
      <div className="tb-scroll">
        {groups.map((g) => {
          const open = Boolean(query.trim()) || !closed[g.provider];
          const summary = summaryForUsage(g.usageDoc, nowMs);
          const exhausted = isQuotaExhausted(g.usageDoc);
          return (
            <div className="tb-group" key={g.provider}>
              <div className={`tb-group-head ${open ? "open" : ""}`} data-provider={g.provider}>
                <button
                  type="button"
                  className="tb-group-fold"
                  aria-expanded={open}
                  title={`${g.provider} · ${g.list.length} model(s)`}
                  onClick={() => setClosed((c) => ({ ...c, [g.provider]: !c[g.provider] }))}
                >
                  <IconChevronRight size={11} className={`tb-group-chev ${open ? "open" : ""}`} />
                  <span className="tb-group-name">{g.provider}</span>
                  <span className="tb-group-count">{g.list.length}</span>
                </button>
                {summary && g.usageDoc ? (
                  <button
                    type="button"
                    className={`tb-group-usage ${summary.tone} ${usageOpen[g.provider] ? "open" : ""}`}
                    aria-expanded={Boolean(usageOpen[g.provider])}
                    aria-label={`${g.usageDoc.provider} usage details: ${summary.text}`}
                    title={summary.title}
                    data-usage-provider={g.usageDoc.provider}
                    onClick={(e) => {
                      e.stopPropagation();
                      const next = !usageOpen[g.provider];
                      setUsageOpen((o) => ({ ...o, [g.provider]: next }));
                      if (next) requestAnimationFrame(() => {
                        detailRefs.current[g.provider]?.scrollIntoView({ block: "nearest" });
                      });
                    }}
                  >
                    {summary.text}
                  </button>
                ) : null}
              </div>
              {usageOpen[g.provider] && g.usageDoc ? (
                <UsageDetail doc={g.usageDoc} nowMs={nowMs} innerRef={(el) => { detailRefs.current[g.provider] = el; }} />
              ) : null}
              {open ? (
                <div className="tb-group-body">
                  {g.list.map((m) => {
                    const isCurrent = m.modelId === current;
                    const isDefault = isProfileDefaultRow(m.modelId, defaultModel);
                    return (
                      <button
                        key={m.modelId}
                        className={`tb-opt tb-model-row ${isCurrent ? "sel" : ""} ${pending === m.modelId ? "pending" : ""} ${err?.id === m.modelId || bad[m.modelId] ? "bad" : ""} ${exhausted ? "quota-out" : ""}`}
                        title={(bad[m.modelId]
                          ? `${m.modelId} — this agent refused it: ${bad[m.modelId]}`
                          : (m.description ? `${m.modelId} — ${m.description}` : m.modelId))
                          + (exhausted ? " · quota exhausted on this account" : "")
                          + (scopeMenu ? " · right-click for scope options" : "")}
                        data-model={m.modelId}
                        data-model-current={isCurrent ? "1" : undefined}
                        data-model-default={isDefault ? "1" : undefined}
                        data-model-refused={bad[m.modelId] ? "1" : undefined}
                        data-quota-out={exhausted ? "1" : undefined}
                        onContextMenu={(e) => {
                          if (!scopeMenu) return;
                          e.preventDefault();
                          clearPress();
                          press.current.fired = null;
                          setMenu({ id: m.modelId, x: e.clientX, y: e.clientY });
                        }}
                        onPointerDown={(e) => {
                          if (!scopeMenu || e.pointerType === "mouse") return;
                          clearPress();
                          press.current.x = e.clientX;
                          press.current.y = e.clientY;
                          press.current.timer = window.setTimeout(() => {
                            press.current.timer = null;
                            press.current.fired = m.modelId;
                            press.current.firedAt = Date.now();
                            setMenu({ id: m.modelId, x: press.current.x, y: press.current.y });
                          }, 450);
                        }}
                        onPointerMove={(e) => {
                          if (!press.current.timer) return;
                          if (Math.abs(e.clientX - press.current.x) > 10 || Math.abs(e.clientY - press.current.y) > 10) clearPress();
                        }}
                        onPointerUp={clearPress}
                        onPointerCancel={clearPress}
                        onPointerLeave={clearPress}
                        onClick={() => {
                          // A long-press already opened the scope menu: do not also pick.
                          if (swallowGhost()) return;
                          onPick(m.modelId, "global");
                        }}
                      >
                        {isCurrent ? <span className="tb-opt-check" aria-label="current model">✓</span> : null}
                        <span className="tb-opt-name">{rowModelName(m, g.provider)}</span>
                        {isDefault ? <span className="tb-opt-default" title="the profile's default model">Default</span> : null}
                        {pending === m.modelId ? <span className="tb-opt-pending">next turn</span> : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
        {!groups.length ? <div className="tb-empty">no model matches “{query}”</div> : null}
      </div>
      {scopeMenu && models.length ? (
        <div className="tb-model-hint" data-model-hint="1">
          Right-click or long-press a model to switch for this session only
        </div>
      ) : null}
      {menu ? (
        <>
          <div className="tb-scope-backdrop" onClick={() => { if (swallowGhost()) return; setMenu(null); }} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} />
          <div
            className="tb-scope-menu"
            role="menu"
            data-scope-menu={menu.id}
            style={{
              left: Math.max(8, Math.min(menu.x, window.innerWidth - 248)),
              top: Math.max(8, Math.min(menu.y, window.innerHeight - 96)),
            }}
          >
            <div className="tb-scope-title">{menu.id}</div>
            <button
              type="button"
              role="menuitem"
              className="tb-scope-item"
              data-scope-item="session"
              onClick={() => { if (swallowGhost()) return; const id = menu.id; setMenu(null); onPick(id, "session"); }}
            >
              This session only
            </button>
            <button
              type="button"
              role="menuitem"
              className="tb-scope-item"
              data-scope-item="global"
              onClick={() => { if (swallowGhost()) return; const id = menu.id; setMenu(null); onPick(id, "global"); }}
            >
              Switch and set as profile default
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}

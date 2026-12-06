/**
 * 记忆页（0.44.0）—— 「这台机器攒了多少记忆、哪天攒的」。
 *
 * 它是**视图**，不是第二个记忆库：数据全部来自 Hindsight 的只读代理
 * （`/api/memory/overview` 与 `/api/memory/list`），页面不写库、不改记忆、不碰 fork。
 *
 * 三件刻意的事：
 *
 *  · **点阵只画「量与节奏」**。一天一格，格内点数按当天条数非线性缩放，颜色+形状是当天
 *    world/experience/observation 的占比。失效的日子整格变暗，整天失效画空心点。
 *  · **召回次数不画**。Hindsight 的 per-memory 计数从来没有可靠来源（access_count 从未
 *    写入、已删除），所以点阵上没有「用过几次」这一维；抽屉里若有匹配，只写「可能匹配」，
 *    来源是 Studio 自己最近 7 天的 recall 行。
 *  · **上游不可用是空态，不是假日历**。没跑 Hindsight / 没有这个 bank / 接口 404 / 回了不认识的
 *    JSON，一律显示原因与检查项，一格都不画。
 *
 * 状态上还有两条「别让旧请求/旧数据冒充当前视图」：overview 请求带代际（快速切 30→90→7 天时
 * 慢的那个不许覆盖快的），抽屉列表带 key（换了日期/筛选，旧页的条目不再挂在新的标题下）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { MemoryItem, MemoryListPage, MemoryOverview } from "../../shared/src/index.js";
import { buildCalendar, clockOf, WEEKDAYS, type MemoryCalendarCell } from "./memory-calendar.js";
import { IconClose, IconRefresh, IconSearch } from "./Icons";

const WINDOWS = [7, 30, 90] as const;
const PAGE = 30;
const TZ = -new Date().getTimezoneOffset();

type StateFilter = "" | "valid" | "invalidated";

function localDayBounds(date: string): { from: number; to: number } {
  // 本地 00:00 → 次日 00:00；用 Date 的本地构造，跨月/跨年/夏令时由运行环境处理。
  const [y, m, d] = date.split("-").map(Number);
  const from = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  const to = new Date(y, m - 1, d + 1, 0, 0, 0, 0).getTime();
  return { from, to };
}

function dayLabel(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return `${y} 年 ${m} 月 ${d} 日`;
}

function whenOf(at: number | null): string {
  if (at === null) return "—";
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${clockOf(at)}`;
}

const TYPE_LABEL: Record<string, string> = {
  world: "世界事实",
  experience: "经历",
  observation: "观察",
};

/** 状态只认两种已知值；将来上游加 pending/merged 时原样显示、不冒充「有效」。 */
const STATE_LABEL: Record<string, string> = { valid: "有效", invalidated: "已失效" };

function shortTag(tag: string): string {
  return tag.length > 26 ? `${tag.slice(0, 24)}…` : tag;
}

/** Hindsight 把「何时/涉及谁」拼在正文尾部；抽屉里已经有时间与实体列，正文不再重复。 */
function bodyText(text: string): string {
  return text.replace(/\s*\|\s*(When|Involving):.*$/i, "").trim() || text;
}

function DotGrid({ cell }: { cell: MemoryCalendarCell }): JSX.Element {
  // 一整天都失效时点画空心：这是「空心」唯一说得清的语义 —— 混着有效记忆的一天用
  // 整格变暗表示，否则会让人以为当天每一条都失效了。
  const allInvalid = cell.total > 0 && cell.invalidated >= cell.total;
  return (
    <span className="memory-cell-dots" aria-hidden="true">
      {Array.from({ length: 9 }, (_, i) => {
        const kind = cell.dots[i];
        const cls = !kind ? "memory-dot" : allInvalid ? "memory-dot is-hollow" : `memory-dot is-${kind}`;
        return <i key={i} className={cls} />;
      })}
    </span>
  );
}

export function MemoryPanel({ onClose }: { onClose: () => void }): JSX.Element {
  const [days, setDays] = useState<number>(30);
  const [overview, setOverview] = useState<MemoryOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [selected, setSelected] = useState("");
  const [page, setPage] = useState(0);
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [listKey, setListKey] = useState("");
  const [state, setState] = useState<StateFilter>("");
  const [query, setQuery] = useState("");
  const [q, setQ] = useState("");
  const [listBusy, setListBusy] = useState(false);
  const [listErr, setListErr] = useState("");
  const [recallDays, setRecallDays] = useState(0);
  const [focusDate, setFocusDate] = useState("");
  const overviewGen = useRef(0);
  const listGen = useRef(0);

  const load = useCallback(async (fresh = false): Promise<void> => {
    const gen = ++overviewGen.current;
    setLoading(true);
    setErr("");
    try {
      const r = await fetch(`/api/memory/overview?days=${days}&tz=${TZ}${fresh ? "&refresh=1" : ""}`, { credentials: "same-origin" });
      const body = (await r.json().catch(() => null)) as MemoryOverview | null;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (!body) throw new Error("empty body");
      // 慢请求回来了但窗口已经换了：丢掉，别让 90 天的格子挂在「7 天」标签下。
      if (gen !== overviewGen.current || (body.available && body.days !== days)) return;
      setOverview(body);
    } catch (e) {
      if (gen !== overviewGen.current) return;
      console.warn("[memory] overview failed", e);
      setOverview(null);
      setErr("读不到记忆概览（网络异常或响应不是 JSON）。");
    } finally {
      if (gen === overviewGen.current) setLoading(false);
    }
  }, [days]);

  useEffect(() => { void load(); }, [load]);

  // 搜索防抖：输入停 300ms 才发请求，翻页/过滤立刻发。
  useEffect(() => {
    const t = window.setTimeout(() => setQ(query.trim()), 300);
    return () => window.clearTimeout(t);
  }, [query]);

  const loadPage = useCallback(async (): Promise<void> => {
    if (!selected) return;
    const key = `${selected}|${page}|${state}|${q}`;
    const gen = ++listGen.current;
    const bounds = localDayBounds(selected);
    const params = new URLSearchParams({
      from: String(bounds.from), to: String(bounds.to),
      limit: String(PAGE), offset: String(page * PAGE),
      ...(state ? { state } : {}),
      ...(q ? { q } : {}),
    });
    setListBusy(true);
    setListErr("");
    try {
      const r = await fetch(`/api/memory/list?${params.toString()}`, { credentials: "same-origin" });
      const body = (await r.json().catch(() => null)) as MemoryListPage | null;
      if (gen !== listGen.current) return;
      if (!r.ok || !body) throw new Error(body ? `HTTP ${r.status}` : "empty body");
      setListKey(key);
      if (!body.available) {
        setItems([]);
        setTotal(0);
        setListErr(body.why ?? "Hindsight 不可用");
        return;
      }
      setItems(body.items);
      setTotal(body.total);
      setRecallDays(body.recallWindowDays ?? 0);
    } catch (e) {
      if (gen !== listGen.current) return;
      console.warn("[memory] list failed", e);
      setListKey(key);
      setItems([]);
      setTotal(0);
      setListErr("读不到这一天的记忆（网络异常或响应不是 JSON）。");
    } finally {
      if (gen === listGen.current) setListBusy(false);
    }
  }, [selected, page, state, q]);

  useEffect(() => { void loadPage(); }, [loadPage]);

  const cal = useMemo(() => buildCalendar(overview?.calendar ?? []), [overview]);
  const flat = useMemo(
    () => cal.weeks.flatMap((w) => w.days).filter((c): c is MemoryCalendarCell => Boolean(c)),
    [cal],
  );
  const selectedDay = useMemo(
    () => overview?.calendar?.find((d) => d.date === selected) ?? null,
    [overview, selected],
  );
  const windowTotal = useMemo(
    () => (overview?.calendar ?? []).reduce((s, d) => s + d.total, 0),
    [overview],
  );
  const windowInvalidated = useMemo(
    () => (overview?.calendar ?? []).reduce((s, d) => s + d.invalidated, 0),
    [overview],
  );
  const listKeyNow = `${selected}|${page}|${state}|${q}`;
  // 换天/换筛选后的第一帧不许显示上一组条目：只认「这一组参数真加载过」的结果。
  const shownItems = listKey === listKeyNow ? items : [];
  const shownTotal = listKey === listKeyNow ? total : 0;
  const shownPages = Math.max(1, Math.ceil(shownTotal / PAGE));

  useEffect(() => {
    if (focusDate || !flat.length) return;
    setFocusDate(flat[flat.length - 1].date);
  }, [flat, focusDate]);

  const pickDay = (date: string): void => {
    if (selected === date) return;
    setSelected(date);
    setPage(0);
    setQuery("");
    setQ("");
    setState("");
    setItems([]);
    setTotal(0);
    setListErr("");
    setFocusDate(date);
  };

  const changeFilter = (next: StateFilter): void => {
    setState(next);
    setPage(0);
  };

  /** 日历的键盘导航：方向键按天走，Home/End 到本周首尾。Tab 只停在当前格上。 */
  const onGridKey = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    const idx = flat.findIndex((c) => c.date === focusDate);
    if (idx < 0) return;
    let next = idx;
    if (e.key === "ArrowRight") next = idx + 1;
    else if (e.key === "ArrowLeft") next = idx - 1;
    else if (e.key === "ArrowDown") next = idx + 7;
    else if (e.key === "ArrowUp") next = idx - 7;
    else if (e.key === "Home") next = idx - (idx % 7);
    else if (e.key === "End") next = idx - (idx % 7) + 6;
    else return;
    e.preventDefault();
    const target = flat[Math.min(flat.length - 1, Math.max(0, next))];
    if (!target) return;
    setFocusDate(target.date);
    (document.querySelector(`[data-memory-day="${target.date}"]`) as HTMLElement | null)?.focus();
  };

  if (loading && !overview) {
    return (
      <div className="memory-view" data-memory-view>
        <header className="memory-head">
          <div className="memory-title"><h2>记忆</h2></div>
          <button type="button" className="icon-btn" title="关闭（Esc）" aria-label="关闭记忆页" onClick={onClose}><IconClose size={15} /></button>
        </header>
        <div className="memory-loading">正在读 Hindsight…</div>
      </div>
    );
  }

  if (!overview || !overview.available) {
    const why = err || overview?.why || "Hindsight 不可用";
    const hint = overview?.code === "no_bank"
      ? "Hindsight 在跑，但没有这个 bank。检查 HINDSIGHT_BANK_ID，或先让 Hermes 写一次记忆。"
      : overview?.code === "auth"
        ? "Hindsight 要求鉴权：检查 HINDSIGHT_API_KEY 与服务端环境是否一致。"
        : overview?.code === "bad_response"
          ? "Hindsight 回了不是记忆列表的内容：确认这个地址是 Hindsight API，而不是别的服务。"
          : "Hindsight 没在跑，或地址不对。启动 Hermes 的记忆 daemon，或用 HERMES_STUDIO_HINDSIGHT_URL 指到它的地址。";
    return (
      <div className="memory-view" data-memory-view data-memory-unavailable={overview?.code ?? "error"}>
        <header className="memory-head">
          <div className="memory-title">
            <h2>记忆</h2>
            <span className="memory-sub">Hindsight</span>
          </div>
          <div className="memory-head-actions">
            <button type="button" className="memory-refresh" onClick={() => void load(true)}>
              <IconRefresh size={13} /> 重试
            </button>
            <button type="button" className="icon-btn" title="关闭（Esc）" aria-label="关闭记忆页" onClick={onClose}><IconClose size={15} /></button>
          </div>
        </header>
        <div className="memory-empty" role="status">
          <h3>没有可画的记忆</h3>
          <p className="memory-empty-why">{why}</p>
          <p className="memory-empty-hint">{hint}</p>
          <p className="memory-empty-note">
            这里不会用零点补一张假日历 —— 数据源不可用时，点阵一格都不画。
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="memory-view" data-memory-view>
      <header className="memory-head">
        <div className="memory-title">
          <h2>记忆</h2>
          <span className="memory-sub">Hindsight · bank {overview.bank}</span>
        </div>
        <div className="memory-stats" data-memory-stats>
          <div className="memory-stat"><span>总数</span><strong>{overview.totals?.all ?? 0}</strong></div>
          <div className="memory-stat"><span>本周新增</span><strong>{overview.totals?.week ?? 0}</strong></div>
          <div className="memory-stat"><span>{days} 天</span><strong>{windowTotal}</strong></div>
          <div className="memory-stat is-bad"><span>已失效</span><strong>{overview.totals?.invalidated ?? 0}</strong></div>
        </div>
        <div className="memory-head-actions">
          <div className="memory-windows" role="group" aria-label="时间窗">
            {WINDOWS.map((d) => (
              <button
                key={d}
                type="button"
                className={`memory-window ${days === d ? "is-on" : ""}`}
                aria-pressed={days === d}
                onClick={() => { setDays(d); setSelected(""); setItems([]); setTotal(0); setFocusDate(""); }}
              >{d} 天</button>
            ))}
          </div>
          <button
            type="button"
            className="memory-refresh"
            onClick={() => { void load(true); void loadPage(); }}
            disabled={loading}
          >
            <IconRefresh size={13} /> {loading ? "读取中…" : "刷新"}
          </button>
          <button type="button" className="icon-btn" title="关闭（Esc）" aria-label="关闭记忆页" onClick={onClose}><IconClose size={15} /></button>
        </div>
      </header>

      <div className="memory-body">
        <section className="memory-cal" aria-label="记忆日历点阵">
          <p className="memory-cal-range" data-memory-range>
            {cal.first || "—"} → {cal.last || "—"}
            <span> · 一天一格，格内 0–9 个点</span>
          </p>
          <div
            className="memory-cal-grid"
            data-memory-grid
            role="grid"
            aria-label={`记忆日历，${cal.first || ""} 至 ${cal.last || ""}`}
            onKeyDown={onGridKey}
          >
            <div className="memory-cal-gutter" aria-hidden="true" />
            <div className="memory-weekdays" aria-hidden="true">
              {WEEKDAYS.map((w) => <span key={w}>{w}</span>)}
            </div>
            {cal.weeks.map((week, wi) => {
              return (
                <div className="memory-week" role="row" key={`${week.year}-${week.month}-${wi}`}>
                  <span className="memory-month" aria-hidden="true" />
                  {week.days.map((cell, di) => cell ? (
                    <button
                      key={cell.date}
                      type="button"
                      role="gridcell"
                      className={`memory-day ${selected === cell.date ? "is-selected" : ""} ${cell.invalidated > 0 ? "has-invalidated" : ""}`}
                      data-memory-day={cell.date}
                      data-total={cell.total}
                      data-invalidated={cell.invalidated}
                      aria-label={`${dayLabel(cell.date)}，${cell.total} 条${cell.invalidated ? `，其中失效 ${cell.invalidated} 条` : ""}`}
                      aria-pressed={selected === cell.date}
                      aria-selected={selected === cell.date}
                      tabIndex={cell.date === focusDate ? 0 : -1}
                      title={`${dayLabel(cell.date)} · ${cell.total} 条${cell.invalidated ? ` · 失效 ${cell.invalidated}` : ""}`}
                      onFocus={() => setFocusDate(cell.date)}
                      onClick={() => pickDay(cell.date)}
                    >
                      <span className="memory-day-num" aria-hidden="true">{cell.day}</span>
                      {cell.monthLabel ? <span className="memory-day-month" aria-hidden="true">{cell.monthLabel}</span> : null}
                      <DotGrid cell={cell} />
                    </button>
                  ) : <span key={`pad-${wi}-${di}`} className="memory-day is-pad" aria-hidden="true" />)}
                </div>
              );
            })}
          </div>
          <div className="memory-legend" data-memory-legend>
            <span><i className="memory-dot is-world" /> 世界事实</span>
            <span><i className="memory-dot is-experience" /> 经历</span>
            <span><i className="memory-dot is-observation" /> 观察</span>
            <span><i className="memory-dot is-hollow" /> 当天全部失效</span>
            <span className="memory-legend-note">点数按 0.4 次幂缩放 · 单日最多 9 点</span>
          </div>
          <p className="memory-note" data-memory-note>
            召回次数不在这里：Hindsight 没有每条记忆的「被召回几次」计数。
            抽屉里的「可能匹配」只来自 Studio 最近 {recallDays || 7} 天的召回文本，按前缀匹配，可能不准。
            数字是读取时刻的快照，写入进行中时格子与抽屉可能差几条。
          </p>
        </section>

        <section className="memory-drawer" aria-label="当天记忆">
          {!selected ? (
            <div className="memory-drawer-empty">
              <p>点一天，看当天的记忆。</p>
              <p className="memory-drawer-hint">
                窗口 {cal.first || "—"} → {cal.last || "—"}，共 {windowTotal} 条
                {windowInvalidated ? `，其中 ${windowInvalidated} 条已失效` : ""}。
              </p>
            </div>
          ) : (
            <>
              <div className="memory-drawer-head">
                <div>
                  <h3>{dayLabel(selected)}</h3>
                  <span className="memory-drawer-sub">
                    {selectedDay ? `${selectedDay.total} 条` : "—"}
                    {selectedDay?.invalidated ? ` · 失效 ${selectedDay.invalidated}` : ""}
                  </span>
                </div>
                <div className="memory-drawer-tools">
                  <label className="memory-search">
                    <IconSearch size={12} />
                    <input
                      value={query}
                      onChange={(e) => { setQuery(e.target.value); setPage(0); }}
                      placeholder="搜这一天…"
                      aria-label="搜索当天记忆"
                    />
                  </label>
                  <div className="memory-filter" role="group" aria-label="状态过滤">
                    {(["", "valid", "invalidated"] as const).map((s) => (
                      <button
                        key={s || "all"}
                        type="button"
                        className={state === s ? "is-on" : ""}
                        aria-pressed={state === s}
                        onClick={() => changeFilter(s)}
                      >{s === "" ? "全部" : s === "valid" ? "有效" : "失效"}</button>
                    ))}
                  </div>
                </div>
              </div>

              {listErr ? <div className="memory-list-error" role="status">{listErr}</div> : null}
              {!listErr && !listBusy && !shownItems.length ? (
                <div className="memory-drawer-empty">
                  <p>{q || state ? "没有匹配的记忆。" : "这一天没有记忆。"}</p>
                  {(q || state) ? <button type="button" className="memory-refresh" onClick={() => { setQuery(""); setQ(""); setState(""); setPage(0); }}>清掉筛选</button> : null}
                </div>
              ) : null}

              <ol className="memory-items">
                {shownItems.map((it) => (
                  <li key={it.id} className={`memory-item ${it.state === "invalidated" ? "is-invalid" : ""}`} data-memory-item>
                    <div className="memory-item-top">
                      <span className="memory-time">{clockOf(it.at)}</span>
                      <span className={`memory-type is-${it.type}`}>{TYPE_LABEL[it.type] ?? it.type}</span>
                      <span className={`memory-state ${STATE_LABEL[it.state] ? `is-${it.state}` : "is-unknown"}`}>
                        {STATE_LABEL[it.state] ?? it.state ?? "—"}
                      </span>
                      {it.recall ? (
                        <span className="memory-recall" title="按 Studio 最近 7 天召回文本的前缀匹配，可能不准；不是 Hindsight 的计数">
                          可能匹配召回 ×{it.recall.matches}
                        </span>
                      ) : null}
                      <span className="memory-item-when">{whenOf(it.at)}</span>
                    </div>
                    <p className="memory-text">{bodyText(it.text)}</p>
                    {it.entities.length || it.tags.length ? (
                      <div className="memory-chips">
                        {it.entities.slice(0, 6).map((e) => <span key={`e-${e}`} className="memory-chip is-entity">{e}</span>)}
                        {it.entities.length > 6 ? <span className="memory-chip">+{it.entities.length - 6}</span> : null}
                        {it.tags.slice(0, 3).map((t) => <span key={`t-${t}`} className="memory-chip is-tag" title={t}>{shortTag(t)}</span>)}
                        {it.tags.length > 3 ? <span className="memory-chip">+{it.tags.length - 3}</span> : null}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ol>

              <div className="memory-pager">
                <button type="button" disabled={page <= 0 || listBusy} onClick={() => setPage((p) => Math.max(0, p - 1))}>上一页</button>
                <span aria-live="polite">
                  {shownTotal ? `${page * PAGE + 1}–${Math.min(shownTotal, (page + 1) * PAGE)} / ${shownTotal}` : "0 / 0"}
                </span>
                <button type="button" disabled={page + 1 >= shownPages || listBusy} onClick={() => setPage((p) => p + 1)}>下一页</button>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

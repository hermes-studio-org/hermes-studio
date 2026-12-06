// Global skills page (v0.41.0 requirement B) — settings → 技能.
//
// It consumes the server's ONE merged payload from Hermes' own catalog. Filtering, search
// and sorting are render-only (no extra request). Usage is `use_count` from Hermes'
// `.usage.json`; view_count / patch_count never enter this surface.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "./Markdown";
import "./skills.css";

interface SkillRow {
  name: string; description: string; category: string; source: string; tier: string;
  status: string; disabled: boolean; locked: boolean; pinned: boolean;
  useCount: number; lastUsedAt: number; path: string | null; root: string | null; sourcePath: string | null;
}
interface ExternalEntry {
  raw: string; expanded: string; exists: boolean; isDir: boolean; duplicate: boolean;
  issue: "missing" | "notdir" | "duplicate" | null; fromEnv?: boolean;
}
interface Scope { home: string; profile: string; root: string; label: string }
interface ListPayload {
  scope: Scope; skills: SkillRow[]; categories: { name: string; count: number }[];
  sources: { name: string; count: number }[]; externalDirs: ExternalEntry[]; errors: string[];
}
interface Detail {
  name: string; path: string; content: string; frontmatter: string; markdown: string;
  source: string; readonly: boolean; files: { path: string; name: string; isDir: boolean }[];
}
interface UsagePayload {
  scope: Scope; usage: Record<string, { useCount: number; lastUsedAt: number }>;
  top: SkillRow[]; byDay: { date: string; count: number }[]; totalUses: number;
}

type SortMode = "usage" | "name" | "recent";

const SOURCE_DOT: Record<string, string> = {
  hub: "#7c5cff", bundled: "#2f6eea", external: "#f26d3d", agent: "#00c2d1",
  local: "#3aa675", project: "#b45309", create_dir: "#9aa7ff",
};
const ISSUE_LABEL: Record<string, string> = {
  missing: "不存在", notdir: "不是目录", duplicate: "与本地目录重复",
};

function scopeQuery(home: string, profile: string): string {
  const p = new URLSearchParams();
  if (home.trim()) p.set("home", home.trim());
  if (profile.trim()) p.set("profile", profile.trim());
  const q = p.toString();
  return q ? `?${q}` : "";
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin", ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(String((body as { message?: string; error?: string }).message ?? (body as { error?: string }).error ?? `HTTP ${res.status}`));
    Object.assign(e, { status: res.status, body });
    throw e;
  }
  return body as T;
}

export function SkillsPage(): JSX.Element {
  const [home, setHome] = useState("");
  const [profile, setProfile] = useState("default");
  const [draftHome, setDraftHome] = useState("");
  const [draftProfile, setDraftProfile] = useState("default");
  const [data, setData] = useState<ListPayload | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");

  const [category, setCategory] = useState("");
  const [source, setSource] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortMode>("usage");
  const [selected, setSelected] = useState("");
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailError, setDetailError] = useState("");
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [dirsOpen, setDirsOpen] = useState(false);
  const [dirsDraft, setDirsDraft] = useState<string[]>([]);
  const [usage, setUsage] = useState<UsagePayload | null>(null);
  const [usageOpen, setUsageOpen] = useState(false);
  const [days, setDays] = useState(7);
  // A failed load on the previous scope must never overwrite the successful one after the
  // operator switches home/profile (measured on the real home: stale 读取失败 hid 97 skills).
  const loadGen = useRef(0);

  const qs = useMemo(() => scopeQuery(home, profile), [home, profile]);

  const load = useCallback(async () => {
    const gen = ++loadGen.current;
    setBusy("load"); setError("");
    try {
      const payload = await api<ListPayload>(`/api/skills${qs}`);
      if (gen !== loadGen.current) return;
      setData(payload);
      setDraftHome(payload.scope.home);
      setDraftProfile(payload.scope.profile);
      if (!payload.skills.some((s) => s.name === selected)) setSelected(payload.skills[0]?.name ?? "");
    } catch (e) {
      if (gen !== loadGen.current) return;
      setError((e as Error).message);
    } finally {
      if (gen === loadGen.current) setBusy("");
    }
  }, [qs, selected]);

  // A mutation may be in flight while the operator edits the scope inputs. Only the newest
  // detail/usage request may commit state; otherwise switching scope renders the old home's
  // detail and error on top of the new list (the same stale-overwrite class as `load`).
  const detailGen = useRef(0);
  const usageGen = useRef(0);

  const loadDetail = useCallback(async (name: string) => {
    const gen = ++detailGen.current;
    if (!name) { setDetail(null); return; }
    setDetailError(""); setEditing(false); setUnlocked(false);
    try {
      const d = await api<Detail>(`/api/skills/content${qs}&name=${encodeURIComponent(name)}`);
      if (gen !== detailGen.current) return;
      setDetail(d); setEditText(d.content);
    } catch (e) { if (gen === detailGen.current) { setDetail(null); setDetailError((e as Error).message); } }
  }, [qs]);

  const loadUsage = useCallback(async () => {
    if (!usageOpen) return;
    const gen = ++usageGen.current;
    try {
      const value = await api<UsagePayload>(`/api/skills/usage${qs}&days=${days}`);
      if (gen === usageGen.current) setUsage(value);
    } catch (e) { if (gen === usageGen.current) setError((e as Error).message); }
  }, [qs, usageOpen, days]);

  useEffect(() => { void load(); }, [qs]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void loadDetail(selected); }, [selected, qs]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void loadUsage(); }, [loadUsage]);

  const rows = useMemo(() => {
    const all = data?.skills ?? [];
    const needle = query.trim().toLowerCase();
    const filtered = all.filter((s) =>
      (!category || (s.category || "(general)") === category) &&
      (!source || s.source === source) &&
      (!needle || s.name.toLowerCase().includes(needle) || s.description.toLowerCase().includes(needle)));
    // Sorting happens HERE, on the one payload — never a second request per filter.
    return [...filtered].sort((a, b) => {
      if (sort === "name") return a.name.localeCompare(b.name);
      if (sort === "recent") return b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name);
      return b.useCount - a.useCount || a.name.localeCompare(b.name);
    });
  }, [data, category, source, query, sort]);

  const act = async (path: string, body: Record<string, unknown>, message: string): Promise<boolean> => {
    setBusy(path); setNotice("");
    try {
      await api(path, { method: "PUT", body: JSON.stringify(body) });
      setNotice(message);
      await load();
      if (selected) await loadDetail(selected);
      return true;
    } catch (e) { setError((e as Error).message); return false; }
    finally { setBusy(""); }
  };

  const toggle = (row: SkillRow) => {
    if (row.source === "external" && !unlocked) return;
    void act(`/api/skills/toggle${qs}`, { name: row.name, enabled: row.disabled, confirm: "SAVE" }, row.disabled ? "已启用" : "已停用");
  };

  const saveEdit = async () => {
    if (!detail) return;
    const ok = await act(`/api/skills/file${qs}`, { name: detail.name, content: editText, confirm: "SAVE" }, "已保存（原文件已备份）");
    if (ok) setEditing(false);
  };

  const remove = async () => {
    if (!detail || window.confirm(`确认移除技能「${detail.name}」？会移动到此 profile 的 .archive/。`) !== true) return;
    setBusy("delete");
    try {
      await api(`/api/skills${qs}`, { method: "DELETE", body: JSON.stringify({ name: detail.name, confirm: "DELETE" }) });
      setNotice("已移入 .archive/"); setDetail(null); setSelected(""); await load();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(""); }
  };

  const openDirs = () => {
    setDirsDraft((data?.externalDirs ?? []).filter((d) => !d.fromEnv).map((d) => d.raw));
    setDirsOpen(true);
  };
  const saveDirs = async () => {
    const ok = await act(`/api/skills/external-dirs${qs}`, { dirs: dirsDraft, confirm: "SAVE" }, "外部目录已保存（config.yaml 已备份）");
    if (ok) setDirsOpen(false);
  };

  const p = data?.scope;
  const maxBar = Math.max(1, ...(usage?.byDay.map((d) => d.count) ?? [1]));

  return (
    <section className="set-card skills-page" id="set-skills" data-setgroup="skills">
      <h3>技能</h3>
      <p className="set-hint">
        Hermes 全局技能：合并清单来自 Hermes 自己（本地目录 / create_dir / external_dirs / 环境变量），
        使用次数只取 <code>.usage.json</code> 的 <code>use_count</code> —— view / patch 不参与排序和展示。
      </p>

      {/* SCOPE IS LOUD: a wrong profile shows somebody else's skills. */}
      <div className="skills-scope" data-testid="skills-scope" data-home={p?.home ?? ""} data-profile={p?.profile ?? ""}>
        <span className="skills-scope-tag">当前作用域</span>
        <span><b>主目录</b> <code>{(p?.home ?? home) || "—"}</code></span>
        <span><b>配置</b> <code>{(p?.profile ?? profile) || "—"}</code></span>
        <span className="skills-scope-root">根：<code>{p?.root ?? "—"}</code></span>
      </div>
      <div className="skills-scope-edit">
        <label>主目录 <input className="set-input" value={draftHome} placeholder="留空 = 服务端默认" onChange={(e) => setDraftHome(e.target.value)} /></label>
        <label>配置 <input className="set-input" value={draftProfile} onChange={(e) => setDraftProfile(e.target.value)} /></label>
        <button className="set-mini" disabled={busy !== ""} onClick={() => { setHome(draftHome); setProfile(draftProfile || "default"); setSelected(""); }}>切换作用域</button>
        <button className="set-mini" onClick={openDirs}>外部目录管理</button>
        <button className="set-mini" data-testid="skills-usage-toggle" onClick={() => setUsageOpen((v) => !v)}>{usageOpen ? "收起用量" : "用量统计"}</button>
      </div>

      {error ? <div className="set-err skills-error" role="alert" data-testid="skills-error">{error}</div> : null}
      {notice ? <div className="skills-notice" role="status">{notice}</div> : null}
      {(data?.errors ?? []).map((msg) => <div className="skills-warn" role="alert" key={msg}>{msg}</div>)}

      {usageOpen ? (
        <section className="skills-usage" id="set-skills-usage" data-setgroup="skills" data-testid="skills-usage">
          <h4 className="set-group" data-setgroup="skills">用量统计（排序只按 use_count）</h4>
          <p className="skills-usage-note">柱状图按天统计「当天最后使用过的技能数」——Hermes 只记录累计 use_count，没有逐次事件，无法拆成按天次数。</p>
          <div className="skills-usage-bar">
            {[7, 30, 90].map((n) => <button key={n} className={`set-mini ${days === n ? "on" : ""}`} onClick={() => setDays(n)}>{n} 天</button>)}
            <span className="skills-usage-total">累计使用 {usage?.totalUses ?? 0} 次</span>
          </div>
          <div className="skills-usage-chart" data-testid="skills-usage-chart">
            {(usage?.byDay ?? []).map((d) => (
              <div className="skills-usage-col" key={d.date} title={`${d.date} · 当天最后使用过 ${d.count} 个技能`}>
                <i style={{ height: `${Math.max(4, (d.count / maxBar) * 100)}%` }} />
                <span>{d.date.slice(5)}</span>
              </div>
            ))}
            {!usage?.byDay.length ? <span className="skills-empty">这个区间没有使用记录</span> : null}
          </div>
          <ol className="skills-top">
            {(usage?.top ?? []).slice(0, 10).map((s) => <li key={s.name}><span>{s.name}</span><b>{s.useCount} 次</b></li>)}
          </ol>
        </section>
      ) : null}

      <div className="skills-workspace">
        <aside className="skills-filters" aria-label="技能筛选">
          <button className={`skills-filter ${!category && !source ? "on" : ""}`} onClick={() => { setCategory(""); setSource(""); }}>全部 <em>{data?.skills.length ?? 0}</em></button>
          <div className="skills-filter-head">分类</div>
          {(data?.categories ?? []).map((c) => (
            <button key={c.name} className={`skills-filter ${category === c.name && !source ? "on" : ""}`} onClick={() => { setCategory(c.name); setSource(""); }}>{c.name} <em>{c.count}</em></button>
          ))}
          <div className="skills-filter-head">来源</div>
          {(data?.sources ?? []).map((s) => (
            <button key={s.name} className={`skills-filter ${source === s.name && !category ? "on" : ""}`} onClick={() => { setCategory(""); setSource(s.name); }}>
              <i className="skills-dot" style={{ background: SOURCE_DOT[s.name] ?? "#888" }} />{s.name} <em>{s.count}</em>
            </button>
          ))}
        </aside>

        <div className="skills-list-pane">
          <div className="skills-toolbar">
            <input className="set-input skills-search" data-testid="skills-search" placeholder="搜索名称或描述" value={query} onChange={(e) => setQuery(e.target.value)} />
            <label className="skills-sort-label">排序
              <select className="set-select" data-testid="skills-sort" value={sort} onChange={(e) => setSort(e.target.value as SortMode)}>
                <option value="usage">使用次数（降序）</option>
                <option value="name">名称</option>
                <option value="recent">最近使用</option>
              </select>
            </label>
          </div>
          <div className="skills-list" data-testid="skills-list">
            {rows.map((r) => (
              <button key={r.name} data-testid="skill-row" data-name={r.name} data-source={r.source} data-usecount={r.useCount}
                className={`skills-row ${selected === r.name ? "on" : ""} ${r.disabled ? "off" : ""}`} onClick={() => setSelected(r.name)}>
                <i className="skills-dot" title={r.source} style={{ background: SOURCE_DOT[r.source] ?? "#888" }} />
                <span className="skills-row-body">
                  <span className="skills-row-name">{r.name}{r.locked ? " 🔒" : ""}{r.disabled ? " （已停用）" : ""}</span>
                  <span className="skills-row-desc">{r.description || "（无描述）"}</span>
                </span>
                <span className="skills-row-uses">{r.useCount} 次</span>
                <span className={`skills-switch ${!r.disabled ? "on" : ""} ${r.source === "external" && !unlocked ? "locked" : ""}`}
                  role="switch" aria-checked={!r.disabled} aria-label={`启用 ${r.name}`}
                  title={r.source === "external" && !unlocked ? "外部技能默认只读，先在详情里解锁" : "启用/停用"}
                  onClick={(e) => { e.stopPropagation(); toggle(r); }} />
              </button>
            ))}
            {!rows.length ? <div className="skills-empty">没有匹配的技能</div> : null}
          </div>
        </div>

        <div className="skills-detail" data-testid="skill-detail">
          {detailError ? <div className="skills-error" role="alert">{detailError}</div> : null}
          {!detail ? <div className="skills-empty">从左侧选一个技能查看 SKILL.md</div> : (
            <>
              <div className="skills-detail-head">
                <div>
                  <h4>{detail.name}</h4>
                  <span className="skills-detail-meta">来源 <code>{detail.source}</code> · {detail.readonly ? "只读" : "可编辑"}</span>
                </div>
                <div className="skills-detail-actions">
                  <button className="set-mini" disabled={busy !== ""} onClick={() => void loadDetail(detail.name)}>刷新</button>
                  {detail.readonly && !unlocked ? (
                    <button className="set-mini" data-testid="skills-unlock" disabled={busy !== ""}
                      onClick={() => void act(`/api/skills/unlock${qs}`, { name: detail.name, confirm: "UNLOCK" }, "已解锁（.usage.json 已备份）").then((ok) => { if (ok) setUnlocked(true); })}>
                      解锁编辑
                    </button>
                  ) : null}
                  {!detail.readonly || unlocked ? (
                    <>
                      <button className="set-mini" data-testid="skills-edit" onClick={() => { setEditing((v) => !v); setEditText(detail.content); }}>{editing ? "取消" : "编辑"}</button>
                      <button className="set-mini skills-danger" disabled={busy !== ""} onClick={() => void remove()}>删除</button>
                    </>
                  ) : null}
                </div>
              </div>
              {editing ? (
                <div className="skills-editor">
                  <textarea className="set-textarea" data-testid="skills-editor" value={editText} onChange={(e) => setEditText(e.target.value)} rows={18} />
                  <button className="set-mini" disabled={busy !== ""} onClick={() => void saveEdit()}>保存（先备份）</button>
                </div>
              ) : (
                <>
                  <details className="skills-frontmatter" data-testid="skill-frontmatter">
                    <summary>元数据 frontmatter</summary>
                    <pre>{detail.frontmatter || "（无）"}</pre>
                  </details>
                  <div className="skills-md"><Markdown text={detail.markdown || "_（SKILL.md 正文为空）_"} /></div>
                </>
              )}
              {!editing && detail.files.length ? (
                <details className="skills-files" data-testid="skill-files">
                  <summary>附带文件（{detail.files.length}）</summary>
                  <ul>{detail.files.map((f) => <li key={f.path} data-path={f.path}>{f.isDir ? "▸ " : ""}{f.path}</li>)}</ul>
                </details>
              ) : null}
            </>
          )}
        </div>
      </div>

      {dirsOpen ? (
        <div className="skills-dirs" data-testid="skills-external-dirs">
          <h4>外部技能目录</h4>
          <p className="set-hint">配置的路径与实际生效的路径逐一对照；不存在 / 不是目录 / 与本地目录重复都会明确标出。</p>
          {(data?.externalDirs ?? []).map((d, i) => (
            <div key={`${d.raw}-${i}`} className="skills-dir-row" data-issue={d.issue ?? ""}>
              <code>{d.raw}</code>
              <span>→ {d.expanded}</span>
              {d.issue ? <b className="skills-dir-bad">{ISSUE_LABEL[d.issue]}</b> : <b className="skills-dir-ok">生效</b>}
              {d.fromEnv ? <em>来自环境变量</em> : null}
            </div>
          ))}
          <div className="skills-dir-edit">
            {dirsDraft.map((d, i) => (
              <div key={i} className="skills-dir-input">
                <input className="set-input" value={d} onChange={(e) => setDirsDraft((cur) => cur.map((v, j) => j === i ? e.target.value : v))} />
                <button className="set-mini" onClick={() => setDirsDraft((cur) => cur.filter((_, j) => j !== i))}>移除</button>
              </div>
            ))}
            <button className="set-mini" onClick={() => setDirsDraft((cur) => [...cur, ""])}>+ 添加目录</button>
            <button className="set-mini" disabled={busy !== ""} onClick={() => void saveDirs()}>保存（config.yaml 备份）</button>
            <button className="set-mini" onClick={() => setDirsOpen(false)}>关闭</button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

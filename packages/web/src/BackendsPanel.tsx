// Backend registry panel (M6) — "which hermes does a slot spawn?" as a table the operator owns.
//
// Why this exists: on this box "which hermes" is three independent choices that used to be
// frozen at server start:
//   1. which CODE  — the command, plus env such as PYTHONPATH at a source checkout
//                    (the box's default `hermes` is the installed Studio runtime);
//   2. which DATA  — HERMES_HOME: today the box's real ~/.hermes (the default), or any other
//                    directory a row names to keep a slot's data separate;
//   3. which PROFILE — `hermes -p <profile>` inside that home.
// A row is that triple, and the new-slot dialog picks a row. The home is resolved the same way
// the spawn resolves it: the row's own if it names one, otherwise the operator's real ~/.hermes
// (the early-dev isolation guard is gone).
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconClose } from "./Icons";
import { cockpit, type BackendInspect, type BackendInput, type BackendView } from "./state";

const EMPTY: BackendInput = {
  id: "", label: "", kind: "hermes", cmd: "hermes", args: "acp",
  env: "", home: "", profile: "", cwd: "", notes: "",
  defaultMode: "",
  nativePlanSource: "none",
};

function argsToText(args?: string[] | string): string {
  if (Array.isArray(args)) return args.join(" ");
  return args ?? "";
}

function envToText(env?: Record<string, string> | string, keys?: string[]): string {
  if (typeof env === "string") return env;
  if (env && typeof env === "object") {
    return Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n");
  }
  // The list endpoint only echoes the NAMES it injects (values are not sent back), so edit
  // mode shows "KEY=" placeholders the operator can fill in (an untouched line is dropped).
  return (keys ?? []).map((k) => `${k}=`).join("\n");
}

function draftOf(row: BackendView): BackendInput {
  return {
    id: row.id,
    label: row.label,
    kind: row.kind,
    cmd: row.cmd,
    args: argsToText(row.args),
    env: envToText(undefined, row.env),
    home: row.home ?? "",
    profile: row.profile ?? "",
    cwd: row.cwd ?? "",
    defaultMode: row.defaultMode ?? "",
    notes: row.notes ?? "",
    nativePlanSource: row.nativePlanSource ?? "none",
  };
}

/** The single source for the permission picker's real options: only what THIS row advertised at
 *  its last handshake. Never hardcoded ids — a row with no handshake honestly has no options.
 *  Both the row's inline picker and the editor dialog read this, so they cannot drift apart. */
function modesFor(row: BackendView | null): { id: string; name: string }[] {
  const modes = row?.handshake?.modes;
  return (modes?.available ?? []).map((id) => ({ id, name: modes?.names?.[id] ?? id }));
}

function Badge({ tone, children }: { tone: "warn" | "danger" | "dim" | "ok"; children: React.ReactNode }): JSX.Element {
  return <span className={`be-badge be-${tone}`}>{children}</span>;
}

const STATUS_LABEL: Record<string, string> = {
  online: "在线", offline: "不可用", missing: "找不到命令", unchecked: "未检测",
};
const KIND_LABEL: Record<string, string> = { startup: "启动检查", manual: "手动探测", session: "真实会话" };

function statusTone(status?: string): "ok" | "warn" | "danger" | "dim" {
  if (status === "online") return "ok";
  if (status === "offline") return "danger";
  if (status === "missing") return "warn";
  return "dim";
}

/** "刚刚 / 3 分钟前 / 2 小时前 / 4 天前" — a timestamp the operator can act on. */
function ago(ts?: number | null): string {
  if (!ts) return "—";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 45) return "刚刚";
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
  return `${Math.round(s / 86400)} 天前`;
}

/**
 * The row's persisted health. Three things have to be readable at a glance: the status, HOW HARD
 * the check looked (a startup sweep only resolves the command — it does not prove a slot starts),
 * and what to do when it failed (the code alone is a riddle).
 */
function HealthLine({ row }: { row: BackendView }): JSX.Element | null {
  const h = row.health;
  if (!h || !h.at) return null; // never checked
  const depth = h.kind ? KIND_LABEL[h.kind] ?? h.kind : "未知深度";
  return (
    <div className="be-health">
      <Badge tone={statusTone(h.status)}>{STATUS_LABEL[h.status] ?? h.status}</Badge>
      <span className="be-dim">
        上次检查 {ago(h.at)} · {depth}
        {h.latencyMs !== null && h.latencyMs !== undefined ? ` · ${h.latencyMs}ms` : ""}
        {h.lastSuccessAt ? ` · 上次成功 ${ago(h.lastSuccessAt)}` : ""}
      </span>
      {h.errorCode ? <code className="be-code">{h.errorCode}</code> : null}
      {h.errorCode && h.guidance ? <div className="be-guidance">{h.guidance}</div> : null}
    </div>
  );
}

/** What this backend advertised the last time a slot really started from it. */
function HandshakeLine({ row }: { row: BackendView }): JSX.Element | null {
  const hs = row.handshake;
  if (!hs) return null;
  const parts = [
    hs.modes ? `模式 ${hs.modes.available.length}` : null,
    hs.configOptions?.length ? `选项 ${hs.configOptions.length}` : null,
    hs.models ? `模型 ${hs.models.available.length}` : null,
    hs.commands?.length ? `命令 ${hs.commands.length}` : null,
    hs.loadSession === null || hs.loadSession === undefined ? null : `session/load ${hs.loadSession ? "有" : "无"}`,
  ].filter(Boolean) as string[];
  return (
    <div className="be-handshake">
      握手（上次真实会话）：<code>{parts.join(" · ") || "无可用信息"}</code>
      <span className="be-dim"> · {ago(hs.at)}</span>
    </div>
  );
}

/** 重启确认框。明确说清「共用 gateway」——按钮挂在某一行上，但重启的不是那一行。 */
function GatewayConfirmModal({ row, onCancel, onConfirm }: {
  row: BackendView; onCancel: () => void; onConfirm: () => void;
}): JSX.Element {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCancel(); };
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); opener?.focus(); };
  }, [onCancel]);
  return (
    <div className="modal-bg" onClick={onCancel}>
      <div className="modal narrow" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="确认重启 Gateway">
        <div className="modal-head">
          <h3>确认重启 Gateway</h3>
          <button className="icon-btn" onClick={onCancel} aria-label="close"><IconClose size={13} /></button>
        </div>
        <p className="set-hint">
          <b>重启的是所有 Hermes 会话共用的那个 gateway，不是只重启这一行（{row.id}）。</b>
          <br />正在跑的回合会先排空（时长由 gateway 的回合等待预算决定，可能超过 60 秒）后再中断，也可能被立即中断；会话变冷，需要点 resume 恢复。
          <br />回执若显示「已受理、稍后生效」，表示请求已送达，等活跃回合结束即完成，请勿重复点击；该按钮会保持禁用直到刷新页面。取消不会发任何请求。
        </p>
        <div className="row">
          <button ref={cancelRef} className="cancel" onClick={onCancel}>取消</button>
          <button className="go danger" onClick={onConfirm}>确定重启</button>
        </div>
      </div>
    </div>
  );
}

export function BackendsPanel({ authOk }: { authOk: boolean }): JSX.Element {
  const [rows, setRows] = useState<BackendView[]>([]);
  const [draft, setDraft] = useState<BackendInput | null>(null);
  const [editing, setEditing] = useState<string | null>(null); // row id being edited (null = creating)
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [inspect, setInspect] = useState<{ id: string; data: BackendInspect } | null>(null);
  // ---- gateway 重启：按钮只长在 hermes 行上，但重启的是所有 Hermes 会话共用的那个 gateway ----
  // 一次只允许一个重启在飞；状态挂在被点那一行上，不谎报成功。
  const [gwConfirmId, setGwConfirmId] = useState<string | null>(null);
  const [gwBusyId, setGwBusyId] = useState<string | null>(null);
  // A deferred restart is accepted but not finished; keep its button disabled so the
  // "do not click again" receipt cannot be contradicted by a re-enabled button 30s later.
  const [gwDeferredId, setGwDeferredId] = useState<string | null>(null);
  // State updates are async; a same-frame double-click would otherwise read the stale `gwBusyId`
  // from the closure and send two restarts. This ref is the synchronous source of truth.
  const gwBusyRef = useRef<string | null>(null);
  const [gwStatus, setGwStatus] = useState<{
    id: string; phase: "restarting" | "deferred" | "done" | "error"; msg: string; pid: number | null;
  } | null>(null);

  const confirmGatewayRestart = useCallback(async (id: string): Promise<void> => {
    setGwConfirmId(null);
    if (gwBusyRef.current) return; // 双重点击 / 另一行已在跑：不再发第二个请求
    gwBusyRef.current = id;
    setGwBusyId(id);
    setGwStatus({ id, phase: "restarting", msg: "gateway 正在重启，会话会短暂不可用，正在恢复…", pid: null });
    try {
      // 服务端只认 ?backend= 选目标；非 hermes 行拿不到有效目标，所以前端只给 hermes 行开按钮。
      const res = await fetch(`/api/gateway/restart?backend=${encodeURIComponent(id)}`, {
        method: "POST", credentials: "same-origin",
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean; out?: string; pid?: number; code?: string; command?: string; deferred?: boolean;
      };
      if (res.status === 429) {
        setGwStatus({ id, phase: "error", msg: "30 秒内不可重复重启 gateway", pid: null });
        return;
      }
      if (!res.ok || !data.ok) {
        setGwStatus({
          id, phase: "error", pid: null,
          msg: data.out || `重启失败（HTTP ${res.status}）${data.code ? ` · ${data.code}` : ""}`,
        });
        return;
      }
      if (data.deferred) {
        setGwDeferredId(id);
        setGwStatus({
          id, phase: "deferred", pid: null,
          msg: data.out || "已受理：网关会在活跃回合结束后完成切启，无需重复点击。",
        });
        return;
      }
      setGwStatus({
        id, phase: "done", pid: data.pid ?? null,
        msg: data.command === "kickstart"
          ? "已用兜底方式重启：正在跑的回合会立即中断，会话需点 resume 恢复。"
          : "已优雅重启，会话会短暂不可用，正在恢复（可点 resume）。",
      });
    } catch (e) {
      setGwStatus({ id, phase: "error", msg: String((e as Error)?.message ?? e), pid: null });
    } finally {
      gwBusyRef.current = null;
      setGwBusyId(null);
    }
  }, []);

  const confirmRow = gwConfirmId ? rows.find((r) => r.id === gwConfirmId) ?? null : null;

  const load = useCallback(async (): Promise<boolean> => {
    try {
      setRows(await cockpit.loadBackends());
      setErr("");
      return true;
    } catch (e) {
      setErr(`后端列表拉取失败：${String((e as Error).message ?? e)}`);
      return false;
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  // ---- the row editor is a dialog -----------------------------------------------------------
  // It used to be a block appended after the list, so clicking 编辑 on the top row put the form a
  // screen below the fold with nothing on screen saying so (measured: the row at y=165, the form
  // at y=604 in a 577px viewport, no scroll, focus left on <body>). A dialog sits where the
  // operator's attention already is, and its position stops depending on how many rows exist.
  const openerRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  /** Open the editor on a row, on a copy of a row, or on a new row. */
  const openEditor = (row: BackendView | null, preset?: BackendInput, note = "") => {
    // remember what had focus: closing hands it back instead of dumping the operator at the top
    openerRef.current = (document.activeElement as HTMLElement | null) ?? null;
    setErr(""); setMsg(note);
    if (preset) { setEditing(null); setDraft(preset); return; }
    if (row) { setEditing(row.id); setDraft(draftOf(row)); return; }
    setEditing(null); setDraft({ ...EMPTY });
  };

  const closeEditor = () => {
    setDraft(null); setEditing(null);
    const el = openerRef.current;
    openerRef.current = null;
    if (el && document.body.contains(el)) el.focus();
  };

  // While it is open: Escape closes it, the first field takes focus (the keyboard and
  // screen-reader path must land inside the form, not on the page behind it), and the settings
  // scroll container stops scrolling so a wheel over the backdrop cannot drag the list.
  const editorOpen = draft !== null;
  useEffect(() => {
    if (!editorOpen) return;
    const scroller = document.querySelector<HTMLElement>("[data-set-scroll]");
    const prevOverflow = scroller ? scroller.style.overflow : "";
    if (scroller) scroller.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeEditor(); };
    window.addEventListener("keydown", onKey);
    const t = window.setTimeout(() => {
      dialogRef.current?.querySelector<HTMLElement>("input:not([disabled]), select, textarea")?.focus();
    }, 0);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.clearTimeout(t);
      if (scroller) scroller.style.overflow = prevOverflow;
    };
  }, [editorOpen]);


  const field = <K extends keyof BackendInput>(k: K, v: BackendInput[K]) =>
    setDraft((d) => ({ ...(d ?? EMPTY), [k]: v }));

  // The default-permission picker's options are what THIS row's agent advertised the last time it
  // really started — the cached handshake is the only thing that can name a stopped row's modes. A
  // row that has never run a session has no handshake, so the picker honestly offers only 「不指定」
  // (the id is not guessable from the cockpit: it is the agent's own vocabulary).
  const editingRow = editing ? rows.find((r) => r.id === editing) ?? null : null;
  const modeChoices = modesFor(editingRow);
  // A stored pick this agent no longer advertises stays visible (and selected) instead of being
  // silently dropped from the list — the row is where it must be correctable.
  const staleMode = Boolean(draft?.defaultMode) && !modeChoices.some((m) => m.id === draft?.defaultMode);

  /** Build the minimal PATCH for a target row from a full draft, send it, then re-read the row.
   *  Shared by the dialog's 保存 and the row's inline permission picker so both keep the "send only
   *  what changed" shape: a full-body write blanks untouched env values and invalidates the cached
   *  health/handshake. The server PATCH merges onto the existing row, so this is the safe path.
   *  Returns false when nothing changed (no request was sent). */
  const persistDraft = async (payload: BackendInput, targetId: string): Promise<boolean> => {
    const before = rows.find((r) => r.id === targetId);
    const orig = before ? draftOf(before) : null;
    const patch: Record<string, unknown> = {};
    if (orig) {
      for (const [k, v] of Object.entries(payload)) {
        if (k === "id") continue;
        if (String((orig as Record<string, unknown>)[k] ?? "") !== String(v ?? "")) patch[k] = v;
      }
    } else {
      Object.assign(patch, payload);
      delete patch.id; // the id is the key, not a patchable field
    }
    if (!Object.keys(patch).length) return false;
    await cockpit.updateBackend(targetId, patch);
    // The write succeeded, but a UI that says 「已保存」 while showing the OLD value is lying about
    // the state on screen. Only report success after the authoritative re-read lands.
    if (!await load()) throw new Error("已写入，但回读后端列表失败 —— 请刷新确认实际值");
    return true;
  };

  const save = async () => {
    if (!draft) return;
    setBusy("save"); setErr(""); setMsg("");
    try {
      if (editing) {
        const changed = await persistDraft(draft, editing);
        setMsg(changed ? "已保存" : "没有改动");
      } else {
        await cockpit.createBackend(draft);
        setMsg("已创建");
        await load();
      }
      setDraft(null); setEditing(null);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    } finally {
      setBusy("");
    }
  };

  /** Inline default-permission change on a list card: immediate save, no dialog. Disabled while the
   *  editor is open (its draft has its own defaultMode) and while this row's write is in flight. */
  const setRowMode = async (row: BackendView, value: string) => {
    if (editorOpen || busy) return;
    // A stale stored pick is shown so it can be corrected, but is NEVER written back as a new
    // value — only 「不指定」 or a mode this row actually advertised counts as an intentional pick.
    if (value !== "" && !modesFor(row).some((m) => m.id === value)) return;
    if (value === (row.defaultMode ?? "")) return;
    setBusy(`mode:${row.id}`); setErr(""); setMsg("");
    try {
      await persistDraft({ ...draftOf(row), defaultMode: value }, row.id);
      setMsg(`已保存 ${row.id} 的默认权限：只改新会话的默认，不覆盖已选的会话`);
    } catch (e) {
      setErr(`保存 ${row.id} 的默认权限失败：${String((e as Error).message ?? e)}`);
    } finally {
      setBusy("");
    }
  };

  const remove = async (row: BackendView) => {
    if (!window.confirm(`删除后端 ${row.id}？（被会话引用的后端不能删）`)) return;
    setBusy(`del:${row.id}`); setErr(""); setMsg("");
    try {
      await cockpit.deleteBackend(row.id);
      setMsg(`已删除 ${row.id}`);
      if (editing === row.id) { setEditing(null); setDraft(null); }
      await load();
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    } finally {
      setBusy("");
    }
  };

  const probe = async (row: BackendView) => {
    setBusy(`probe:${row.id}`); setErr(""); setMsg("");
    try {
      const data = await cockpit.inspectBackend(row.id);
      setInspect({ id: row.id, data });
      // the server persisted the verdict onto the row: re-read so the row line shows it too
      await load();
    } catch (e) {
      setErr(String((e as Error).message ?? e));
      await load();
    } finally {
      setBusy("");
    }
  };

  return (
    <section className="set-card" id="set-backends" data-setgroup="agent">
      <h3>后端</h3>
      <p className="set-hint">
        一条后端 = <b>用哪个命令</b> · <b>哪套环境变量</b> · <b>哪个主目录</b> · <b>哪套配置</b>。
        新建会话时按行选择，所以每个槽位可以各自隔离。
      </p>

      <div className="be-list">
        {rows.map((row) => (
          <div key={row.id} className="be-row">
            <div className="be-row-main">
              <div className="be-row-title">
                <b>{row.label}</b> <code>{row.id}</code>
                {row.builtin ? <Badge tone="dim">内置</Badge> : null}
                {row.health?.at ? (
                  <Badge tone={statusTone(row.health.status)}>{STATUS_LABEL[row.health.status] ?? row.health.status}</Badge>
                ) : null}
              </div>
              <div className="be-row-sub">
                <code>{row.cmd} {(row.args ?? []).join(" ")}</code>
                {row.profile ? <> · profile <code>{row.profile}</code></> : null}
                {row.home ? <> · home <code>{row.home}</code></> : null}
                {(row.env ?? []).length ? <> · env <code>{(row.env ?? []).join(", ")}</code></> : null}
                {" "}
                {/* Which channel writes this row's plan — the setting that decides whether a new
                    agent gets plan cards without any adapter code. */}
                {row.nativePlanSource === "acp"
                  ? <> · 计划 <code>原生帧</code></>
                  : <> · 计划 <code>studio-plan 工具</code></>}
                {/* Where a NEW session from this row starts, permission-wise. A one-click picker
                    writes only this row's defaultMode through the same patch path as the dialog.
                    Its options are this row's own cached handshake, never hardcoded ids. */}
                {" "}· 默认权限{" "}
                <select
                  className="set-select be-mode-select"
                  value={row.defaultMode ?? ""}
                  disabled={editorOpen || Boolean(busy)}
                  aria-label={`${row.id} 的默认权限（只影响新会话）`}
                  onChange={(e) => void setRowMode(row, e.target.value)}
                >
                  <option value="">不指定</option>
                  {modesFor(row).map((m) => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))}
                  {row.defaultMode && !modesFor(row).some((m) => m.id === row.defaultMode)
                    ? <option value={row.defaultMode}>{row.defaultMode}（不在缓存档位里）</option>
                    : null}
                </select>
                {busy === `mode:${row.id}` ? <span className="be-dim"> 保存中…</span> : null}
              </div>
              {row.notes ? <div className="be-row-note">{row.notes}</div> : null}
              {(row.warnings ?? []).map((w, i) => <div key={i} className="hint-warn">{w}</div>)}
              <HealthLine row={row} />
              <HandshakeLine row={row} />
              {gwStatus?.id === row.id ? (
                <span data-testid="gateway-restart-status" className={`gw-status ${gwStatus.phase}`}>
                  {gwStatus.msg}{gwStatus.pid ? `（新 PID ${gwStatus.pid}）` : ""}
                </span>
              ) : null}
            </div>
            <div className="be-row-actions">
              {row.kind === "hermes" ? (
                <button
                  type="button"
                  data-testid="gateway-restart"
                  className="set-mini danger"
                  disabled={!authOk || Boolean(gwBusyId) || gwDeferredId === row.id}
                  title={authOk ? "重启所有 Hermes 会话共用的 gateway（需二次确认，不是只重启这一行）" : "请先登录"}
                  aria-label={`重启所有 Hermes 会话共用的 gateway（后端 ${row.id}，需二次确认）`}
                  onClick={() => { setGwStatus(null); setGwDeferredId(null); setGwConfirmId(row.id); }}
                >
                  {gwDeferredId === row.id ? "已受理 · 等待生效" : gwBusyId === row.id ? "重启中…" : "重启 gateway"}
                </button>
              ) : null}
              <button className="set-mini" onClick={() => void probe(row)} disabled={busy === `probe:${row.id}`}>
                {busy === `probe:${row.id}` ? "探测中…" : "探测"}
              </button>
              <button className="set-mini" onClick={() => openEditor(row)}>
                编辑
              </button>
              <button
                className="set-mini"
                onClick={() =>
                  openEditor(
                    null,
                    { ...draftOf(row), id: `${row.id}-copy`, label: `${row.label} copy` },
                    "复制为新行：确认 id 后保存",
                  )
                }
              >
                复制
              </button>
              <button className="set-mini" onClick={() => void remove(row)} disabled={busy === `del:${row.id}`}>
                删除
              </button>
            </div>
          </div>
        ))}
        {!rows.length ? <p className="set-hint">还没有后端行。</p> : null}
      </div>

      {inspect ? (
        <div className="be-inspect">
          <div className="be-inspect-head">
            <b>探测结果：{inspect.id}</b>
            <button className="set-mini" onClick={() => setInspect(null)}>收起</button>
          </div>
          <ul>
            <li>
              判定: <Badge tone={statusTone(inspect.data.status)}>{STATUS_LABEL[inspect.data.status] ?? inspect.data.status}</Badge>
              {inspect.data.errorCode ? <> <code className="be-code">{inspect.data.errorCode}</code></> : null}
              <span className="be-dim"> · 用时 {inspect.data.latencyMs}ms</span>
              {inspect.data.guidance ? <div className="be-guidance">{inspect.data.guidance}</div> : null}
            </li>
            <li>命令: <code>{inspect.data.cmd}</code>{inspect.data.resolved ? <> → <code>{inspect.data.resolved}</code></> : <> <span className="be-danger">找不到</span></>}</li>
            <li>argv: <code>{(inspect.data.args ?? []).join(" ")}</code>{inspect.data.profile ? <>（profile <code>{inspect.data.profile}</code>）</> : null}</li>
            <li>版本: <code>{inspect.data.version ?? "—"}</code></li>
            <li>
              代码树（它真正加载的那份）: <code>{inspect.data.installDir ?? "—"}</code>
            </li>
            <li>
              home: <code>{inspect.data.home ?? "—"}</code>
              {inspect.data.homeExists
                ? <>（存在，{inspect.data.homeEntries} 项{inspect.data.stateDb ? `，state.db ${(inspect.data.stateDb.bytes / 1024).toFixed(0)}KB` : "，无 state.db"}）</>
                : <>（<span className="be-danger">不存在</span>，首次启动会创建）</>}
            </li>
            {inspect.data.acpCheck ? (
              <li>
                acp --check: {inspect.data.acpCheck.ok ? "OK" : <span className="be-danger">失败</span>}
                {" "}<span className="be-dim">（过了也不代表能起会话：检查在适配器的 server 模块导入之前就返回了）</span>
                <div className="be-inspect-out">{inspect.data.acpCheck.output}</div>
              </li>
            ) : null}
            {inspect.data.error ? <li className="be-danger">{inspect.data.error}</li> : null}
            {(inspect.data.warnings ?? []).map((w, i) => <li key={i} className="hint-warn">{w}</li>)}
          </ul>
        </div>
      ) : null}
      <div className="row">
        <button className="set-mini" onClick={() => openEditor(null)}>新建后端</button>
        <button className="set-mini" onClick={() => void load()}>刷新</button>
      </div>

      {msg ? <span className="set-toast">{msg}</span> : null}
      {!draft && err ? <div className="set-err" role="alert">{err}</div> : null}

      {/* The row editor, portalled to body so no ancestor transform or overflow can clip it. */}
      {draft
        ? createPortal(
            <div
              className="be-backdrop"
              onMouseDown={(e) => { if (e.target === e.currentTarget) closeEditor(); }}
            >
              <div
                className="be-modal"
                role="dialog"
                aria-modal="true"
                ref={dialogRef}
                aria-label={editing ? `编辑后端 ${draft.label || editing}` : "新建后端"}
              >
                <div className="be-modal-head">
                  <b>{editing ? "编辑后端" : "新建后端"}</b>
                  {editing ? <code>{editing}</code> : null}
                  <button className="set-mini be-modal-x" onClick={closeEditor} aria-label="关闭">✕</button>
                </div>
                <div className="be-modal-body">
                  <div className="set-row">
                    <label>id</label>
                    <input
                      className="set-input" value={draft.id ?? ""} spellCheck={false}
                      disabled={Boolean(editing)} placeholder="hermes-fork"
                      onChange={(e) => field("id", e.target.value.trim())}
                    />
                  </div>
                  <div className="set-row">
                    <label>名称</label>
                    <input className="set-input" value={draft.label ?? ""} onChange={(e) => field("label", e.target.value)} placeholder="Hermes（源码树）" />
                  </div>
                  <div className="set-row">
                    <label>类型</label>
                    <select className="set-select" value={draft.kind ?? "hermes"} onChange={(e) => field("kind", e.target.value)}>
                      <option value="hermes">hermes（ACP + home 隔离）</option>
                      <option value="qoder">qoder</option>
                      <option value="mock">mock（QA）</option>
                    </select>
                  </div>
                  {(draft.kind ?? "hermes") === "hermes" ? (
                    <p className="set-hint be-kind-help">
                      hermes 行的四件事：<b>命令</b> 填 <code>hermes</code>，或指向某份源码树的启动器
                      （如 <code>~/.local/bin/hermes-dev</code>）；<b>HERMES_HOME</b> 是这一行读写的
                      <code>~/.hermes</code> 目录 —— <b>留空就用默认的 <code>~/.hermes</code></b>
                      （也就是你现在这个 hermes 的数据目录：共用它会共用会话列表、记忆和 cron）；
                      想让某个槽位用干净的数据，就填一个别的目录；<b>profile</b> 以 <code>-p</code> 传给命令；
                      <b>额外环境</b> 里放 <code>PYTHONPATH</code> 就能让这一行跑那份源码树。
                    </p>
                  ) : null}
                  <div className="set-row">
                    <label>计划来源</label>
                    <select
                      className="set-select"
                      value={draft.nativePlanSource ?? "none"}
                      onChange={(e) => field("nativePlanSource", e.target.value)}
                    >
                      <option value="none">注入 studio-plan 计划工具（推荐）</option>
                      <option value="acp">agent 自己发计划帧（原生 ACP）</option>
                    </select>
                  </div>
                  <p className="set-hint be-kind-help">
                    计划卡的数据由谁写：<b>计划工具</b> 会在握手时给 agent 注入 <code>studio-plan</code>
                    （<code>update_plan</code>/<code>read_plan</code>），工具写的计划存在座舱里、重启不丢，
                    新 agent 不用改一行代码就有计划卡 —— 所有后端默认走这条。<b>原生</b> 是逃生口：只有
                    在这个 agent 自己发的 ACP <code>plan</code> 帧比座舱对象更可信时才选它，选了之后
                    该会话的帧才会被渲染（否则帧一律丢弃）。
                    两者不会打架：MCP 驱动的会话里原生帧整条被丢弃，卡片只由工具写。
                  </p>
                  <div className="set-row">
                    <label>命令</label>
                    <input className="set-input" value={draft.cmd ?? ""} spellCheck={false} onChange={(e) => field("cmd", e.target.value)} placeholder="hermes 或 /path/to/hermes-dev" />
                  </div>
                  <div className="set-row">
                    <label>参数</label>
                    <input className="set-input" value={argsToText(draft.args)} spellCheck={false} onChange={(e) => field("args", e.target.value)} placeholder="acp" />
                  </div>
                  <div className="set-row">
                    <label>HERMES_HOME</label>
                    <input className="set-input" value={draft.home ?? ""} spellCheck={false} onChange={(e) => field("home", e.target.value)} placeholder="留空 = 默认 ~/.hermes" />
                  </div>
                  <div className="set-row">
                    <label>profile</label>
                    <input className="set-input" value={draft.profile ?? ""} spellCheck={false} onChange={(e) => field("profile", e.target.value)} placeholder="留空 = 该 home 的默认 profile" />
                  </div>
                  <div className="set-row">
                    <label>额外环境</label>
                    <textarea
                      className="set-textarea" value={typeof draft.env === "string" ? draft.env : ""} spellCheck={false}
                      placeholder={"每行 KEY=VALUE，例如\nPYTHONPATH=/srv/app/lib"}
                      onChange={(e) => field("env", e.target.value)}
                    />
                  </div>
                  <div className="set-row">
                    <label>默认工作目录</label>
                    <input className="set-input" value={draft.cwd ?? ""} spellCheck={false} onChange={(e) => field("cwd", e.target.value)} placeholder="留空 = 新建会话时再选" />
                  </div>
                  <div className="set-row">
                    <label>默认权限</label>
                    <select
                      className="set-select"
                      value={draft.defaultMode ?? ""}
                      onChange={(e) => field("defaultMode", e.target.value)}
                    >
                      <option value="">不指定（用 agent 自己的默认）</option>
                      {modeChoices.map((m) => (
                        <option key={m.id} value={m.id}>{m.name}</option>
                      ))}
                      {staleMode ? (
                        <option value={draft.defaultMode ?? ""}>{draft.defaultMode}（不在缓存档位里）</option>
                      ) : null}
                    </select>
                  </div>
                  <p className="set-hint be-kind-help">
                    新建会话时按这里选中，第一句话就已经按它来；会话里随时能改，
                    <b>恢复旧会话不会被它覆盖</b>（那是你在那段会话里的选择）。档位来自这个后端上次的握手：
                    {modeChoices.length
                      ? <> 现在是 {modeChoices.map((m) => m.name).join(" / ")}。</>
                      : <> 这个行还没起过会话，所以只有「不指定」——新建一个会话（不用发消息）握手一次就有了。</>}
                  </p>
                  <div className="set-row">
                    <label>备注</label>
                    <input className="set-input" value={draft.notes ?? ""} onChange={(e) => field("notes", e.target.value)} />
                  </div>
                </div>
                <div className="be-modal-foot">
                  {err ? <span className="set-err be-modal-err" role="alert">{err}</span> : null}
                  <button className="set-mini" onClick={closeEditor} disabled={busy === "save"}>取消</button>
                  <button
                    className="set-save"
                    onClick={() => void save()}
                    disabled={busy === "save" || !(draft.id || "").trim()}
                  >
                    {busy === "save" ? "保存中…" : editing ? "保存" : "创建"}
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}

      {confirmRow
        ? createPortal(
            <GatewayConfirmModal
              row={confirmRow}
              onCancel={() => setGwConfirmId(null)}
              onConfirm={() => void confirmGatewayRestart(confirmRow.id)}
            />,
            document.body,
          )
        : null}
    </section>
  );
}

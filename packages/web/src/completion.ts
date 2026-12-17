/**
 * #133 — a 完成回推 as data.
 *
 * The server sends the receipt inside the user row's payload (`payload.completion`): who answered,
 * how the wait ended, how long it took, the caller's 完成判据, and the answer itself. The page draws
 * a folding card from it.
 *
 * Everything here is defensive on purpose: rows written before this release have no `completion`,
 * and a payload from a NEWER server may carry fields (or shapes) this build does not know. A
 * receipt we cannot read falls back to the plain text bubble the operator has always seen — a
 * half-drawn card (or a card with no body) would be worse than no card at all.
 */

export type CompletionStatus = "done" | "failed" | "cancelled" | "timeout" | "neutral" | "not_delivered";

/** #151 — who stopped the turn. Mirrors the server's `TerminatedBy`. */
export type TerminatedBy = { kind: "user" } | { kind: "session"; id: string; title: string | null };
export interface TerminationInfo {
  by: TerminatedBy;
  /** The full prompt text sent to the waiting session — the only place the 「不要重新发起…」 line
   *  lives; the card shows it only when expanded. */
  prompt: string;
}

export interface CompletionReceipt {
  source: string;
  sourceTitle: string | null;
  status: CompletionStatus;
  durationMs: number | null;
  doneWhen: string | null;
  body: string;
  bodyChars: number;
  truncated: boolean;
  /** A merged batch: one row per job, each folding on its own. */
  items?: CompletionReceipt[];
  /** #151: a 终止回推 — the turn was stopped by the operator or another session. */
  termination?: TerminationInfo;
}

const STATUSES: ReadonlySet<string> = new Set<CompletionStatus>([
  "done", "failed", "cancelled", "timeout", "neutral", "not_delivered",
]);

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function parseTermination(raw: unknown): TerminationInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Record<string, unknown>;
  const prompt = str(t.prompt);
  const byRaw = t.by as Record<string, unknown> | null;
  if (!prompt || !byRaw || typeof byRaw !== "object") return null;
  if (byRaw.kind === "user") return { by: { kind: "user" }, prompt };
  if (byRaw.kind === "session") {
    const id = str(byRaw.id);
    if (!id) return null;
    return { by: { kind: "session", id, title: str(byRaw.title) || null }, prompt };
  }
  return null;
}

function one(raw: unknown, depth = 0): CompletionReceipt | null {
  if (!raw || typeof raw !== "object" || depth > 2) return null;
  const r = raw as Record<string, unknown>;
  const source = str(r.source);
  const status = str(r.status);
  if (!source || !STATUSES.has(status)) return null;
  const body = str(r.body);
  const items = Array.isArray(r.items)
    ? r.items.map((x) => one(x, depth + 1)).filter((x): x is CompletionReceipt => Boolean(x))
    : [];
  const termination = parseTermination(r.termination);
  // A single receipt with no body AND no rows to show is not worth a card: the operator would have
  // to expand it to learn nothing. Old/empty notices stay plain text. A termination receipt is the
  // exception: its one row IS the card, and the raw prompt lives behind the expand.
  if (!body && !items.length && !termination) return null;
  return {
    source,
    sourceTitle: str(r.sourceTitle) || null,
    status: status as CompletionStatus,
    durationMs: num(r.durationMs),
    doneWhen: str(r.doneWhen) || null,
    body,
    bodyChars: num(r.bodyChars) ?? body.length,
    truncated: r.truncated === true,
    ...(items.length ? { items } : {}),
    ...(termination ? { termination } : {}),
  };
}

/** The receipt in `payload.completion`, or null when this row is not one (or not readable). */
export function completionOf(raw: unknown): CompletionReceipt | null {
  return one(raw);
}

const STATUS_TEXT: Record<CompletionStatus, string> = {
  done: "跑完了",
  failed: "这一轮失败了",
  cancelled: "被取消了",
  timeout: "停止等待了",
  neutral: "还在跑（中性回执）",
  not_delivered: "没送进去",
};

export function completionStatusText(c: CompletionReceipt): string {
  return STATUS_TEXT[c.status] ?? c.status;
}

export function completionSeconds(c: CompletionReceipt): string {
  if (c.durationMs == null) return "";
  return `${Math.max(1, Math.round(c.durationMs / 1000))} 秒`;
}

/** The 5-line fold is decided by RAW lines, never by rendered height: font size and viewport width
 *  must not change whether a card is collapsible. Five lines or fewer are shown whole, with no
 *  button at all. */
export function completionFold(body: string): { canFold: boolean; lineCount: number; preview: string } {
  const lines = body.split("\n");
  const canFold = lines.length > 5;
  return { canFold, lineCount: lines.length, preview: canFold ? lines.slice(0, 5).join("\n") : body };
}

/** The small line ABOVE the bubble. The answered session's title belongs here, inside 「」, never
 *  inside the card. Note the exact separator the operator approved: a space-dot-space after
 *  「完成回推」, then a dot with NO space before it after the closing 」. */
export function completionSourceLine(c: CompletionReceipt): string {
  const who = c.sourceTitle || c.source;
  const secs = completionSeconds(c);
  return `来自「${who}」· ${completionStatusText(c)}${secs ? ` · ${secs}` : ""}`;
}

export function completionRoleLine(c: CompletionReceipt): string {
  return `完成回推 · ${completionSourceLine(c)}`;
}

/** #151 — the ONE line of the 终止回推 card (same shape as a 后台任务完成 row):
 *    `终止回推 · 来自「<目标会话>」· 被用户终止了 · 23 秒`
 *    `终止回推 · 来自「<目标会话>」· 被会话「小二」终止了 · 23 秒`
 *  No 「未跑完」, no 「不要重新发起」 here — that sentence belongs to the raw prompt only. */
export function terminationLine(c: CompletionReceipt): string {
  const t = c.termination;
  const who = !t || t.by.kind === "user" ? "被用户终止了" : `被会话「${t.by.title || t.by.id}」终止了`;
  const secs = completionSeconds(c);
  return `终止回推 · 来自「${c.sourceTitle || c.source}」· ${who}${secs ? ` · ${secs}` : ""}`;
}

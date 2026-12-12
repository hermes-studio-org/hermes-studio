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
}

const STATUSES: ReadonlySet<string> = new Set<CompletionStatus>([
  "done", "failed", "cancelled", "timeout", "neutral", "not_delivered",
]);

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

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
  // A single receipt with no body AND no rows to show is not worth a card: the operator would have
  // to expand it to learn nothing. Old/empty notices stay plain text.
  if (!body && !items.length) return null;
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

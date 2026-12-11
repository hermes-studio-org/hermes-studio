/**
 * ACP errors put the actionable text in the JSON-RPC error's `data`, while `message` stays the
 * protocol title ("Invalid params" / "Internal error"). Hermes does exactly that for a rejected
 * model switch — `RequestError.invalid_params({"details": str(exc)})`, where `details` is the
 * sentence that says WHY (`was not found in this provider's model listing. Similar models: …`)
 * — and the SDK preserves it (`new RequestError(code, message, data)`, jsonrpc.js).
 *
 * Stringifying `.message` alone (what this server used to do) therefore threw the diagnosis away
 * and left the operator with four useless words: measured on the live cockpit, a model that could
 * not be switched reported `model switch failed: Invalid params` and nothing else (track §61).
 * Every boundary that reports an agent-side failure goes through here instead.
 *
 * When all `.message` holds is a protocol title, the details ARE the error and are returned
 * alone — "Invalid params: Model `x` was not found …" leads with noise the operator cannot act
 * on. A message with content of its own keeps the title out front so the two stay distinguishable.
 */
const PROTOCOL_TITLES = new Set([
  "parse error",
  "invalid request",
  "method not found",
  "invalid params",
  "internal error",
  "request cancelled",
  "authentication required",
  "resource not found",
]);

export function describeAcpError(e: unknown): string {
  const message = String((e as { message?: unknown })?.message ?? e);
  const details = acpErrorDetails((e as { data?: unknown })?.data);
  if (!details || details === message || message.includes(details)) return message;
  return PROTOCOL_TITLES.has(message.trim().toLowerCase()) ? details : `${message}: ${details}`;
}

/**
 * issue #132: the SAME failure, in words an operator can act on.
 *
 * A refused concurrent write used to reach the page as the bare token `revision_conflict` — a
 * protocol detail with no verb in it, printed in red over a session that was working fine.
 * `describeAcpError` keeps that token intact for callers that must branch on it; this is the
 * display layer, and it only rewrites the cases where the raw text is unactionable.
 */
const ACP_ERROR_HINTS: Array<[RegExp, string]> = [
  [
    /revision_conflict|stale_generation/i,
    "这次修改没落上：同一时刻会话状态被另一处写入改动了（版本号对不上）。会话本身没坏，重试一次即可",
  ],
  [
    /session_busy|already running/i,
    "会话正在跑一轮，控制类修改被拒；等这一轮结束再试",
  ],
];

export function explainAcpError(e: unknown): string {
  const raw = describeAcpError(e);
  for (const [re, hint] of ACP_ERROR_HINTS) if (re.test(raw)) return `${hint}（${raw}）`;
  return raw;
}

/** The human sentence inside a JSON-RPC error `data` payload, or "" when there is none we trust
 *  to be short and readable (an arbitrary object would drown the banner in JSON). */
function acpErrorDetails(data: unknown): string {
  if (typeof data === "string") return data.trim();
  if (typeof data !== "object" || data === null) return "";
  const rec = data as Record<string, unknown>;
  for (const key of ["details", "detail", "error", "message"]) {
    const v = rec[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

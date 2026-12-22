/**
 * #133 — the body of a 完成回推.
 *
 * A receipt used to carry only an id and a duration ("正文不在这里"), which made the whole
 * `--reply-on-done` channel useless on a phone: the caller had to be able to run the cockpit CLI to
 * learn anything. These are the three pure pieces of "carry the answer instead": how much, whose
 * words, and how the cut is announced. Kept out of session-manager so they can be asserted without
 * spawning an agent.
 */

/** #164 R2: `turn_replies.body` is both the frozen body and the fingerprint of what was actually
 *  attached. Same non-empty text (trimmed) means the next fallback delivery must not repeat it. */
export function sameDeliveredBody(previous: string | null | undefined, next: string): boolean {
  const prev = String(previous ?? "").trim();
  const cur = String(next ?? "").trim();
  return prev.length > 0 && prev === cur;
}

/** #164 R4: conservative conclusion-frame gate for fallback receipts. ACP gives no semantic
 *  "this is the final answer" bit; the one protocol-level conclusion signal we have is a turn that
 *  ended normally (`stopReason === "end_turn"`). Anything else (unknown/missing stop reason, or a
 *  forced stop) must not quote the last agent fragment as the result. */
export function isFallbackConclusion(stopReason: string | null | undefined): boolean {
  return stopReason === "end_turn";
}

/** Default cap on the body, in characters. 5000 chars ≈ 2–3k tokens: enough to judge, cheap enough
 *  to wake a session with. A 50k-char paste would add ~20k tokens to every wake of the caller. */
export const REPLY_BODY_DEFAULT_MAX = 5000;

/** The fork admits 6000 chars of `studio_context`; the notice text (headline + body) must fit. */
export const REPLY_NOTE_BUDGET = 5600;

export function replyBodyMax(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.HERMES_STUDIO_REPLY_BODY_MAX ?? "");
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : REPLY_BODY_DEFAULT_MAX;
}

/**
 * Text of a text-only block. Both shapes occur in the wild: a folded array
 * (`[{type:"text",text}]`) and the single object the current agent writes
 * (`{type:"text",text}`). Thinking/tool/usage rows, and objects with no `type`, contribute
 * nothing — counting those would put the agent's private scratch in the caller's receipt.
 */
function blockText(b: unknown): string {
  if (!b || typeof b !== "object") return "";
  const r = b as { type?: unknown; text?: unknown };
  return r.type === "text" && typeof r.text === "string" ? r.text : "";
}

/** Text out of a stored agent payload — text blocks only, never tool/thought/usage rows. */
export function payloadText(p: Record<string, unknown> | null): string {
  if (!p) return "";
  const content = p.content;
  const direct = blockText(p);
  const folded = Array.isArray(content)
    ? content.map(blockText).join("")
    : blockText(content);
  return (direct || folded).trim();
}

/** The title a completion card shows: the TARGET's title, never the dispatch origin's. */
export function receiptSourceTitle(title: string | null | undefined, fallback: string): string {
  return typeof title === "string" && title.trim() ? title.trim() : fallback;
}

/** Cut to the cap, and say so. `bodyChars` is the ORIGINAL length — the caller decides whether to
 *  go read the rest; a truncated body that hides its own size reads as a complete answer. */
export function clipBody(text: string, max: number): { body: string; bodyChars: number; truncated: boolean } {
  const bodyChars = text.length;
  const cap = Math.max(0, Math.floor(max));
  if (bodyChars <= cap) return { body: text, bodyChars, truncated: false };
  return { body: text.slice(0, cap), bodyChars, truncated: true };
}

/** The tail that tells the reader the body was cut (and where the rest is). */
export function truncationTail(target: string, bodyChars: number): string {
  return `\n\n…（已截断，共 ${bodyChars} 字，用 session messages ${target} 看全文）`;
}

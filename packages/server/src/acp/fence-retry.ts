/**
 * issue #132 — retrying a write the agent refused on a FENCE, and only that.
 *
 * Hermes 1.0 owns each session's state and fences every mutation with a revision
 * (`session/set_model`, `session/set_mode`, `session/set_config_option` are all CAS writes:
 * the caller's `expected_revision` must equal the runtime's `runtime_revision`, else the
 * runtime answers `revision_conflict`). A new session has TWO legitimate writers in the first
 * second: the server (backend row's `default_mode`, the replayed start-dialog model, the
 * remembered context window) and the page (the model the operator picked before `ready`).
 * Neither is wrong; they simply interleave. Measured on dev: 4 of 5 creations lost one write
 * this way, and the page showed a bare `revision_conflict`.
 *
 * A fence refusal is retryable by definition — the state moved, re-read it and write again.
 * `session_busy` / a running turn are NOT: the write is refused because a turn owns the floor,
 * and retrying would only burn the same refusal. So the predicate here is narrow on purpose.
 */
import { describeAcpError } from "./errors.js";

/** Refusals that mean "someone else's write won the race — try again with the new revision". */
const FENCE_REFUSAL = /revision_conflict|stale_generation/i;
/** Refusals that mean "a turn owns the session right now" — waiting is the caller's decision. */
const BUSY_REFUSAL = /session_busy|already running|turn in flight|unknown_execution/i;

export function isRetryableFenceError(e: unknown): boolean {
  if (e === null || e === undefined) return false;
  const text = describeAcpError(e);
  if (!text || BUSY_REFUSAL.test(text)) return false;
  return FENCE_REFUSAL.test(text);
}

export interface FenceRetryOptions {
  /** Total tries, including the first. Default 3. */
  attempts?: number;
  /** First backoff in ms; the n-th retry waits `baseDelayMs * n`. Default 120. */
  baseDelayMs?: number;
  /** Injectable for tests — never sleep for real in an assertion. */
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, err: unknown) => void;
}

/** Run `fn`, retrying ONLY fence refusals. Anything else — including busy — propagates at once. */
export async function withFenceRetry<T>(fn: () => Promise<T>, opts: FenceRetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, Math.floor(opts.attempts ?? 3));
  const base = Math.max(0, opts.baseDelayMs ?? 120);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref?.(); }));
  let last: unknown = null;
  for (let i = 0; i < attempts; i += 1) {
    if (i > 0) await sleep(base * i);
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i === attempts - 1 || !isRetryableFenceError(e)) throw e;
      opts.onRetry?.(i + 1, e);
    }
  }
  throw last;
}

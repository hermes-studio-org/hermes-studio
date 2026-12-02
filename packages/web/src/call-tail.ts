// #129 — the trailing fragment of a streamed reply, and WHEN it may be spoken.
//
// Why a module: `CallMode` used to decide this inline, from the raw `busy` flag, on every frame.
// A foreign turn (admitted by the gateway owner: background wake, cron, another surface) has
// `busy === false` for its whole life, so the old `if (!busy && tail) queue(tail)` fired on every
// streaming delta and read the *cumulative prefix* back to the operator six times. The decision is
// pure arithmetic over (key, tail, runningNow), so it lives here and the QA sweep can drive the
// exact issue REPLY through it without a server, a browser or a TTS stub.
//
// The three rules, in one place:
//   1. runningNow is `busyNow(active)`, NOT the raw `busy` mirror — foreign turns count as running.
//   2. Flush on the true→false running edge, or after the tail stops growing for ~300 ms while not
//      running (the fallback for a foreign turn whose `running` frame we never observed). Never on
//      a plain streaming delta.
//   3. A flush only ever hands the speaker the part of the tail it has not already been handed
//      (`tail.slice(spoken.length)` when the new tail extends the old one). The cursor resets when
//      the agent message key changes.

/** The incremental cursor for ONE reply's trailing fragment. Keep this in a ref in CallMode. */
export interface TailCursor {
  /** agentKey the cursor belongs to. Empty = no reply seen yet. */
  key: string;
  /** The tail prefix already handed to the speaker. Never re-sent for this key. */
  spoken: string;
  /** Have we observed a running frame since this reply started? (true→false edge detector) */
  sawRunning: boolean;
}

export const freshTailCursor = (): TailCursor => ({ key: "", spoken: "", sawRunning: false });

export interface TailFrame {
  key: string;
  /** The current held tail (the text after the last sentence boundary). */
  tail: string;
  /** `busyNow(active)` — includes foreignBusy and status === "running". */
  runningNow: boolean;
}

export interface TailDecision {
  /** Text to hand the speaker this frame. "" = say nothing. */
  delta: string;
  /** Store this back into the ref. */
  cursor: TailCursor;
  /** True when a flush actually happened (caller cancels its silence timer). */
  flushed: boolean;
}

/**
 * Hand a tail to the speaker — but only the increment.
 *
 * If the new tail grows out of what was already spoken, only the new suffix is sent; a rewritten
 * tail (not an extension) is sent whole, since none of it can be assumed to have been heard.
 * Changing key starts a new cursor: the old key's tail is settled elsewhere (the #60 owed-fragment
 * branch) and must not be carried into the new answer.
 */
export function flushTail(prev: TailCursor, key: string, tail: string): TailDecision {
  if (key !== prev.key) {
    return { delta: tail, cursor: { key, spoken: tail, sawRunning: false }, flushed: Boolean(tail) };
  }
  const delta = tail.startsWith(prev.spoken) ? tail.slice(prev.spoken.length) : tail;
  return { delta, cursor: { ...prev, spoken: tail }, flushed: Boolean(delta) };
}

/**
 * One render frame of the tail state machine. Call this on every effect run that sees a new
 * (agentText, agentKey, runningNow) triple, BEFORE deciding whether to arm the silence timer.
 *
 * A running frame only records `sawRunning`. Only the falling edge flushes here; a turn that was
 * never observed running is left to the caller's ~300 ms silence timer, which checks "not running"
 * again before calling `flushTail`. That split is what stops a streaming delta from ever speaking.
 */
export function tailFrame(prev: TailCursor, frame: TailFrame): TailDecision {
  const { key, tail, runningNow } = frame;
  if (key !== prev.key) {
    // New reply: drop the old key's cursor. Inherit `runningNow` so a turn we dial into mid-flight
    // still gets its falling edge later.
    return { delta: "", cursor: { key, spoken: "", sawRunning: runningNow }, flushed: false };
  }
  if (runningNow) return { delta: "", cursor: { ...prev, sawRunning: true }, flushed: false };
  if (prev.sawRunning && tail) {
    const d = flushTail(prev, key, tail);
    return { delta: d.delta, cursor: { ...d.cursor, sawRunning: false }, flushed: d.flushed };
  }
  // Not running, but no edge to consume (foreign turn whose running frame we never saw, or an edge
  // already flushed): the silence timer owns this. Do not speak on a delta.
  return { delta: "", cursor: { ...prev, sawRunning: false }, flushed: false };
}

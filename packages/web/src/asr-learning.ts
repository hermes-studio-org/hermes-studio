// Explicit voice learning: turn a finished transcript plus the text that was already in the box
// into the *corrected segment* worth learning from. Pure function so the QA sweep can pin the
// boundary cases without a browser or a recogniser.
//
// `prefix` is the text that sat in the composer BEFORE dictation (plus a trailing space). Only the
// dictated segment should be diffed against the ASR original. Two rules matter:
//
//   * A NON-EMPTY prefix that the final text no longer starts with means the operator rewrote the
//     OPENING words. Diffing the whole sentence then treats the pre-typed beginning as a correction
//     and poisons the hotword pool. In that case we learn NOTHING — never fall back to the whole text.
//   * An EMPTY prefix means the whole message WAS dictated, so the whole (trimmed) text is the
//     candidate — that is the normal path and must keep working.
//
// Returns null when there is nothing to learn (mismatch, empty result, or unchanged text).

export function asrCorrection(final: string, original: string, prefix: string): string | null {
  let corrected: string;
  if (prefix) {
    if (!final.startsWith(prefix)) return null;
    corrected = final.slice(prefix.length).trim();
  } else {
    corrected = final.trim();
  }
  if (!corrected || corrected === original) return null;
  return corrected;
}

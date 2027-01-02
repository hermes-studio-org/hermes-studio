/** Studio tips shown beside the turn's progress line once a turn has waited long enough.
 *
 *  The tips are intentionally short, and every one names a feature the operator can use from
 *  the composer today. The rotation is a pure function of elapsed time so a browser sweep can
 *  assert the boundaries without sleeping through them (same reason turn-state.ts takes `now`).
 */
export interface TurnTip {
  id: string;
  text: string;
}

/** First tip waits until the turn has lasted a few seconds: quick replies must not flash a tip. */
export const TIP_FIRST_AFTER_MS = 4_000;
/** One tip is readable in a glance; rotate slowly so it does not pull the eye from the status. */
export const TIP_ROTATE_MS = 15_000;

export function turnTips(opts: { hasSkills: boolean; narrow: boolean; modKey: string }): TurnTip[] {
  const tips: TurnTip[] = [
    { id: "slash", text: "Type / to open commands and skills" },
    { id: "handoff", text: "Type @ to hand a message to another session" },
    { id: "queue", text: "Enter queues a follow-up while the agent works" },
    {
      id: "steer",
      text: opts.narrow
        ? "Use ↑ on a queued row to steer the running turn"
        : `Press ${opts.modKey}Enter to steer the running turn`,
    },
    { id: "attach", text: "Press + to attach an image or a text file" },
    { id: "newline", text: "Shift+Enter adds a new line" },
    { id: "tool", text: "Click a tool row to expand its arguments and output" },
    { id: "stop", text: "Use the stop button to cancel a running turn" },
    { id: "escape", text: "Esc closes an open menu" },
  ];
  if (opts.hasSkills) {
    tips.push(
      { id: "star", text: "The star button picks skills for this message" },
      { id: "chips", text: "Click × on a skill chip to remove it" },
    );
  }
  return tips;
}

/** Index into the pool for a turn of `elapsedMs`; null until the first tip is due. */
export function turnTipIndex(elapsedMs: number, count: number, startOffset = 0): number | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs < TIP_FIRST_AFTER_MS || count <= 0) return null;
  return (startOffset + Math.floor((elapsedMs - TIP_FIRST_AFTER_MS) / TIP_ROTATE_MS)) % count;
}

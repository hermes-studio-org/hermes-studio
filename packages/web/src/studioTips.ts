/**
 * Studio tip registry — the one file to edit when a release adds a feature worth teaching.
 *
 * The waiting line (处理中 / 收尾中) rotates through these once a turn has waited a few seconds.
 * Rules for adding an entry:
 *   - short, imperative, and names an affordance the operator can see in Studio right now;
 *   - no jokes, marketing, or "AI is thinking" filler (see agent-ui-copy skill);
 *   - if the affordance is conditional, gate it in `when` instead of hiding the text elsewhere;
 *   - one entry per idea; keep ids stable (QA and browser sweeps key off them);
 *   - run `npm run turn-pulse` and `scripts/qa/turn-line-sweep.mjs` after editing.
 *
 * Cadence is deliberately slow: first tip at 4s, then one every 15s. Starting tip is offset by
 * the turn's send minute so successive long turns do not always open with the same line.
 */
export type TipArea = "composer" | "voice" | "session" | "plan" | "approval" | "context";

export interface StudioTipContext {
  hasSkills: boolean;
  hasBtw: boolean;
  narrow: boolean;
  modKey: string;
}

export interface StudioTip {
  id: string;
  area: TipArea;
  text: string | ((ctx: StudioTipContext) => string);
  when?: (ctx: StudioTipContext) => boolean;
}

export interface ResolvedStudioTip {
  id: string;
  area: TipArea;
  text: string;
}

/** First tip waits until the turn has lasted a few seconds: quick replies must not flash a tip. */
export const STUDIO_TIP_FIRST_AFTER_MS = 4_000;
/** One tip is readable in a glance; rotate slowly so it does not pull the eye from the status. */
export const STUDIO_TIP_ROTATE_MS = 15_000;

/** Pool order is grouped by area for maintenance; the per-turn start offset gives variety. */
export const STUDIO_TIPS: readonly StudioTip[] = [
  // ---- composer: the box and its immediate toolbar -------------------------------------------
  { id: "slash", area: "composer", text: "Type / to open commands and skills" },
  { id: "handoff", area: "composer", text: "Type @ to hand a message to another session" },
  { id: "queue", area: "composer", text: "Enter queues a follow-up while the agent works" },
  {
    id: "steer",
    area: "composer",
    text: (ctx) =>
      ctx.narrow
        ? "Use ↑ on a queued row to steer the running turn"
        : `Press ${ctx.modKey}Enter to steer the running turn`,
  },
  { id: "queuedit", area: "composer", text: "Queued messages can be edited with ✎ before they send" },
  { id: "attach", area: "composer", text: "Press + to attach an image or a text file" },
  { id: "newline", area: "composer", text: "Shift+Enter adds a new line" },
  { id: "tool", area: "composer", text: "Click a tool row to expand its arguments and output" },
  { id: "stop", area: "composer", text: "Use the stop button to cancel a running turn" },
  { id: "escape", area: "composer", text: "Esc closes an open menu" },
  { id: "star", area: "composer", text: "The star button picks skills for this message", when: (ctx) => ctx.hasSkills },
  { id: "chips", area: "composer", text: "Click × on a skill chip to remove it", when: (ctx) => ctx.hasSkills },

  // ---- voice: call, dictation, reading aloud -------------------------------------------------
  { id: "voice-call", area: "voice", text: "Tap the phone in the chat head for a live voice call" },
  { id: "dictate", area: "voice", text: "Tap the mic to dictate a prompt" },
  { id: "speak", area: "voice", text: "Use the speaker in the chat head to read replies aloud" },
  { id: "voice-summary", area: "voice", text: "Hold the speaker on a reply to pick a spoken summary" },

  // ---- session, side questions, plan, approvals, context -------------------------------------
  { id: "session-menu", area: "session", text: "Rename, fork, export or archive a session from its settings" },
  { id: "btw", area: "session", text: "Use the side-question button to ask without interrupting the main thread", when: (ctx) => ctx.hasBtw },
  { id: "plan", area: "plan", text: "Click a plan header to fold or expand the task list" },
  { id: "approval", area: "approval", text: "Tool approvals can be answered inline in the transcript" },
  { id: "context", area: "context", text: "Click the context readout to set this session's context window" },
  { id: "model-context", area: "context", text: "Each model can remember its own context limit" },
];

/** The tips that apply to this session/viewport, in pool order. */
export function studioTips(ctx: StudioTipContext): ResolvedStudioTip[] {
  const out: ResolvedStudioTip[] = [];
  for (const tip of STUDIO_TIPS) {
    if (tip.when && !tip.when(ctx)) continue;
    out.push({
      id: tip.id,
      area: tip.area,
      text: typeof tip.text === "function" ? tip.text(ctx) : tip.text,
    });
  }
  return out;
}

/** Index into the pool for a turn of `elapsedMs`; null until the first tip is due. */
export function studioTipIndex(elapsedMs: number, count: number, startOffset = 0): number | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs < STUDIO_TIP_FIRST_AFTER_MS || count <= 0) return null;
  return (startOffset + Math.floor((elapsedMs - STUDIO_TIP_FIRST_AFTER_MS) / STUDIO_TIP_ROTATE_MS)) % count;
}

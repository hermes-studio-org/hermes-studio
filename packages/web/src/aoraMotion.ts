// Ported from sam70361/aora-bot (MIT): the motion layer around the face.
//
// The stroke table (`aoraStrokes.ts`) decides WHAT a state looks like. This
// file decides HOW it moves: the body targets each state writes every frame,
// the expression cycle it holds, and when it blinks.
//
// Source: packages/engine/src/motion/{behaviours,states}.ts. We keep OUR ball
// and OUR spring integrator; only the numeric behaviour table is borrowed, so
// a state like `bouncing` is a real hop rather than a static pose.
import { AORA_STATE_RENDER, type AoraEyeId, type AoraEyeRender, type AoraState } from "./aoraStrokes";

export interface AoraBodyTarget {
  /** Degrees. */
  tilt: number;
  /** Horizontal offset in shape units (roughly px at the 196px ball). */
  x: number;
  /** Vertical offset in shape units. */
  y: number;
  /** Vertical scale; 1 is neutral. */
  squash: number;
}

export interface AoraMotionClock {
  /** Seconds since this mood was entered. */
  t: number;
  /** Seconds since the renderer started. */
  clock: number;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

function keyframes(t: number, times: readonly number[], values: readonly number[]): number {
  if (t <= times[0]!) return values[0]!;
  for (let i = 1; i < times.length; i++) {
    if (t <= times[i]!) {
      const span = times[i]! - times[i - 1]!;
      const f = span > 0 ? (t - times[i - 1]!) / span : 1;
      return values[i - 1]! + (values[i]! - values[i - 1]!) * f;
    }
  }
  return values[values.length - 1]!;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/** aora's rest pose: three slow waves whose periods never line up. */
const rest = ({ clock }: AoraMotionClock): AoraBodyTarget => ({
  tilt: Math.sin(clock * 0.5) * 1.5 + Math.sin(clock * 0.17) * 0.6,
  x: Math.sin(clock * 0.27),
  y: Math.sin(clock * 0.85) * 1.2,
  squash: 1 + Math.sin(clock * 0.85) * 0.007,
});

const SHAKE_TIMES = [0, 0.16, 0.32, 0.48, 0.64, 0.8] as const;
const SHAKE_OFFSETS = [0, -9, 8, -6, 4, 0] as const;
const DRAG_TIMES = [0, 0.18, 0.22, 0.62, 0.7, 0.86, 1] as const;
const DRAG_LIFT = [0, 20, 22, 20, 0, 0, 0] as const;

const BODY: Partial<Record<AoraState, (c: AoraMotionClock) => AoraBodyTarget>> = {
  idle: rest,

  sleep: ({ clock }) => ({
    tilt: 6 + Math.sin(clock * 0.34) * 1.2,
    x: 0,
    y: Math.sin(clock * 0.55) * 2.6,
    squash: 1 + Math.sin(clock * 0.55) * 0.02,
  }),
  drowsy: ({ clock }) => ({
    tilt: 4 + Math.sin(clock * 0.4) * 3,
    x: Math.sin(clock * 0.22) * 1.4,
    y: Math.sin(clock * 0.5) * 2,
    squash: 1,
  }),
  bored: ({ clock }) => ({
    tilt: Math.sin(clock * 0.3) * 4,
    x: Math.sin(clock * 0.19) * 3,
    y: 2,
    squash: 0.99,
  }),
  waking: ({ t, clock }) => ({
    tilt: Math.sin(clock * 0.6) * 2 * Math.min(1, t),
    x: 0,
    y: Math.max(0, 4 - t * 4),
    squash: 1,
  }),
  "powering-down": ({ t }) => ({
    tilt: Math.min(8, t * 4),
    x: 0,
    y: Math.min(6, t * 3),
    squash: Math.max(0.94, 1 - t * 0.03),
  }),

  calm: ({ clock }) => ({
    tilt: 8 + Math.sin(clock * 0.7) * 1.2,
    x: 0,
    y: Math.sin(clock * 0.9) * 1,
    squash: 1,
  }),
  focus: ({ clock }) => ({
    tilt: -9 + Math.sin(clock * 0.45) * 2,
    x: Math.sin(clock * 0.33) * 1.6,
    y: Math.sin(clock * 0.6) * 1,
    squash: 1,
  }),
  scan: ({ clock }) => ({
    tilt: Math.sin(clock * 1.6) * 3,
    x: Math.sin(clock * 1.2) * 4,
    y: Math.sin(clock * 0.8) * 1.4,
    squash: 1,
  }),
  reading: ({ clock }) => ({ tilt: 3, x: Math.sin(clock * 0.9) * 3, y: 1, squash: 1 }),
  working: ({ clock }) => ({
    tilt: -4 + Math.sin(clock * 2.4) * 1.6,
    x: Math.sin(clock * 1.9) * 1.2,
    y: Math.sin(clock * 3.1) * 1.4,
    squash: 1 + Math.sin(clock * 3.1) * 0.012,
  }),
  writing: ({ clock }) => ({
    tilt: 2 + Math.sin(clock * 1.4) * 1.5,
    x: Math.sin(clock * 0.7) * 2.4,
    y: 1,
    squash: 1,
  }),
  loading: ({ clock }) => ({ tilt: Math.sin(clock * 0.8) * 1.5, x: 0, y: Math.sin(clock * 1.1) * 2, squash: 1 }),
  orbit: ({ clock }) => ({ tilt: Math.sin(clock * 0.6) * 4, x: Math.sin(clock * 0.9) * 3, y: 0, squash: 1 }),
  radar: ({ clock }) => ({ tilt: Math.sin(clock * 1.2) * 2, x: Math.sin(clock * 1.1) * 5, y: 0, squash: 1 }),

  happy: ({ clock }) => ({
    tilt: Math.sin(clock * 1.1) * 3,
    x: Math.sin(clock * 0.5) * 1.5,
    y: Math.sin(clock * 1.6) * 2.2,
    squash: 1 + Math.sin(clock * 1.6) * 0.015,
  }),
  /** 2.2 Hz hop: compress on landing, stretch at the top. */
  excited: ({ clock }) => {
    const phase = (clock * 2.2) % 1;
    const lift = Math.sin(phase * Math.PI);
    return { tilt: Math.sin(clock * 3) * 2, x: 0, y: -lift * 14, squash: phase < 0.12 ? 0.92 : 1 + lift * 0.05 };
  },
  bouncing: ({ clock }) => {
    const phase = (clock * 1.5) % 1;
    const lift = Math.abs(Math.sin(phase * Math.PI));
    return { tilt: 0, x: 0, y: -lift * 20, squash: phase < 0.14 ? 0.9 : 1 + lift * 0.06 };
  },
  laughing: ({ clock }) => ({
    tilt: Math.sin(clock * 6.4) * 4,
    x: 0,
    y: Math.abs(Math.sin(clock * 6.4)) * -5,
    squash: 1 + Math.sin(clock * 6.4) * 0.03,
  }),
  playful: ({ clock }) => ({
    tilt: Math.sin(clock * 1.7) * 9,
    x: Math.sin(clock * 1.1) * 6,
    y: Math.sin(clock * 2.3) * 3,
    squash: 1,
  }),
  proud: ({ clock }) => ({
    tilt: Math.sin(clock * 0.5) * 1.5,
    x: 0,
    y: -4 + Math.sin(clock * 0.7) * 0.8,
    squash: 1.01,
  }),
  celebrate: ({ clock }) => ({
    tilt: Math.sin(clock * 2.8) * 6,
    x: Math.sin(clock * 1.9) * 4,
    y: -Math.abs(Math.sin(clock * 2.8)) * 8,
    squash: 1 + Math.sin(clock * 2.8) * 0.02,
  }),
  sad: ({ clock }) => ({ tilt: 5, x: 0, y: 5 + Math.sin(clock * 0.45) * 1.2, squash: 0.97 }),
  strive: ({ clock }) => ({
    tilt: -5 + Math.sin(clock * 14) * 1.2,
    x: Math.sin(clock * 16) * 1.1,
    y: 0,
    squash: 1,
  }),
  confused: ({ clock }) => ({
    tilt: Math.sin(clock * 0.8) * 11,
    x: Math.sin(clock * 0.55) * 3,
    y: 0,
    squash: 1,
  }),
  suspicious: ({ clock }) => ({ tilt: -6, x: Math.sin(clock * 0.5) * 2, y: 0, squash: 1 }),
  surprise: ({ t, clock }) => ({
    tilt: 0,
    x: 0,
    y: t < 0.3 ? -8 * (1 - t / 0.3) : Math.sin(clock * 0.85) * 1.2,
    squash: t < 0.2 ? 1.06 : 1 + Math.sin(clock * 0.85) * 0.007,
  }),
  scared: ({ clock }) => ({
    tilt: Math.sin(clock * 22) * 1.6,
    x: Math.sin(clock * 19) * 1.4,
    y: 2,
    squash: 0.98,
  }),
  curious: ({ clock }) => ({
    tilt: 4 + Math.sin(clock * 0.7) * 1.5,
    x: Math.sin(clock * 0.45) * 2.5,
    y: -1 + Math.sin(clock * 1.1) * 0.8,
    squash: 1.005,
  }),
  refusing: ({ t, clock }) => ({
    tilt: -2 + Math.sin(clock * 0.4) * 0.6,
    x: keyframes(t, SHAKE_TIMES, SHAKE_OFFSETS),
    y: 2,
    squash: 0.99,
  }),

  spawning: ({ t, clock }) => {
    const arriving = t < 0.45;
    return {
      tilt: 0,
      x: 0,
      y: arriving ? -20 * (1 - easeInOutCubic(Math.min(1, t / 0.45))) : Math.sin(clock * 0.85) * 1.2,
      squash: t < 0.5 ? 0.9 + 0.1 * easeInOutCubic(Math.min(1, t / 0.5)) : 1 + Math.sin(clock * 0.85) * 0.007,
    };
  },
  composing: ({ clock }) => ({
    tilt: Math.sin(clock * 1.3) * 2,
    x: Math.sin(clock * 0.9) * 1.6,
    y: Math.sin(clock * 2.1) * 1,
    squash: 1,
  }),
  notifying: ({ clock }) => ({
    tilt: Math.sin(clock * 3.2) * 2.5,
    x: 0,
    y: Math.sin(clock * 3.2) * 2,
    squash: 1,
  }),
  humming: ({ clock }) => {
    const sway = Math.sin(clock * 1.15);
    return {
      tilt: sway * 6,
      x: sway * 5,
      y: Math.cos(clock * 2.3) * 2.2,
      squash: 1 + Math.cos(clock * 2.3) * 0.012,
    };
  },

  dragging: ({ clock }) => {
    const period = 3.4;
    const p = (clock % period) / period;
    const direction = Math.floor(clock / period) % 2 === 0 ? 1 : -1;
    const lift = keyframes(p, DRAG_TIMES, DRAG_LIFT);
    const glide = easeInOutCubic(clamp((p - 0.22) / 0.4, 0, 1));
    const impact = p >= 0.62 && p < 0.78 ? Math.sin(((p - 0.62) / 0.16) * Math.PI) : 0;
    return {
      tilt: direction * lift * 0.5,
      x: direction * (-14 + glide * 28),
      y: -lift + impact * 2,
      squash: 1 - impact * 0.1 + (lift / 22) * 0.03,
    };
  },
};

/** The body target for a state. Unknown states keep the old static pose. */
export function aoraBodyTarget(state: AoraState, clock: AoraMotionClock): AoraBodyTarget {
  const fn = BODY[state];
  // aora leaves belt-driven states still and draws a belt overlay instead. We
  // do not port the overlay, so those states take the rest breathing — a face
  // that never moves reads as a frozen image, which is the bug being fixed.
  return fn ? fn(clock) : rest(clock);
}

// ── per-state expression cycle ───────────────────────────────────────────────

const CYCLE: Record<AoraState, AoraEyeId[]> = {
  idle: ["dot", "dotLeft", "dot", "dotRight"],
  talking: ["dotLeft", "dot", "dotLeft"],
  loading: ["dot", "dotLook"],
  sleep: ["curve"],
  lookLeft: ["dotLeft"],
  lookRight: ["dotRight"],
  scan: ["dotLeft", "dotRight", "dotUp", "dot"],
  strive: ["mad"],
  focus: ["dotLook", "dotUp", "dotLook"],
  drowsy: ["curveSleepy", "dotHalf", "curveSleepy"],
  happy: ["arch", "archWide", "arch"],
  sad: ["sad"],
  surprise: ["dotWide"],
  curious: ["dotWide", "dotLeft", "dotWide", "dotRight"],
  wink: ["wink"],
  error: ["cross"],
  working: ["dotDown", "dot", "dotDown"],
  asking: ["dot", "dotLeft", "dot", "dotRight"],
  calm: ["dotLeft", "dot", "dotLeft"],
  confused: ["dotSuspicious", "dotLook", "dotHalf"],
  bored: ["dotHalf", "dotLeft", "dotHalf", "dotRight"],
  waking: ["curve", "dotHalf", "dot"],
  "powering-down": ["dot", "dotHalf", "curve"],
  reading: ["dotLeft", "dotRight"],
  writing: ["dotDown", "dot"],
  progress: ["arch"],
  radar: ["dot", "dotLeft", "dotRight"],
  orbit: ["mad", "dot", "mad"],
  uploading: ["dotUp", "dot"],
  sending: ["wink", "dot", "arch"],
  receiving: ["dotWide", "dot"],
  messaging: ["dotSuspicious", "arch", "dotSuspicious"],
  spawning: ["dotSuspicious", "dotWide", "dotSuspicious"],
  composing: ["wink", "dotDown", "wink"],
  dragging: ["mad", "dotRight", "mad"],
  excited: ["dotWide", "archWide"],
  laughing: ["archWide", "arch"],
  playful: ["arch", "wink", "archWide", "dot"],
  proud: ["dotUp", "arch"],
  celebrate: ["star", "archWide", "wink", "arch"],
  bouncing: ["arch", "dotWide"],
  suspicious: ["dotSuspicious", "dotHalf"],
  scared: ["dotWide", "dotSmall"],
  humming: ["curve", "dotHalf", "curve", "dot"],
  alerting: ["dotSuspicious", "dotWide", "dotSuspicious"],
  notifying: ["archWide", "arch", "dotWide"],
  refusing: ["cross", "dotHalf"],
};

/** Milliseconds between expression switches; null means hold one face. */
const SWITCH_MS: Record<AoraState, [number, number] | null> = {
  idle: [9000, 16000],
  talking: [2400, 4200],
  loading: [2400, 3600],
  sleep: null,
  lookLeft: null,
  lookRight: null,
  scan: [550, 1150],
  strive: null,
  focus: [1600, 2800],
  drowsy: [2600, 4200],
  happy: [2400, 4200],
  sad: null,
  surprise: null,
  curious: [1800, 3200],
  wink: null,
  error: null,
  working: [2600, 4200],
  asking: [2000, 3400],
  calm: [2200, 3800],
  confused: [1100, 1900],
  bored: [2400, 4000],
  waking: [420, 700],
  "powering-down": [600, 900],
  reading: [900, 1500],
  writing: [1800, 3000],
  progress: null,
  radar: [1800, 3000],
  orbit: [2600, 4200],
  uploading: [1600, 2600],
  sending: [900, 1500],
  receiving: [900, 1500],
  messaging: [1800, 3000],
  spawning: [700, 1100],
  composing: [1600, 2600],
  dragging: [1500, 2100],
  excited: [900, 1600],
  laughing: [700, 1200],
  playful: [800, 1600],
  proud: [2000, 3400],
  celebrate: [700, 1300],
  bouncing: [1200, 2000],
  suspicious: [1800, 3000],
  scared: [600, 1100],
  humming: [2400, 4000],
  alerting: [700, 1200],
  notifying: [900, 1500],
  refusing: [2600, 4500],
};

/**
 * The expression this state wears `elapsed` seconds after entry. The first
 * entry is the static render, so a single-frame capture still matches QA;
 * the rest is aora's cycle, which is what makes `celebrate` or `scan` move.
 */
export function aoraEyeForAt(state: AoraState, elapsed: number): AoraEyeRender {
  const staticRender = AORA_STATE_RENDER[state] ?? { top: "dot", scale: 1, tilt: 0 };
  const rawCycle = CYCLE[state] ?? [];
  const cycle = [staticRender.top, ...rawCycle.filter((top) => top !== staticRender.top)];
  const range = SWITCH_MS[state];
  if (!range || cycle.length < 2) return staticRender;
  const average = (range[0] + range[1]) / 2000;
  if (!Number.isFinite(elapsed) || elapsed < 0 || average <= 0) return staticRender;
  // Offset by the state name so two faces on screen do not switch in lockstep.
  const offset = (state.length % 5) * 0.13;
  const index = Math.floor(elapsed / average + offset) % cycle.length;
  return { ...staticRender, top: cycle[index]! };
}

// ── per-state blink schedule ────────────────────────────────────────────────

/** Blink interval range in ms; null means this state never blinks. */
export function aoraBlinkMsFor(state: AoraState): [number, number] | null {
  if (state === "sleep" || state === "drowsy" || state === "powering-down" || state === "sad") return null;
  if (state === "surprise" || state === "scared" || state === "alerting") return [5200, 9000];
  if (state === "excited" || state === "celebrate" || state === "laughing") return [2600, 4600];
  return [3400, 7200];
}

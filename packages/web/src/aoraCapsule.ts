// Ported from sam70361/aora-bot (MIT): the `capsule` drawn face.
//
// The default `cute` face is a round dot. The face people often see in aora
// posts is `capsule`: two tall, narrow, upright pills, wide-set, with the cute
// mouth's expression riding on top. The source numbers are in dot radii:
// half-width 0.9, half-length 2.05, centres 4.4 apart, lifted 0.55.
//
// We keep our ball and state machine. This module only supplies the official
// capsule geometry and the per-expression morph, so every one of our 47 states
// can draw the same silhouette the upstream engine draws.
import { AORA_STATE_RENDER, AORA_STATES, type AoraEyeId, type AoraState, type Point } from "./aoraStrokes";
import { aoraEyeForAt } from "./aoraMotion";

export const CAPSULE = {
  HW: 0.9,
  HL: 2.05,
  ROUND: { hw: 1.55, hl: 1.85 },
  FLAT: { hw: 0.42, hl: 1.75 },
  LIFT: 0.55,
  SEPARATION: 4.4,
  BLINK_FLOOR: 0.08,
} as const;

export interface CapsuleExpr {
  open: number;
  sc: number;
  round: number;
  lean: number;
  shut: number;
  px: number;
  py: number;
  x: number;
  star: number;
  tear: number;
}

const BASE: CapsuleExpr = {
  open: 1, sc: 1, round: 0, lean: 0, shut: 0,
  px: 0, py: 0, x: 0, star: 0, tear: 0,
};

const expr = (over: Partial<CapsuleExpr> = {}): CapsuleExpr => ({ ...BASE, ...over });

/** The capsule's version of every eye topology we already ship. */
export function capsuleExprFor(top: AoraEyeId): CapsuleExpr {
  switch (top) {
    case "dot": return expr();
    case "dotSmall": return expr({ sc: 0.75 });
    case "dotWide": return expr({ round: 1 });
    case "dotLeft": return expr({ px: -0.5 });
    case "dotRight": return expr({ px: 0.5 });
    case "dotUp": return expr({ py: -0.4 });
    case "dotDown": return expr({ py: 0.4 });
    case "dotLook": return expr({ px: 0.4, py: -0.4 });
    case "dotHalf": return expr({ open: 0.45 });
    case "dotSuspicious": return expr({ open: 0.55, lean: -0.2 });
    case "arch": return expr({ sc: 1.12, lean: 0.32, py: -0.15 });
    case "archWide": return expr({ sc: 1.2, lean: 0.28, py: -0.12 });
    case "curve": return expr({ sc: 1.05, lean: 0.3, py: -0.1 });
    case "curveSleepy": return expr({ open: 0.45 });
    case "cross": return expr({ x: 1 });
    case "star": return expr({ star: 1 });
    case "sad": return expr({ sc: 0.88, lean: 0.36, py: 0.35, tear: 1 });
    case "mad": return expr({ lean: -0.42, py: 0.1 });
    case "wink": return expr({ sc: 1.12, lean: 0.32, py: -0.15 });
  }
}

const stateOverride = (state: AoraState, base: CapsuleExpr): CapsuleExpr => {
  if (state === "sleep" || state === "powering-down") return { ...base, shut: 1, py: 0.2 };
  if (state === "drowsy" || state === "bored") return { ...base, open: 0.48 };
  if (state === "waking") return { ...base, open: 0.82 };
  if (state === "reading") return { ...base, open: 0.5, py: 0.2 };
  if (state === "scared") return { ...base, sc: 1.08, round: 1 };
  if (state === "surprise") return { ...base, round: 1, sc: 1.08 };
  if (state === "playful") return { ...base, lean: 0.36, sc: 1.08 };
  return base;
};

/** Left/right expressions at a moment. Mirrors the upstream wink asymmetry. */
export function capsulePairFor(state: AoraState, elapsed: number): readonly [CapsuleExpr, CapsuleExpr] {
  const render = AORA_STATE_RENDER[state] ?? AORA_STATE_RENDER.idle;
  const top = aoraEyeForAt(state, elapsed).top ?? render.top;
  if (top === "wink" || state === "wink") {
    const smile = stateOverride(state, capsuleExprFor("arch"));
    return [smile, expr()];
  }
  if (top === "dotSuspicious" || state === "confused") {
    return [expr({ open: 0.5, lean: -0.2 }), expr()];
  }
  const one = stateOverride(state, capsuleExprFor(top));
  return [one, { ...one }];
}

/** Official capsule outline, in dot radii, centred on the eye. */
export function capsuleOutline(hw: number, hl: number): Point[] {
  const reach = Math.max(0, hl - hw);
  const n = 12;
  const out: Point[] = [];
  for (let i = 0; i <= n; i++) {
    const a = Math.PI + (Math.PI * i) / n;
    out.push([Math.cos(a) * hw, -reach + Math.sin(a) * hw]);
  }
  for (let i = 0; i <= n; i++) {
    const a = (Math.PI * i) / n;
    out.push([Math.cos(a) * hw, reach + Math.sin(a) * hw]);
  }
  return out;
}

export interface CapsuleShape {
  body: Point[];
  cross: readonly Point[][];
  star: readonly Point[];
  tear: Point | null;
  hw: number;
  hl: number;
  turn: number;
  squash: number;
}

const rot = ([x, y]: Point, a: number): Point => [
  x * Math.cos(a) - y * Math.sin(a),
  x * Math.sin(a) + y * Math.cos(a),
];

const starRing = (reach: number, inner: number): Point[] => {
  const pts: Point[] = [];
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (Math.PI * i) / 5;
    const r = i % 2 === 0 ? reach : inner;
    pts.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  return pts;
};

/** The official expression morph, resolved to the eye's outline and extras. */
export function capsuleShape(s: CapsuleExpr, blink: number): CapsuleShape {
  const flat = s.shut;
  const round = s.round * (1 - flat);
  const hw = s.sc * (CAPSULE.HW + (CAPSULE.ROUND.hw - CAPSULE.HW) * round + (CAPSULE.FLAT.hw - CAPSULE.HW) * flat);
  const full = s.sc * (CAPSULE.HL + (CAPSULE.ROUND.hl - CAPSULE.HL) * round + (CAPSULE.FLAT.hl - CAPSULE.HL) * flat);
  const hl = Math.max(hw, full * (1 - (1 - s.open) * 0.65 * (1 - flat)));
  const turn = s.lean * (1 - flat) + (Math.PI / 2) * flat;
  const squash = 1 - (1 - Math.max(CAPSULE.BLINK_FLOOR, 1 - blink)) * (1 - flat);
  const shown = s.x > 0.02 || s.star > 0.02;
  const body = shown ? [] : capsuleOutline(hw, hl).map((p) => rot(p, turn));
  const cross = s.x > 0.02 ? [
    ([[-1.05, -1.05], [1.05, 1.05]] as const).map((p) => rot(p, turn)),
    ([[1.05, -1.05], [-1.05, 1.05]] as const).map((p) => rot(p, turn)),
  ] : [];
  const star = s.star > 0.02 ? starRing(1.25 * s.star, 0.46 * s.star) : [];
  const tear = s.tear > 0.02 ? [s.px - 0.5, s.py + hl * 0.6] as Point : null;
  return { body, cross, star, tear, hw, hl, turn, squash };
}

/** A finite, non-empty expression for every state; used by the QA guard. */
export const CAPSULE_STATE_COUNT = AORA_STATES.length;

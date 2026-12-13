// Ported from sam70361/aora-bot (MIT): the part that actually makes a face
// readable — a curved stroke is five numbers, not a squeezed capsule.
//
// We keep OUR round ball, OUR state machine, OUR continuous knobs and OUR
// renderer. Only the geometry vocabulary is borrowed:
//   · EyeSpec = centreline half-length `len`, thickness `width`, direction
//     `angle`, sideways bow `bend`, plus an optional second stroke / star;
//   · 18 eye presets + 12 mouths, driven by a 47-state table;
//   · eyeOutline()/mouthOutline() are literal ports of aora-bot's pure math,
//     so the same numbers produce the same silhouette in canvas 2D.
//
// aora-bot's React/WebComponent/arbiter layers are NOT copied. They belong to
// its host app; our `moodFor` already does that job with if/else.
// Source: https://github.com/sam70361/aora-bot
//   packages/engine/src/face/topologies.ts   (EyeSpec / presets)
//   packages/engine/src/face/morph.ts        (eyeOutline / eyeExtras)
//   packages/engine/src/face/features.ts     (MouthSpec / CUTE_MOUTHS / mouthOutline)
//   packages/engine/src/motion/states.ts     (44 CHARACTER_STATES + per-state tables)

export type Point = readonly [number, number];

export interface EyeExtra {
  dx: number; dy: number; len: number; width: number; angle: number; bend: number; amount: number;
}
export interface EyeSpec {
  dx: number; dy: number; len: number; width: number; angle: number; bend: number;
  extra?: EyeExtra; star?: number;
}
export interface EyePair extends ReadonlyArray<EyeSpec> { 0: EyeSpec; 1: EyeSpec }

const eye = (
  len: number, width: number, angle: number,
  o: Partial<Pick<EyeSpec, "dx" | "dy" | "bend" | "extra" | "star">> = {},
): EyeSpec => ({
  dx: o.dx ?? 0, dy: o.dy ?? 0, len, width, angle, bend: o.bend ?? 0,
  ...(o.extra ? { extra: o.extra } : null),
  ...(o.star ? { star: o.star } : null),
});
const mirror = (s: EyeSpec): EyeSpec => ({
  ...s, dx: -s.dx, angle: -s.angle, bend: -s.bend,
  ...(s.extra ? { extra: { ...s.extra, dx: -s.extra.dx, angle: -s.extra.angle, bend: -s.extra.bend } } : null),
});
const both = (s: EyeSpec): EyePair => [s, { ...s }] as EyePair;
const opposed = (s: EyeSpec): EyePair => [s, mirror(s)] as EyePair;
const V = Math.PI / 2;

/** The 18 cute-eye strokes. `dot` is a short fat stroke = a round dot. */
export const AORA_EYE_TOPOLOGIES = {
  dot: both(eye(0.02, 1, V)),
  dotSmall: both(eye(0.02, 0.62, V)),
  dotWide: both(eye(0.02, 1.35, V)),
  dotLeft: both(eye(0.02, 1, V, { dx: -0.45 })),
  dotRight: both(eye(0.02, 1, V, { dx: 0.45 })),
  dotUp: both(eye(0.02, 1, V, { dy: -0.45 })),
  dotDown: both(eye(0.02, 0.96, V, { dy: 0.39 })),
  dotLook: both(eye(0.02, 1, V, { dx: 0.43, dy: -0.48 })),
  dotHalf: both(eye(0.45, 0.45, 0, { dy: 0.2 })),
  dotSuspicious: [eye(0.45, 0.45, 0, { dy: 0.2 }), eye(0.02, 1, V)] as EyePair,
  arch: both(eye(1.09, 0.37, 0, { dy: 0.43, bend: -0.87 })),
  archWide: both(eye(1.2, 0.34, 0, { dy: 0.45, bend: -1.02 })),
  curve: both(eye(1.09, 0.37, 0, { bend: 0.43 })),
  curveSleepy: both(eye(1.0, 0.34, 0, { dy: 0.1, bend: 0.62 })),
  cross: both(eye(1.23, 0.37, Math.PI / 4, {
    extra: { dx: 0, dy: 0, len: 1.23, width: 0.37, angle: -Math.PI / 4, bend: 0, amount: 1 },
  })),
  star: both(eye(0.02, 0.2, V, { star: 1 })),
  sad: opposed(eye(0.02, 0.91, V, {
    dy: 0.26, extra: { dx: -0.11, dy: -1.48, len: 1.05, width: 0.3, angle: -0.38, bend: 0, amount: 1 },
  })),
  mad: opposed(eye(0.02, 0.95, V, {
    dy: 0.12, extra: { dx: -0.11, dy: -1.4, len: 1.05, width: 0.3, angle: 0.4, bend: 0, amount: 1 },
  })),
  wink: [eye(1.0, 0.36, 0, { dy: 0.43, bend: -0.8 }), eye(0.02, 1, V)] as EyePair,
} as const;
export type AoraEyeId = keyof typeof AORA_EYE_TOPOLOGIES;

/**
 * Pure-dot eyes need a readability boost. aora fits every stroke into the old
 * capsule's eye box; a round dot then gets the box's *short* side (~27 px at a
 * 220 px face), while the old capsule used the full height (~59 px). Scale the
 * dot family back up without touching arcs, brows, crosses or stars.
 */
const DOT_BOOST: Partial<Record<AoraEyeId, number>> = {
  dot: 1.65, dotSmall: 1.35, dotWide: 1.5,
  dotLeft: 1.65, dotRight: 1.65, dotUp: 1.65, dotDown: 1.65, dotLook: 1.65,
};
export const aoraDotBoost = (id: AoraEyeId): number => DOT_BOOST[id] ?? 1;

/** Port of aora-bot eyeOutline(): a bowed centreline with round caps. */
export function eyeOutline(spec: EyeSpec, radius: number, samples = 28, minWidth = 0.012): Point[] {
  const { len, width, angle, bend } = spec;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const keep = 1 - Math.min(1, spec.star ?? 0);
  const L = len * keep * radius;
  const W = Math.max(radius * minWidth, width * keep * radius);
  const B = bend * keep * radius;
  const centre = (t: number): Point => {
    const along = t * L, across = B * (1 - t * t);
    return [cos * along - sin * across, sin * along + cos * across];
  };
  const normal = (t: number): Point => {
    const tx = cos * L - sin * (-2 * B * t);
    const ty = sin * L + cos * (-2 * B * t);
    const l = Math.hypot(tx, ty) || 1;
    return [-ty / l, tx / l];
  };
  const points: Point[] = [];
  for (let i = 0; i <= samples; i++) {
    const t = -1 + (2 * i) / samples;
    const [cx, cy] = centre(t), [nx, ny] = normal(t);
    points.push([cx + nx * W, cy + ny * W]);
  }
  const capSteps = Math.max(6, Math.round(samples / 2));
  const [ex, ey] = centre(1), [enx, eny] = normal(1);
  const endAngle = Math.atan2(eny, enx);
  for (let i = 1; i < capSteps; i++) {
    const a = endAngle - (Math.PI * i) / capSteps;
    points.push([ex + Math.cos(a) * W, ey + Math.sin(a) * W]);
  }
  for (let i = samples; i >= 0; i--) {
    const t = -1 + (2 * i) / samples;
    const [cx, cy] = centre(t), [nx, ny] = normal(t);
    points.push([cx - nx * W, cy - ny * W]);
  }
  const [sx, sy] = centre(-1), [snx, sny] = normal(-1);
  const startAngle = Math.atan2(-sny, -snx);
  for (let i = 1; i < capSteps; i++) {
    const a = startAngle - (Math.PI * i) / capSteps;
    points.push([sx + Math.cos(a) * W, sy + Math.sin(a) * W]);
  }
  return points;
}

const STAR_REACH = 1.39;
function starOutline(reach: number, steps = 8): Point[] {
  const tips: Point[] = [[0, -reach], [reach, 0], [0, reach], [-reach, 0]];
  const points: Point[] = [];
  for (let i = 0; i < 4; i++) {
    const [x0, y0] = tips[i]!, [x1, y1] = tips[(i + 1) % 4]!;
    for (let s = 0; s < steps; s++) {
      const t = s / steps, u = 1 - t;
      points.push([u * u * x0 + t * t * x1, u * u * y0 + t * t * y1]);
    }
  }
  return points;
}

/** The second stroke of an ✕ / brow, and the four-pointed star. */
export function eyeExtras(spec: EyeSpec, radius: number, samples = 28, minWidth = 0.012): Point[][] {
  const out: Point[][] = [];
  const e = spec.extra;
  if (e && e.amount > 0.02) {
    const grown: EyeSpec = {
      dx: 0, dy: 0, len: e.len * e.amount, width: e.width * e.amount,
      angle: e.angle, bend: e.bend * e.amount,
    };
    out.push(eyeOutline(grown, radius, samples, minWidth).map(([x, y]) => [x + e.dx * radius, y + e.dy * radius] as Point));
  }
  const star = Math.min(1, spec.star ?? 0);
  if (star > 0.02) out.push(starOutline(radius * STAR_REACH * star));
  return out;
}

// ---- mouths ----------------------------------------------------------------

export interface MouthSpec {
  width: number; bend: number; open: number; wave: number; skew: number; dy: number;
  cat?: number; upper?: number; show?: number;
}
const cute = (
  width: number, bend: number, open = 0,
  o: Partial<Pick<MouthSpec, "wave" | "skew" | "dy" | "cat" | "upper" | "show">> = {},
): MouthSpec => ({
  width, bend, open, wave: o.wave ?? 0, skew: o.skew ?? 0, dy: o.dy ?? 0,
  ...(o.cat != null ? { cat: o.cat } : null),
  ...(o.upper != null ? { upper: o.upper } : null),
  ...(o.show != null ? { show: o.show } : null),
});

export const AORA_MOUTHS = {
  none: cute(0.76, 0, 0, { dy: 0.22, show: 0 }),
  smile: cute(1.09, 0.54),
  cat: cute(1.3, 0, 0, { cat: 0.43 }),
  grin: cute(1.41, 0, 1.74, { dy: -0.22, upper: 0 }),
  laugh: cute(1.6, 0, 2.3, { dy: -0.3, upper: 0 }),
  flat: cute(0.76, 0, 0, { dy: 0.22 }),
  frown: cute(1.09, -0.54, 0, { dy: 0.65 }),
  o: cute(0.65, 0, 1.57, { dy: 0.22, upper: 0.5 }),
  dot: cute(0.24, 0, 0.5, { dy: 0.1, upper: 0.5 }),
  wavy: cute(1.52, 0, 0, { dy: 0.22, cat: -0.54 }),
  smirk: cute(1.0, 0.35, 0, { skew: 0.7 }),
  pout: cute(0.6, -0.3, 0, { dy: 0.5 }),
} as const;
export type AoraMouthId = keyof typeof AORA_MOUTHS;
const UPPER_SHARE = 0.38;

/** Port of aora-bot mouthOutline(): two lips sharing the corners. */
export function mouthOutline(spec: MouthSpec, radius: number, samples = 16): Point[] {
  const W = spec.width * radius, B = spec.bend * radius, O = spec.open * radius;
  const A = spec.wave * radius, Y = spec.dy * radius, C = (spec.cat ?? 0) * radius;
  const UPPER = spec.upper ?? UPPER_SHARE;
  const lip = (u: number): number =>
    Y + B * (1 - u * u) * (1 + spec.skew * u) + A * Math.sin(Math.PI * u)
    + C * 0.5 * (1 - Math.cos(2 * Math.PI * u));
  const lens = (u: number): number => O * Math.sqrt(Math.max(0, 1 - u * u));
  const upper: Point[] = [], lower: Point[] = [];
  for (let i = 0; i <= samples; i++) {
    const u = -1 + (2 * i) / samples, x = u * W, y = lip(u), gap = lens(u);
    upper.push([x, y - gap * UPPER]);
    lower.push([x, y + gap * (1 - UPPER)]);
  }
  lower.reverse();
  return upper.concat(lower.slice(1, -1));
}

// ---- 44 aora states, with our own ids where the semantics already match ----

/** 44 aora states + our 3 ids that have no aora counterpart (lookLeft/right/error).
 *  Our talking/sleep/scan/strive/focus/wink/asking/calm/surprise are the states
 *  aora calls dictating/sleeping/searching/angry/thinking/shy/waiting/listening/surprised. */
export const AORA_STATES = [
  "idle", "sleep", "drowsy", "bored", "waking", "powering-down",
  "calm", "focus", "scan", "reading", "writing", "working", "loading", "progress",
  "radar", "orbit", "talking", "uploading", "sending", "receiving", "messaging",
  "asking", "spawning", "composing", "dragging",
  "happy", "excited", "laughing", "playful", "proud", "celebrate", "bouncing",
  "wink", "sad", "strive", "confused", "suspicious", "surprise", "scared",
  "curious", "humming", "alerting", "notifying", "refusing",
  "lookLeft", "lookRight", "error",
] as const;
export type AoraState = (typeof AORA_STATES)[number];

/** Same naming style as TUS_MOOD_LABELS; no invented abstract words. */
export const AORA_STATE_LABELS: Record<AoraState, string> = {
  idle: "待机", sleep: "睡着", drowsy: "困倦", bored: "无聊", waking: "回神", "powering-down": "关机",
  calm: "平静", focus: "专注", scan: "扫视", reading: "阅读", writing: "书写", working: "工具中",
  loading: "加载", progress: "进度", radar: "雷达", orbit: "环绕", talking: "说话", uploading: "上传",
  sending: "发送", receiving: "接收", messaging: "消息", asking: "等授权", spawning: "生成",
  composing: "撰写", dragging: "拖拽",
  happy: "开心", excited: "兴奋", laughing: "大笑", playful: "调皮", proud: "得意",
  celebrate: "庆祝", bouncing: "蹦跳", wink: "眨眼", sad: "难过", strive: "较劲",
  confused: "困惑", suspicious: "怀疑", surprise: "惊讶", scared: "害怕", curious: "好奇",
  humming: "哼唱", alerting: "提醒", notifying: "通知", refusing: "拒绝",
  lookLeft: "向左看", lookRight: "向右看", error: "出错",
};

/** Full aora eye sequences. The renderer uses [0] as the still frame; the rest
 *  is kept so a later clock can cycle them without another lookup table. */
export const AORA_STATE_EYE_SEQUENCES: Record<AoraState, readonly AoraEyeId[]> = {
  idle: ["dot", "dot", "dot", "dotLeft", "dot", "dotRight"],
  sleep: ["curve"], drowsy: ["curveSleepy", "dotHalf", "curveSleepy"],
  bored: ["dotHalf", "dotLeft", "dotHalf", "dotRight"],
  waking: ["curve", "dotHalf", "dot"], "powering-down": ["dot", "dotHalf", "curve"],
  calm: ["dotLeft", "dot", "dotLeft"], focus: ["dotLook", "dotUp", "dotLook"],
  scan: ["dotLeft", "dotRight", "dotUp", "dot"], reading: ["dotLeft", "dotRight"],
  writing: ["dotDown", "dot"], working: ["dotDown", "dot", "dotDown"],
  loading: ["dot", "dotLook"], progress: ["dot"], radar: ["dot", "dotLeft", "dotRight"],
  orbit: ["dot", "dotLook"], talking: ["dotLeft", "dot"], uploading: ["dotUp", "dot"],
  sending: ["dot", "arch"], receiving: ["dotWide", "dot"], messaging: ["dot", "arch"],
  asking: ["dot", "dotLeft", "dot", "dotRight"], spawning: ["dotWide", "dot"],
  composing: ["dotDown", "dot"], dragging: ["dotRight", "dot", "dotRight"],
  happy: ["arch", "archWide", "arch"], excited: ["dotWide", "archWide"],
  laughing: ["archWide", "arch"], playful: ["arch", "wink", "archWide", "dot"],
  proud: ["dotUp", "arch"], celebrate: ["star", "archWide", "wink", "arch"],
  bouncing: ["arch", "dotWide"], wink: ["dotDown", "dotHalf"], sad: ["sad"],
  strive: ["mad"], confused: ["dotSuspicious", "dotLook", "dotHalf"],
  suspicious: ["dotSuspicious", "dotHalf"], surprise: ["dotWide"],
  scared: ["dotWide", "dotSmall"], curious: ["dotWide", "dotLeft", "dotWide", "dotRight"],
  humming: ["curve", "dotHalf", "curve", "dot"], alerting: ["dotWide", "dot"],
  notifying: ["dotWide", "arch", "dot"], refusing: ["cross", "dotHalf"],
  lookLeft: ["dotLeft"], lookRight: ["dotRight"], error: ["cross"],
};

export const AORA_STATE_EYES = Object.fromEntries(
  AORA_STATES.map((s) => [s, AORA_STATE_EYE_SEQUENCES[s][0]]),
) as Record<AoraState, AoraEyeId>;

/**
 * Render-time framing for the static face. aora's own state table often starts
 * several states with the same `dot` / `arch` preset, which is invisible on a
 * 39px caption face. Every entry here is still one of aora's 18 native strokes;
 * only scale and tilt differ, so each `[emo:…]` reads as a different face while
 * the geometry stays native.
 */
export interface AoraEyeRender {
  top: AoraEyeId;
  scale?: number;
  tilt?: number; // degrees, added to the eye rotation
}
export const AORA_STATE_RENDER: Record<AoraState, AoraEyeRender> = {
  idle: { top: "dot", scale: 1, tilt: 0 },
  talking: { top: "dotLeft", scale: 1, tilt: 0 },
  loading: { top: "dot", scale: 0.82, tilt: -12 },
  sleep: { top: "curve", scale: 1, tilt: 0 },
  lookLeft: { top: "dotLeft", scale: 0.9, tilt: -14 },
  lookRight: { top: "dotRight", scale: 0.9, tilt: 14 },
  scan: { top: "dotLeft", scale: 1.1, tilt: 0 },
  strive: { top: "mad", scale: 1, tilt: 0 },
  focus: { top: "dotLook", scale: 1, tilt: 0 },
  drowsy: { top: "curveSleepy", scale: 1, tilt: 0 },
  happy: { top: "arch", scale: 1, tilt: 0 },
  sad: { top: "sad", scale: 1, tilt: 0 },
  surprise: { top: "dotWide", scale: 1, tilt: 0 },
  curious: { top: "dotWide", scale: 0.82, tilt: -14 },
  wink: { top: "wink", scale: 1, tilt: 0 },
  error: { top: "cross", scale: 1, tilt: 0 },
  working: { top: "dotDown", scale: 1, tilt: 0 },
  asking: { top: "dot", scale: 1.15, tilt: 12 },
  calm: { top: "dotLeft", scale: 1.15, tilt: 0 },
  confused: { top: "dotSuspicious", scale: 1, tilt: 0 },
  bored: { top: "dotHalf", scale: 1, tilt: 0 },
  waking: { top: "curve", scale: 0.82, tilt: -14 },
  "powering-down": { top: "dotSmall", scale: 1, tilt: 0 },
  reading: { top: "curveSleepy", scale: 0.95, tilt: -12 },
  writing: { top: "dotSuspicious", scale: 0.9, tilt: 0 },
  progress: { top: "arch", scale: 0.9, tilt: -10 },
  radar: { top: "wink", scale: 0.9, tilt: -10 },
  orbit: { top: "mad", scale: 1.1, tilt: 0 },
  uploading: { top: "arch", scale: 0.95, tilt: -8 },
  sending: { top: "wink", scale: 1.05, tilt: 8 },
  receiving: { top: "wink", scale: 1.15, tilt: -4 },
  messaging: { top: "dotSuspicious", scale: 0.9, tilt: -12 },
  spawning: { top: "dotSuspicious", scale: 1.25, tilt: -10 },
  composing: { top: "wink", scale: 0.95, tilt: 0 },
  dragging: { top: "mad", scale: 0.9, tilt: -8 },
  excited: { top: "archWide", scale: 1.25, tilt: -10 },
  laughing: { top: "archWide", scale: 1, tilt: 0 },
  playful: { top: "wink", scale: 0.85, tilt: 12 },
  proud: { top: "arch", scale: 1.15, tilt: 14 },
  celebrate: { top: "star", scale: 1.25, tilt: -8 },
  bouncing: { top: "archWide", scale: 1.1, tilt: 8 },
  suspicious: { top: "dotSuspicious", scale: 0.82, tilt: -14 },
  scared: { top: "dotSmall", scale: 1.15, tilt: 14 },
  humming: { top: "curve", scale: 1.15, tilt: 14 },
  alerting: { top: "dotSuspicious", scale: 1.1, tilt: 20 },
  notifying: { top: "archWide", scale: 1.35, tilt: 0 },
  refusing: { top: "cross", scale: 0.82, tilt: -14 },
};

export function aoraEyeFor(state: AoraState): AoraEyeRender {
  return AORA_STATE_RENDER[state] ?? { top: AORA_STATE_EYES[state] ?? "dot", scale: 1, tilt: 0 };
}

export const AORA_STATE_MOUTHS: Record<AoraState, AoraMouthId> = {
  idle: "none", sleep: "none", drowsy: "none", bored: "flat", waking: "dot", "powering-down": "none",
  calm: "none", focus: "flat", scan: "dot", reading: "none", writing: "none", working: "none",
  loading: "none", progress: "none", radar: "none", orbit: "none", talking: "o", uploading: "none",
  sending: "smile", receiving: "dot", messaging: "cat", asking: "none", spawning: "dot",
  composing: "cat", dragging: "o",
  happy: "cat", excited: "grin", laughing: "laugh", playful: "smirk", proud: "smile",
  celebrate: "grin", bouncing: "smile", wink: "cat", sad: "frown", strive: "frown",
  confused: "wavy", suspicious: "flat", surprise: "o", scared: "wavy", curious: "dot",
  humming: "smile", alerting: "o", notifying: "dot", refusing: "wavy",
  lookLeft: "none", lookRight: "none", error: "none",
};

/** Human-readable provenance for the report / QA, not used for rendering. */
export const AORA_SOURCE =
  "https://github.com/sam70361/aora-bot — packages/engine/src/{face/{topologies,morph,features},motion/states}.ts";

// TDD for aora-bot's `capsule` drawn face. Run: npx tsx scripts/qa/aora-capsule.mts
import { readFileSync } from "node:fs";
import {
  CAPSULE, CAPSULE_STATE_COUNT, capsuleExprFor, capsuleOutline, capsulePairFor, capsuleShape,
} from "../../packages/web/src/aoraCapsule.ts";
import { AORA_STATES, AORA_STATE_RENDER } from "../../packages/web/src/aoraStrokes.ts";

let pass = 0, fail = 0;
const check = (ok: boolean, label: string, detail = ""): void => {
  if (ok) { pass++; console.log(`PASS  ${label}`); }
  else { fail++; console.log(`FAIL  ${label}${detail ? `  — ${detail}` : ""}`); }
};
const near = (a: number, b: number, eps = 1e-6): boolean => Math.abs(a - b) <= eps;
const finite = (v: number): boolean => Number.isFinite(v);

check(CAPSULE_STATE_COUNT === 47 && AORA_STATES.length === 47, "47 states are covered");
check(near(CAPSULE.HW, 0.9) && near(CAPSULE.HL, 2.05) && near(CAPSULE.SEPARATION, 4.4),
  "official capsule constants are pinned");

const idle = capsuleShape(capsuleExprFor("dot"), 0);
check(near(idle.hw, 0.9) && near(idle.hl, 2.05), "idle capsule is 0.9 × 2.05 dot radii",
  `${idle.hw},${idle.hl}`);
check(near(idle.hw * 2, 1.8) && near(idle.hl * 2, 4.1), "capsule is 1.8 wide × 4.1 tall");
check(near(CAPSULE.SEPARATION, 4.4), "eye centres are 4.4 dot radii apart");

const wide = capsuleShape(capsuleExprFor("dotWide"), 0);
check(wide.hw > idle.hw && near(wide.hw, 1.55) && near(wide.hl, 1.85),
  "a startled capsule swells into the round dot");

const sleep = capsuleShape(capsuleExprFor("curve"), 0);
const sleeping = capsuleShape({ ...capsuleExprFor("curve"), shut: 1 }, 0);
check(sleeping.turn > 1.55 && sleeping.hw < 0.5 && sleeping.hl > 1.6,
  "a shut capsule lies flat instead of shrinking");
check(sleep.body.length > 0, "sleep still draws a body");

const happy = capsuleShape(capsuleExprFor("arch"), 0);
check(happy.hl > idle.hl && happy.turn > 0.2, "joy makes the capsule taller and leans the tops in");
const mad = capsuleShape(capsuleExprFor("mad"), 0);
check(mad.turn < -0.2, "anger leans the tops apart");
const sad = capsuleShape(capsuleExprFor("sad"), 0);
check(sad.tear !== null, "sadness carries a tear");

const cross = capsuleShape(capsuleExprFor("cross"), 0);
check(cross.body.length === 0 && cross.cross.length === 2, "refusing draws a cross, not a capsule");
const star = capsuleShape(capsuleExprFor("star"), 0);
check(star.body.length === 0 && star.star.length === 10, "celebrate draws a ten-point star");

const [left, right] = capsulePairFor("wink", 0);
check(left.lean > 0 && right.lean === 0, "wink is asymmetric: one smile, one open");

const closed = capsuleShape(capsuleExprFor("dot"), 1);
check(near(closed.squash, CAPSULE.BLINK_FLOOR), "a full blink squashes to the official floor");
const open = capsuleShape(capsuleExprFor("dot"), 0);
check(near(open.squash, 1), "no blink leaves the capsule at full height");

const outline = capsuleOutline(0.9, 2.05);
const xs = outline.map(([x]) => x), ys = outline.map(([, y]) => y);
check(near(Math.max(...xs) - Math.min(...xs), 1.8) && near(Math.max(...ys) - Math.min(...ys), 4.1),
  "capsuleOutline() spans 1.8 × 4.1 dot radii");

let bad = 0;
for (const state of AORA_STATES) {
  for (let i = 0; i < 120; i++) {
    const t = i / 30;
    const [a, b] = capsulePairFor(state, t);
    for (const s of [a, b]) {
      const shape = capsuleShape(s, (i % 7) / 6);
      if (![s.open, s.sc, s.round, s.lean, s.shut, s.px, s.py, s.x, s.star, s.tear,
        shape.hw, shape.hl, shape.turn, shape.squash].every(finite)) bad++;
      if (!shape.body.length && !shape.cross.length && !shape.star.length) bad++;
    }
  }
}
check(bad === 0, "every state stays finite and draws something", `${bad} bad frame(s)`);

const first = capsulePairFor("celebrate", 0)[0];
check(near(first.star, 1) || first.x > 0.02 || first.lean > 0,
  "the first frame follows the shipped static render");

const src = readFileSync(new URL("../../packages/web/src/TusFace.tsx", import.meta.url), "utf8");
check(/capsuleMode/.test(src) && /dataset\.renderer = legacyMode \? "legacy" : capsuleMode \? "capsule" : "aora"/.test(src),
  "TusFace switches to the capsule renderer by default");
check(/CAPSULE\.SEPARATION \/ 2\) \* dotR/.test(src), "TusFace places the two capsules 4.4 radii apart");
const capsuleBranch = src.slice(src.indexOf("} else if (capsuleMode) {"), src.indexOf("// ---- aora-bot curved strokes"));
check(!/shadowBlur|shadowColor/.test(capsuleBranch),
  "the capsule face is a flat solid feature layer, with no glow");
check(/AORA_STATE_RENDER\[state\]/.test(readFileSync(new URL("../../packages/web/src/aoraCapsule.ts", import.meta.url), "utf8")),
  "capsule expressions reuse the 47-state topology table");

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

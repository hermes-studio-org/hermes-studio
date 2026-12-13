import {
  aoraBlinkMsFor, aoraBodyTarget, aoraEyeForAt,
} from "../../packages/web/src/aoraMotion.ts";
import { AORA_STATES, AORA_STATE_RENDER } from "../../packages/web/src/aoraStrokes.ts";
import { MOODS } from "../../packages/web/src/tusMood.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ""}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ""}`); }
};
const finite = (v: number): boolean => Number.isFinite(v);

const moodSet = new Set(MOODS);
const aoraSet = new Set(AORA_STATES);
check("the mood table and the aora table name the same 47 states",
  moodSet.size === 47 && aoraSet.size === 47 && MOODS.every((m) => aoraSet.has(m)) && AORA_STATES.every((s) => moodSet.has(s as never)));

const samples = [0, 0.17, 0.33, 0.5, 0.83, 1.2, 2.4, 4.1];
for (const state of AORA_STATES) {
  const frames = samples.map((clock) => aoraBodyTarget(state, { t: clock, clock }));
  check(`${state}: body target stays finite`, frames.every((f) => finite(f.tilt) && finite(f.x) && finite(f.y) && finite(f.squash)));
  check(`${state}: squash stays in the shaped range`, frames.every((f) => f.squash > 0.75 && f.squash < 1.2));
}

const at = (state: typeof AORA_STATES[number], clock: number): ReturnType<typeof aoraBodyTarget> =>
  aoraBodyTarget(state, { t: clock, clock });

check("bouncing really leaves the ground", at("bouncing", 0.333).y < -10);
check("excited hops, but lower than bouncing", at("excited", 0.227).y < -5 && at("excited", 0.227).y > at("bouncing", 0.333).y);
check("playful swings sideways", Math.abs(at("playful", 0.9).x) > 2 && Math.abs(at("playful", 0.9).tilt) > 2);
check("refusing shakes on entry", at("refusing", 0.16).x <= -8 && at("refusing", 0.32).x >= 7);
check("dragging travels both ways", at("dragging", 0.5).x < 0 && at("dragging", 2.2).x > 0);
check("spawning arrives from above", at("spawning", 0).y < -10 && Math.abs(at("spawning", 0.6).y) < 2);
check("scared is a fast tremor", Math.abs(at("scared", 0.1).tilt - at("scared", 0.15).tilt) > 0.2);

const topsAt = (state: typeof AORA_STATES[number], elapsed: number): string => aoraEyeForAt(state, elapsed).top;
check("scan cycles its gaze", topsAt("scan", 0) !== topsAt("scan", 1));
check("celebrate cycles four expressions", new Set([0, 0.8, 1.6, 2.4].map((t) => topsAt("celebrate", t))).size >= 3);
check("progress holds one expression", topsAt("progress", 0) === topsAt("progress", 4));
check("the first frame is the shipped static render", topsAt("bouncing", 0) === AORA_STATE_RENDER.bouncing.top);
check("every state resolves to a native top", AORA_STATES.every((s) => AORA_STATE_RENDER[s] && AORA_STATE_RENDER[s].top));

check("sad never blinks", aoraBlinkMsFor("sad") === null);
check("sleep never blinks", aoraBlinkMsFor("sleep") === null);
check("excited blinks faster than idle", (aoraBlinkMsFor("excited")![0] < aoraBlinkMsFor("idle")![0]));
check("alerting blinks slowly", (aoraBlinkMsFor("alerting")![0] > aoraBlinkMsFor("idle")![0]));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;

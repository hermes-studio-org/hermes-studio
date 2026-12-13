// TDD for the aora-bot stroke port. Run with: npx tsx scripts/qa/aora-strokes.mts
// RED first: this file imports a module that does not exist yet, then pins the
// contract we need — full state coverage, real curved strokes, and a rollback seam.
import { readFileSync } from "node:fs";
import {
  AORA_STATES, AORA_STATE_LABELS, AORA_STATE_EYES, AORA_STATE_MOUTHS,
  AORA_STATE_RENDER, AORA_EYE_TOPOLOGIES, AORA_MOUTHS, aoraDotBoost, aoraEyeFor,
  eyeOutline, mouthOutline,
} from "../../packages/web/src/aoraStrokes.js";
import { readEmoTags } from "../../packages/web/src/tusMood.js";

let pass = 0, fail = 0;
const check = (ok: boolean, label: string, detail = ""): void => {
  if (ok) { pass++; console.log(`PASS  ${label}`); }
  else { fail++; console.log(`FAIL  ${label}${detail ? `  — ${detail}` : ""}`); }
};

// 1) Every aora state is present, plus our three ids aora has no state for.
//    (47 = 44 aora states merged onto our names + lookLeft/lookRight/error.)
{
  check(AORA_STATES.length === 47, "44 aora states + 3 ours = 47", `got ${AORA_STATES.length}`);
  check(new Set(AORA_STATES).size === AORA_STATES.length, "state ids unique");
  const required = ["bored", "waking", "powering-down", "reading", "writing", "progress",
    "radar", "orbit", "uploading", "sending", "receiving", "messaging", "spawning",
    "composing", "dragging", "excited", "laughing", "playful", "proud", "celebrate",
    "bouncing", "suspicious", "scared", "humming", "alerting", "notifying", "refusing"];
  const missing = required.filter((s) => !(AORA_STATES as readonly string[]).includes(s));
  check(missing.length === 0, "all 27 aora-only states are present", missing.join(","));
  const ours = ["lookLeft", "lookRight", "error"];
  check(ours.every((s) => (AORA_STATES as readonly string[]).includes(s)), "our 3 unmapped ids survive");
  const labelIssues = AORA_STATES.filter((s) => {
    const v = AORA_STATE_LABELS[s as keyof typeof AORA_STATE_LABELS];
    return typeof v !== "string" || !/[\u4e00-\u9fff]/.test(v);
  });
  check(labelIssues.length === 0, "every state has a Chinese label", labelIssues.join(","));
}

// 2) Every state resolves to a real eye stroke and a real mouth spec.
{
  const noEye = AORA_STATES.filter((s) => !AORA_STATE_EYES[s as keyof typeof AORA_STATE_EYES]);
  const noMouth = AORA_STATES.filter((s) => !AORA_STATE_MOUTHS[s as keyof typeof AORA_STATE_MOUTHS]);
  check(noEye.length === 0, "every state has an eye topology", noEye.join(","));
  check(noMouth.length === 0, "every state has a mouth id", noMouth.join(","));
  const badEye = AORA_STATES.filter((s) => {
    const id = AORA_STATE_EYES[s as keyof typeof AORA_STATE_EYES];
    return !AORA_EYE_TOPOLOGIES[id as keyof typeof AORA_EYE_TOPOLOGIES];
  });
  check(badEye.length === 0, "every state eye id exists in the topology table", badEye.join(","));
  const badMouth = AORA_STATES.filter((s) => {
    const id = AORA_STATE_MOUTHS[s as keyof typeof AORA_STATE_MOUTHS];
    return !AORA_MOUTHS[id as keyof typeof AORA_MOUTHS];
  });
  check(badMouth.length === 0, "every state mouth id exists", badMouth.join(","));
}

// 3) A curved stroke is a closed polyline with an actual sideways bow — this is
//    the difference from our old capsule, which had no `bend` channel at all.
{
  const happy = eyeOutline(AORA_EYE_TOPOLOGIES.arch[0], 20);
  const neutral = eyeOutline(AORA_EYE_TOPOLOGIES.dot[0], 20);
  const flat = eyeOutline({ ...AORA_EYE_TOPOLOGIES.arch[0], bend: 0 }, 20);
  const yRange = (p: readonly (readonly [number, number])[]): number =>
    Math.max(...p.map((q) => q[1])) - Math.min(...p.map((q) => q[1]));
  check(happy.length > 40 && neutral.length > 40, "eye outline is a dense closed polyline");
  check(happy.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)), "outline has no NaN");
  check(yRange(happy) > yRange(flat) * 1.5, "bend really bows the centreline",
    `${yRange(happy).toFixed(1)} vs flat ${yRange(flat).toFixed(1)}`);
  const angry = eyeOutline(AORA_EYE_TOPOLOGIES.mad[0], 20);
  check(angry.some(([x, y]) => Math.abs(x) > 1 && Math.abs(y) > 1), "angry eye has a real slanted brow stroke");
  const mouth = mouthOutline(AORA_MOUTHS.cat, 20);
  check(mouth.length > 20 && mouth.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)),
    "cat mouth is a finite closed outline");
}

// 4) The three moods the operator called out must not collapse to one primitive.
{
  const key = (s: string) => {
    const id = AORA_STATE_EYES[s as keyof typeof AORA_STATE_EYES];
    return JSON.stringify(AORA_EYE_TOPOLOGIES[id as keyof typeof AORA_EYE_TOPOLOGIES]);
  };
  check(key("working") !== key("happy") && key("happy") !== key("angry")
    && key("working") !== key("angry"), "working / happy / angry use three different strokes",
    `${key("working")} | ${key("happy")} | ${key("angry")}`);
}

// 5) Dark ball, light strokes, no mouth: source-shape RED so a later pass
//    cannot quietly reintroduce the white ball or the mouth the operator rejected.
{
  const src = readFileSync(new URL("../../packages/web/src/TusFace.tsx", import.meta.url), "utf8");
  check(/addColorStop\(0,\s*"#31383f"\)/.test(src)
    && /addColorStop\(1,\s*"#0a0c0f"\)/.test(src)
    && !/#ffffff/.test(src) && !/#dfe4e8/.test(src), "ball is back to the dark gradient");
  check(/"255,255,255"/.test(src) && !/"24,28,34"/.test(src) && !/"190,45,45"/.test(src),
    "strokes are light on the dark ball again");
  check(!/mouthOutline\(/.test(src) && !/AORA_STATE_MOUTHS/.test(src) && !/AORA_MOUTHS/.test(src),
    "the aora renderer draws no mouth");
  check(/rgba\(255,255,255,0\.12\)/.test(src), "top rim is the old white highlight");
  check(/rgba\(15,20,26,0\.30\)/.test(src), "contact shadow is back to the old weight");
  const yScaleUses = (src.match(/baseEh = Math\.max\(1, eye\.h \* k \* eye\.yScale\)/g) ?? []).length;
  check(yScaleUses === 1, "only the legacy capsule renderer squashes by eye.yScale",
    `${yScaleUses} occurrence(s)`);
  check(/const blinkSquash = blink > 0/.test(src) && /const moodSquash = mood === "drowsy"/.test(src),
    "the aora renderer decouples shape height from the old per-mood yScale");
  check(/legacyMode/.test(src) && /dataset\.renderer/.test(src),
    "the legacy renderer is still reachable behind a flag");
}

// 6) Static faces must actually differ: aora's first frame reuses `dot`/`arch`
//    across many late states, which reads as no change on a 39px caption face.
{
  const sig = (s: string) => {
    const r = aoraEyeFor(s as (typeof AORA_STATES)[number]);
    return `${r.top}|${r.scale ?? 1}|${r.tilt ?? 0}`;
  };
  const sigs = new Set(AORA_STATES.map(sig));
  check(sigs.size === AORA_STATES.length, "all 47 states have a distinct static render signature",
    `${sigs.size}/${AORA_STATES.length}`);
  check(AORA_STATES.every((s) => !!AORA_STATE_RENDER[s]), "every state has a render entry");
  check(AORA_STATES.every((s) => !!AORA_EYE_TOPOLOGIES[aoraEyeFor(s).top]),
    "every render top is one of aora's native strokes");
  check(["uploading", "sending", "receiving", "messaging", "spawning", "composing",
    "dragging", "excited", "laughing", "playful", "proud", "alerting", "notifying"]
    .every((s, i, all) => all.indexOf(s) === i && new Set(all.map(sig)).size === all.length),
  "the late 13 states no longer collapse into one dot face");
  check(readEmoTags("[emo:thinking]")[0] === "focus", "thinking tag reaches focus, not the old sad alias");
}

// 7) Pure dots must stay readable at caption size. The fit box is the old
//    capsule's 30×59 slot; an unboosted round dot only gets 27 px of it.
{
  check(aoraDotBoost("dot") >= 1.5 && aoraDotBoost("dotLeft") >= 1.5,
    "the pure-dot family is enlarged for readability");
  check(aoraDotBoost("arch") === 1 && aoraDotBoost("cross") === 1 && aoraDotBoost("sad") === 1,
    "arcs, crosses and brows keep their native size");
  check(/aoraDotBoost\(render\.top\)/.test(readFileSync(
    new URL("../../packages/web/src/TusFace.tsx", import.meta.url), "utf8")),
  "the aora renderer applies the dot boost");
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

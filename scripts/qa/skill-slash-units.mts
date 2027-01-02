/** Unit guards for the composer skill picker (the pure half of 0.78.0). */
import assert from "node:assert/strict";
import {
  composeSkillPrompt, skillCommands, skillOriginLabel, skillPaletteMatches, splitLeadingSkills,
} from "../../packages/web/src/composerSkills";

const commands = [
  { name: "help", description: "Show help" },
  { name: "research", description: "Research a topic deeply", kind: "skill" as const, origin: "local", usage: 7 },
  { name: "review", description: "Review the current change", kind: "skill" as const, origin: "bundled", usage: 2 },
  { name: "release", description: "Run the release checks", kind: "skill" as const, origin: "hub", usage: 9 },
];
const skills = skillCommands(commands);
assert.deepEqual(skills.map((s) => s.name), ["research", "review", "release"], "transport commands stay out");

assert.deepEqual(skillPaletteMatches(skills, "").map((s) => s.name), ["release", "research", "review"], "most used first");
assert.deepEqual(skillPaletteMatches(skills, "review").map((s) => s.name), ["review"], "name search");
assert.deepEqual(skillPaletteMatches(skills, "topic").map((s) => s.name), ["research"], "description search");
assert.deepEqual(skillPaletteMatches(skills, "re").map((s) => s.name), ["release", "research", "review"], "prefix wins before usage");

assert.equal(composeSkillPrompt(["research"], "  fix it  "), "/research fix it");
assert.equal(composeSkillPrompt(["research", "review"], "fix it"), "/research /review fix it");
assert.equal(composeSkillPrompt(["research"], ""), "/research");

const names = new Set(["research", "review"]);
assert.deepEqual(splitLeadingSkills("/research fix it", names), { skills: ["research"], rest: "fix it" });
assert.deepEqual(splitLeadingSkills("/research /review fix it", names), { skills: ["research", "review"], rest: "fix it" });
assert.deepEqual(splitLeadingSkills("/Review\nfix it", names), { skills: ["Review"], rest: "fix it" });
assert.deepEqual(splitLeadingSkills("/research-notes fix it", names), { skills: [], rest: "/research-notes fix it" });
assert.deepEqual(splitLeadingSkills("/unknown /research fix it", names), { skills: [], rest: "/unknown /research fix it" });
assert.deepEqual(splitLeadingSkills("fix /research it", names), { skills: [], rest: "fix /research it" });
assert.equal(skillOriginLabel("local"), "agent");
assert.equal(skillOriginLabel("hub"), "hub");

console.log("skill-slash-units: pass");

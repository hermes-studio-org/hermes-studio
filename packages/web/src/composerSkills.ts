/** Skill selection in the composer.
 *
 * Hermes advertises installed skills as slash commands whose `kind === "skill"`; this module is
 * the pure half of the picker: split them from transport commands, rank/search them, build the
 * `/skill-a /skill-b task` prompt Hermes dispatches, and recognize leading skill chips in a
 * transcript. No DOM / React here, so the QA units can exercise every edge directly.
 */
import type { AvailableCommandView } from "../../shared/src/index";

export type SkillCommand = AvailableCommandView & { kind: "skill" };

export function skillCommands(commands: readonly AvailableCommandView[]): SkillCommand[] {
  return commands.filter((c): c is SkillCommand => c.kind === "skill");
}

/** Skills whose name or description matches; most-used first (name as the stable tie-break). */
export function skillPaletteMatches(skills: readonly SkillCommand[], query: string): SkillCommand[] {
  const needle = query.trim().toLowerCase();
  const matches = needle
    ? skills.filter((s) => s.name.toLowerCase().includes(needle)
        || (s.description ?? "").toLowerCase().includes(needle))
    : [...skills];
  return matches.sort((a, b) => {
    if (needle && !a.name.toLowerCase().startsWith(needle) && b.name.toLowerCase().startsWith(needle)) return 1;
    if (needle && a.name.toLowerCase().startsWith(needle) && !b.name.toLowerCase().startsWith(needle)) return -1;
    return (b.usage ?? 0) - (a.usage ?? 0) || a.name.localeCompare(b.name);
  }).slice(0, 40);
}

/** The explicit invocation prefix Hermes parses; the operator's text follows it unchanged. */
export function composeSkillPrompt(skills: readonly string[], text: string): string {
  return [...skills.map((s) => `/${s}`), text.trim()].filter(Boolean).join(" ");
}

/** Leading `/skill` tokens from a sent user message, split off for chip rendering. */
export function splitLeadingSkills(text: string, names: ReadonlySet<string>): { skills: string[]; rest: string } {
  const lowered = new Set([...names].map((n) => n.toLowerCase()));
  const skills: string[] = [];
  let index = 0;
  const source = text;
  while (index < source.length) {
    const match = /^\/([A-Za-z0-9_-]+)(?=\s|$)/.exec(source.slice(index));
    if (!match || !lowered.has(match[1].toLowerCase())) break;
    skills.push(match[1]);
    index += match[0].length;
    while (index < source.length && /\s/.test(source[index])) index++;
  }
  return { skills, rest: source.slice(index).trimStart() };
}

/** A skill button / picker label: `local` provenance is shown as `agent` like the skills page. */
export function skillOriginLabel(origin: string | undefined): string {
  if (!origin) return "";
  return origin === "local" ? "agent" : origin;
}

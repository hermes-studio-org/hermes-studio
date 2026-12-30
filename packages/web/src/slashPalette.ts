/** Filter the agent's own slash commands for the composer palette.
 *
 * The list is NOT capped to a handful: commands such as `/goal` are appended by the backend after
 * the built-ins, and an 8-row cap made `/goal` invisible from a bare `/`. The palette has a
 * max-height + scroll container, so keep the full filtered list (bounded generously).
 */
export function slashPaletteMatches<T extends { name: string }>(commands: readonly T[], query: string): T[] {
  const needle = query.toLowerCase();
  return commands.filter((c) => c.name.toLowerCase().includes(needle)).slice(0, 40);
}

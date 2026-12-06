## Highlights

- Add a lightweight tool/skill usage preview: one click on the composer row opens an upward popover with per-item usage counts and same-panel detail — no new tab.
- Fixed explicit voice learning mistaking a prefix mismatch for a whole-utterance correction.

## Changes

- **Usage preview popover.** A small trigger above the composer opens a popover showing which skills and tools (including MCP tools) were used and how often, over three ranges: this session, the last turn, the last day. Tapping a row switches to its detail inside the same popover. Skill detail renders the existing SKILL.md; tool detail shows the tool description, its input schema, and one real call's input/output.
- **Real tool schemas.** The fork now pushes each session's tool inventory (name, description, inputSchema, MCP server) over ACP at session open; the cockpit caches it behind a read-only query endpoint. Full input schemas are preserved and MCP servers are derived from `mcp__` tool names.
- **Server-side aggregation.** A read-only endpoint aggregates tool/skill frequencies server-side so a page reload or a second device sees identical numbers; a `created_at` index keeps the last-day range fast. Skills counted are explicit `skill_view` calls only — auto-injected skills emit no event and are not counted (noted in the UI).
- **Voice learning fix.** When the operator explicitly teaches a correction with a leading phrase, a mismatch with that phrase no longer falls back to learning the whole utterance; each dictation start clears the pending original.

## Fixes

- Voice: explicit-learning prefix mismatch no longer learns the whole utterance; normal whole-utterance dictation is unchanged.

## Notes

- Install: `npx hermes-studio@0.43.0` · `npm i -g hermes-studio@0.43.0`
- Fork integration build: `studio/v0.23.0/merge-20261206-1338` (from `studio/v0.23.0/merge-20261201-1913`); Hermes base v0.23.0 unchanged.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.42.1...v0.43.0

## Fixes

- Skill details in the tool/skill usage preview now load through the session's own backend home and profile. Selecting a skill shows its `SKILL.md` in the same panel instead of a read error.
- The gateway restart button no longer reports a false failure when the gateway defers shutdown to drain active turns. An accepted restart is reported as "accepted, applied shortly" and can be safely left alone.
- The server's CLI wait budget is derived from the gateway's configured turn-drain and cron-drain settings instead of a fixed 90-second timeout, so a long drain cannot be mistaken for a failed restart.

## Notes

- Install: `npx hermes-studio@0.44.1` or `npm i -g hermes-studio@0.44.1`.
- Fork build: this release has no new fork build; the pin from v0.44.0 is unchanged.
- Restart: this release changes the server. Restart the cockpit (`:8788`) for the session-scoped skill route and the new restart receipt to take effect; running sessions briefly disconnect and resume.
- Validation: `gateway-restart` 20/20, `skill-scope-units` 4/4, `session-skill-content` 6/6 including a real-browser click-through, `tool-usage-units` 14/14, `skills-page-sweep` 27/27; typecheck and build clean. Both fixes were mutation-checked back to red and restored.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.44.0...v0.44.1

---

Internal readback to be appended after release.

## Fixes

- Skill details in the composer usage preview now open when the configured Hermes command is a shell wrapper. The server falls back through the command's install directory to that install's launcher, then to its bundled Python, and reports every failed candidate instead of a bare JSON error. The previous release fixed the session scope but not this detection path.
- The settings skill list no longer stays on a stale read error with zero rows after switching to a working home/profile. Only the newest scope request may update the list.
- The usage preview now opens on 最近一天 (last day), with the range chips ordered 最近一天 / 最近一轮 / 本会话.

## Notes

- Install: `npx hermes-studio@0.44.2` or `npm i -g hermes-studio@0.44.2`.
- Fork build: this release has no new fork build; the pin from v0.44.1 (`studio/v0.23.0/merge-20261206-1338`) is unchanged.
- Restart: this release changes the server. Restart the cockpit (`:8788`) for the new runtime resolver to take effect; running sessions briefly disconnect and resume.
- Validation: verified on the DEV instance (`:8901`) against the real `~/.hermes` in a real browser — the popover rendered the actual `SKILL.md`, and the settings skill page listed 97 skills. Units: `skill-runtime-units` 6/6, `session-skill-content` 8/8, `skills-page-sweep` 27/27, `tool-usage-units` 14/14, `gateway-restart` 21/21; typecheck and build clean. Disabling the install-directory fallback turns the wrapper stub red.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.44.1...v0.44.2

---

Internal readback to be appended after release.

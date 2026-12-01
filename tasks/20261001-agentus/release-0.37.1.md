## Fixes

- `session messages` read the OLDEST 2000 rows of a session. Any transcript longer than that could never show its newest messages, and `meta.available` sat at 2000 no matter how long the session actually was.
- The source window is now the newest bounded tail: rows without a role filter come from `messagesTail`, and `--role` / `--user` queries ask the store for the newest rows of that kind directly. The 40-row default cap, complete single messages, and the `--full` rejection are unchanged.
- `meta.available` is now the whole session row count; `meta.window` reports how many rows this call actually read. A byte-budget-short page therefore reads as a short window, not a short session. Capabilities and the cockpit skill document the new fields.

## Notes

- Install: `npx hermes-studio@0.37.1` or `npm i -g hermes-studio@0.37.1`.
- Fork build: this release has no new fork build. It keeps the v0.37.0 pin `studio/v0.23.0/merge-20261201-1913`; the increment is entirely in the cockpit.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.37.0...v0.37.1

## Upgrading

This version changes server-side message reads. Restart `:8788` for the new window semantics to take effect; running sessions are interrupted briefly and resume afterwards. Hard-refresh the browser only if the front-end asset changed. No gateway or fork restart is required.

---

发布回读（内部记录，不进 Release 正文）：待填。

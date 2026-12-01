## Highlights

- Set a backend's default permission mode from the CLI and directly from the backend list card.
- `hermes-studio backend list` and `backend mode` give operators a scriptable way to manage defaults.
- The cockpit skill now documents the one-turn boundary of `--reply-on-done` receipts.

## Changes

- Added the `backend` noun: `backend list` shows each row's current default mode, and `backend mode <id> <mode|--clear>` changes it. Mode ids come from each row's handshake cache, never a hardcoded list. The CLI reads the full row and sends a minimal `PATCH /api/backends/:id` with only `defaultMode`, so cmd, args, env, home, profile, notes, health, and handshake data survive. It re-reads the row after writing and exits non-zero on failure.
- Backend configuration verbs are operator-only. In-session agents are refused with `agents_may_not_configure_backend` before authentication, including on mistyped verbs; operators using the cockpit data directory are not refused. Capabilities and launcher help advertise the two new commands.
- Backend list cards now carry an inline permission-mode selector beside the mode label. It reuses the row's advertised modes, saves immediately with a whole-row update, disables while the editor is open or any row action is busy, keeps stale modes visible without writing them back, and confirms success with a toast.
- Updated `skills/hermes-studio-cockpit/SKILL.md`: added the backend commands, aligned `session messages` with the 0.35.0 “last N complete messages, never truncated” contract, listed `voice-hotwords` as agent-writable ASR hotwords, and clarified that one `--reply-on-done` receipt covers exactly one `turnSeq`: later background/sub-agent turns are not re-pushed, silence is not proof of no work, and a received receipt may be intermediate. `session messages <id>` remains the way to check the actual outcome.

## Notes

- Install: `npx hermes-studio@0.36.0` or `npm i -g hermes-studio@0.36.0`.
- Fork build: this release has no new fork build. It keeps the v0.35.0 pin `studio/v0.23.0/merge-20261201-1913`; the increment is entirely in the cockpit.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.35.0...v0.36.0

## Upgrading

This version changes server-side capabilities and adds a CLI-managed backend field. Restart `:8788` so the new capability entries are served; running sessions are interrupted briefly and resume afterwards. Hard-refresh the browser to pick up the new frontend asset. No gateway or fork restart is required.

---

发布回读（内部记录，不进 Release 正文）：待填。

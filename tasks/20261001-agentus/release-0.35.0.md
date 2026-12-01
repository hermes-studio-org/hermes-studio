## Highlights

- Manage speech recognition (ASR) voice hotwords from the CLI — correct words the recogniser gets wrong.
- `session messages` now returns complete messages by default; the `--full` flag is gone.
- A cold-slot reply-on-done wake no longer replays its last spoken paragraph aloud.

## Changes

- Added `voice-hotwords list|add|remove|set` (ASR hotwords that correct words the recogniser gets wrong). Words come from arguments, `--file`, or stdin, with `@path` expanding only when the file exists. Lowercase dedupe, weights 1–5 (6–49 collapse to 5) or 50, 60-character limit, and default weight 4 are enforced server-side. Writes are compare-and-swap against the settings page (`code:conflict` on a concurrent edit), print before → after, support `--dry-run`, and are open to agents — there is no operator-only write gate and no `hotwords` alias.
- `session messages` returns the last 40 complete messages by default; `--tail` still bounds the row count. The v0.34.0-only `--full` flag and the 600-character per-message cut are removed; passing `--full` or `full=1` is now `bad_request`. `HERMES_STUDIO_MESSAGE_CHARS` no longer applies, while `HERMES_STUDIO_MESSAGES_TAIL_MAX` remains as the row-budget knob.
- Added the `/api/cockpit/voice-hotwords` data route, four capabilities entries, launcher and agent-manual command tables, and an isolated CLI CRUD sweep.

## Fixes

- Auto-read deduplicated only by message key. Waking a cold session after a reply-on-done rebuilds the transcript from a full replay and gives id-less rows fresh `anon@N` keys, so the already-spoken last paragraph was read again. `shouldAutoRead` now also remembers a bounded set of recently spoken texts **for id-less rows only** (after `stripEmoTags`), so a replayed paragraph is skipped while stable-keyed messages still read normally — even when two turns or two sessions happen to say the same thing. The regression assertion is red on the previous implementation and green on this one.

## Notes

- Install: `npx hermes-studio@0.35.0` or `npm i -g hermes-studio@0.35.0`.
- Fork build: this release has no new fork build. It keeps the v0.34.0 pin `studio/v0.23.0/merge-20261201-1913`; the increment is entirely in the cockpit.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.34.0...v0.35.0

## Upgrading

This version changes server-side routes and capabilities. Restart `:8788` for the new `/api/cockpit/voice-hotwords` route and the updated capabilities to take effect; running sessions are interrupted briefly and resume afterwards. Hard-refresh the browser to pick up the new frontend asset. No gateway or fork restart is required.

---

发布回读（内部记录，不进 Release 正文）：待填。

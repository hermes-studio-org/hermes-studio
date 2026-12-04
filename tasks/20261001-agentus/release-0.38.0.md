## Features

- Voice hotword capacity is unlocked from 200 to the vendor ceiling of 2000, while the default stays at 100 so quality is not traded for volume. Fixed weight-50 super hotwords are capped at 50; any excess is demoted to weight 5 with a warning instead of failing the recognition request.
- Explicit learning: the cockpit now snapshots the ASR transcript before the dictation state is consumed and forwards `{sessionId, original, corrected}` when the operator sends the edited text. The server owns the authoritative diff and reuses the shared hotword filters, so the browser has no second copy of the word rules. Learned terms are stored separately in `settings.voice.correctedHotwords` at weight 4 (never 50), each with its source session and timestamp, and are individually undoable in Settings. `origin: "corrected"` is exposed by `GET /api/voice/hotwords` and `voice-hotwords list --effective`.
- Dynamic hotword mining is expanded: the current session window grows from 40 to 80 turns, other open sessions from 8 to 12, and the character budget from 24k to 40k. Scoring is occurrences + user-typed bonus + recent-10-turns bonus; `score >= 5` maps to weight 5, otherwise 4, never 50. A one-occurrence proper noun typed by the operator can qualify; a one-off word from model prose still needs two occurrences. Stopwords, base16 ids, fenced code, tool calls and thought rows remain excluded.

## Notes

- Fixed hotwords and the `voice-hotwords` CLI are unchanged; corrected is an additional source label only. No precompiled vocabulary library was introduced.
- Install: `npx hermes-studio@0.38.0` or `npm i -g hermes-studio@0.38.0`.
- Fork build: no new fork build in this release. Pin remains `studio/v0.23.0/merge-20261201-1913`; the increment is entirely in the cockpit server/web.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.37.2...v0.38.0

## Upgrading

This release changes both the server and web packages, and the root package version is bumped, so `dev.sh promote` will restart `:8788` and briefly interrupt live slots. Hard-refresh the browser after promote to pick up the new asset. The gateway and fork do not need a restart for this version.

## Summary

Documentation correction to the bundled cockpit skill. No runtime code changed in this release. Version 0.47.0 shipped with a stale statement saying completion notices never carried the answer body; that statement contradicted the server contract and is corrected here. A GitHub Release for v0.47.0 is intentionally not created.

## Changes

- Corrected the bundled `hermes-studio-cockpit` skill (v1.4.1): a 【完成回推】 carries the target's last agent text of the turn, not just the duration and id. The documented default is 5000 characters, overridable with `HERMES_STUDIO_REPLY_BODY_MAX`, and truncation is marked in the notice.
- Replaced the instruction to always re-read `session messages <id>` for the outcome: read the answer from the notice first; re-read the target only when the full stream is needed or the notice marks the body truncated. The unchanged row-count rules for `session messages` were kept intact.
- No CLI, server, web or Main Bot preset change. The v0.47.0 runtime is carried forward unchanged.

## Verification

- Full text scan of the bundled skill for the stale assumptions (`never the answer body`, `always read session messages`, `duration and id`) returns no matches.
- `session-skill-content` 8 passed, 0 failed.
- `typecheck`, `build`, `lint`, `test`, `main-bot-preset` and `main-bot-sweep` were green for the carried-forward v0.47.0 runtime.
- No promote, no `:8788` restart, no gateway or live change.

## Notes

- No new Hermes fork build in this release. The Studio build pin remains `studio/v1.0.1/merge-20261212-1105`.
- `v0.47.0` remains published on npm and must not be republished; this patch is published as `0.47.1`.
- Install with `npx hermes-studio@0.47.1` or `npm i -g hermes-studio@0.47.1`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.47.0...v0.47.1

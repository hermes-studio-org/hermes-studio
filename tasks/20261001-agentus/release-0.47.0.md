## Summary

Main Bot now ships an approved, self-contained operating manual and a read-only CLI window onto that manual. An untouched copy of the previous default (0.46.x) is upgraded on startup; operator edits are never overwritten. No Hermes fork change is included in this release.

## Changes

- Replaced the built-in `MAIN_BOT_AGENTS_MD` with the operator-approved 0.47.0 text. It defines Main Bot as a coordinator, spells out dispatch/reply rules, records the known `target_busy`, `--wake` and `--interrupt` semantics, and adds a section for proposing durable rule updates.
- Added `MAIN_BOT_AGENTS_MD_V2` (the 0.46.x four-section copy) and upgraded `ensureMainBot()` so an exact byte match with either V1 (0.18.0) or V2 is promoted to the new default. Any file that differs by even one byte is left untouched.
- Added the read-only CLI command `hermes-studio main-bot preset` and `main-bot preset --diff`. The first prints the shipped preset with a version/date header; the second emits a standard unified diff against `<data>/main-bot/AGENTS.md`, with a human message when that file does not exist. No `--write` / `--reset` entry point is provided. The command uses the existing cockpit agent/operator credential; no new authentication path was added.
- Synced `capabilities`, the CLI usage text, and the bundled cockpit skill document (`hermes-studio-cockpit` v1.4.0) with the new command.
- Removed the empty 「团队」 rail section and the inline 「常驻总控」 hint from the Main Bot row; the rail now runs navigation → Main Bot → New Session → search → sessions → archive → footer without a leftover divider or gap.

## Verification

- Upgrade chain (`npm run main-bot-preset`, 13/13): exact V1 → new text; exact V2 → new text; a one-line user edit stays byte-identical; fresh install seeds the new text.
- Existing Main Bot lifecycle (`npm run main-bot-sweep`, 78 passed, 0 failed): creation, file mode 0600, no overwrite of edits, recreation after deletion, rail pinning and dispatch gate all unchanged.
- CLI contract: full preset output carries `# 版本: 0.47.0` / `# 日期: 2026-12-12`; `--diff` is empty when the local file equals the preset, emits a unified diff when it differs, and gives a plain-language hint when the file is missing; `--write` is rejected; `capabilities` advertises the command.
- Dev instance `:8901`: restarted on this tree, `POST /api/main-bot` upgraded the existing preset from 651 to 1,606 characters, and the resulting file is byte-identical to the approved copy. `node bin/cli.mjs main-bot preset` on dev reports version 0.47.0 and `--diff` returns zero bytes.
- Full regression: `typecheck`, `build`, `lint`, `test` all passed; `cockpit-session-verbs-sweep` 30/0; `session-list-paging` 23/0; `rail-nav-dom` 25/0; `rail-contrast-sweep` 42/0; `rail-live-sweep` 16/0.
- Known pre-existing environment failures, unchanged by this release: `rail-sweep` 59 passed / 14 failed (fold storage, auto-read storage, menu items and new-session dialog under the headless browser fixture); `rail-archive-sweep` 15 ok / 1 failed (stale fold-key pruning). The new team-removal assertions in `rail-sweep` pass.

## Notes

- No new Hermes fork build in this release. The Studio build pin remains `studio/v1.0.1/merge-20261212-1105`.
- This release changes server-side code, so an installed cockpit must restart its Studio service to load the new preset and CLI route. It does not promote or restart the operator's live instance; live promotion remains a separate operator-authorized step.
- Install with `npx hermes-studio@0.47.0` or `npm i -g hermes-studio@0.47.0`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.46.3...v0.47.0

## Highlights

- Read a whole session transcript on demand with `session messages --full`; the default compact view stays unchanged.
- Stop now hits the turn that is actually running: a queued prompt can no longer be withdrawn by `session/cancel`.
- The integration fork build is pinned to a new tagged build that carries the cancel-addressing fix.

## Changes

- `session messages --full` returns the complete filtered transcript, past the old 40-row and 600-character cuts and the 2,000-row source window. It still filters by role before reading, and refuses to be combined with `--tail`.
- The response `meta` now reports `chars`, the exact size of the returned text, so a caller can price the prompt before pasting it. `meta.full` and `meta.capped/filtered/available` reflect the chosen mode.
- Two environment knobs tune the default reader without changing shipped defaults: `HERMES_STUDIO_MESSAGES_TAIL_MAX` (default 40) and `HERMES_STUDIO_MESSAGE_CHARS` (default 600). Invalid values fall back to the default; `--full` ignores both by design.

## Fixes

- ACP `session/cancel` no longer withdraws a still-queued admission. It reads the receipt first: queued inputs are left intact and the stop targets the session's current execution generation; when no generation is running it answers `nothing_to_stop` instead of silently dropping the text.
- The started-turn cancel path keeps its old generation fence: `prompt.cancel` plus a stale-generation recheck of the same admission, never a newer one.
- Corrected the previous release note to name the pinned fork build explicitly.

## Notes

- **New fork build**: integration build pin moves from `studio/v0.23.0/merge-20261130-0940` to `studio/v0.23.0/merge-20261201-1913` on Hermes `v0.23.0`. The fork carries only the queued-cancel addressing fix; no base cutover.
- **No live deployment was performed for this release.** It ships as a Release + package only.
- `nothing_to_stop` is surfaced on the gateway side; ACP `session/cancel` is a notification, so an editor may not display it. A generation replaced between the receipt read and the interrupt is intentionally a no-op — the same one-shot fence used for foreign turns — rather than retargeting a successor turn.
- Install: `npx hermes-studio@0.34.0` / `npm i -g hermes-studio@0.34.0`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.33.0...v0.34.0

## Upgrading

- **Restart required**: this release changes the cockpit server/CLI and bumps the root package, so a running `:8788` must be restarted to serve the new commands.
- **The fork fix needs a separate process restart**: update the fork checkout/tag pin first, then restart the Hermes gateway (or any ACP host loading the fork) so the new `session/cancel` code is imported. Sessions started before the restart keep the old imported module.
- After restarting, verify `/healthz` returns `ok:true`, `/api/version` reports the new commit, and `hermes-studio session messages <id> --full` is accepted by the CLI.
- In-flight cockpit sessions are interrupted and resume automatically. Gateway restart follows the operator's normal procedure; no base cutover or session adoption is required for this release.

---

## 发布回读（内部账目，不上传）

（待填：fork tag / tag object / npm shasum / CI / 闸门 / issue 关闭 / 记录 commit）

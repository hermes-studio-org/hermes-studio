## Highlights

- A completion receipt now means the whole dispatch chain has gone idle, not merely that one ACP turn ended — subagent work is no longer reported as done while it is still running.
- Pending receipts survive a server restart and are settled honestly; add `session replies list` and `session replies cancel` to inspect or abandon them.

## Changes

- `--reply-on-done` receipts now wait for the target to be truly idle (no running turn, no queued completion, no wake-producing background task), then report wall-clock elapsed time.
- New `session replies list [--all] [--table]` shows pending/settled receipts with state, brief and elapsed time; agents see only their own, the operator sees all with `--all`.
- New `session replies cancel <replyId>` abandons a pending receipt (initiator or operator only); others are refused with `out_of_scope`.

## Fixes

- Fixed a false "跑完了" that fired when a target ended its short dispatch turn while subagents were still running for minutes afterward.
- Fixed chained work (subagent → wake → more turns) being misjudged as finished between turns.
- Fixed pending receipts being silently lost on restart: they are now persisted in a `turn_replies` table, renumbered without collision, and settled after recovery — a cold restarted target receives an honest "stopped waiting" rather than a false completion.
- Fixed receipts being re-armed by unrelated later turns, which could starve delivery or misreport a cancellation.
- Fixed `refusal` / `max_tokens` turns being reported as successful completion.

## Notes

- Receipt wording now distinguishes done / still-working / stopped-waiting / cancelled; it always points to `session messages <target>` for the actual result.
- Timing: 1.5s quiet/debounce, 30min neutral "still working" notice, 2h hard "stopped waiting" timeout. Overridable via `HERMES_STUDIO_REPLY_QUIET_MS` / `HERMES_STUDIO_REPLY_NEUTRAL_MS` / `HERMES_STUDIO_REPLY_HARD_MS`.
- Install: `npx hermes-studio@0.39.0` · `npm i -g hermes-studio@0.39.0`.
- Fork build: no new fork build in this release. Pin remains `studio/v0.23.0/merge-20261201-1913`; the increment is entirely in the cockpit server.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.38.0...v0.39.0

## Upgrading

This release changes the server package and the on-disk schema, so it needs a `dev.sh promote` + `:8788` restart to take effect on a running instance; live slots will be briefly interrupted and then resume. The gateway and fork do not need a restart for this version.

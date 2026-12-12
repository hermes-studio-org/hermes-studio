## Fixes

- Fixed: sending a prompt to a stopped or reaped session returned `202 {"ok":true}` while the words were discarded. The cockpit now wakes the session first, waits until it can accept a turn, and only then delivers. Any wake or readiness failure returns a non-2xx response with a readable `code`; a successful response reports `delivered: "direct"` or `delivered: "after_wake"`.
- Fixed: remembered configuration choices could be silently lost during resume when the agent's compare-and-swap revision moved under them. Replay now uses the same bounded fence retry as the other session writes and still reports a genuine refusal instead of dropping it.
- Fixed: a renamed column in the agent's SQLite store turned the busy indicator and title repair into a silent "no data" result. The cockpit now validates the table columns when it opens an agent-owned database and emits a warning naming the database path and the missing columns before degrading. A failed read is reported separately from a genuine empty result.
- Fixed: the cockpit disabled only the `todo` spelling of the built-in todo toolset. Both `todo` and `todo_list` are now sent in both handshake meta keys, and the agent logs an unknown toolset name so a future rename becomes visible.
- Fixed: status lines were classified by matching English sentences. Structured `statusKind` values now take precedence, so a reworded compaction or memory notice is still persisted; the old prose match remains only as a fallback for older agents.

## Notes

Install: `npx hermes-studio@0.46.0` or `npm i -g hermes-studio@0.46.0`.

This release depends on a new Hermes integration build: fork `LiangYang666/hermes-agent`, tag `studio/v1.0.1/merge-20261212-1105`, on Hermes `v1.0.0`. That build carries the agent-side half of the status and toolset fixes: memory and compaction status frames arrive as structured `statusKind` values, and an unknown `disabled_toolsets` name is logged instead of silently ignored. Without it the cockpit still classifies through its legacy fallback and both toolset spellings are sent, but a future toolset rename would remain silent.

Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.45.9...v0.46.0

## Upgrading

This release changes server-side code. Restart the cockpit (`:8788`) for the new prompt route and SQLite checks to take effect; running sessions are interrupted and resume automatically.

The fork-side status and toolset changes are loaded by the gateway process, not by the cockpit restart. Install the pinned build and restart the gateway (Settings › Restart gateway, or `hermes gateway restart --yes` from an external terminal) for those changes to become active.

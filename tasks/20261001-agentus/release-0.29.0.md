## Highlights

- The cockpit session list and the CLI now show the whole workspace instead of silently hiding cold sessions behind a hard fold.
- Add a real paging exit (`--offset` / `meta.next`) and a documented upper bound (`--limit` 1..1000, explicit error above it).
- Make the rail, the session WebSocket events and the CLI read the same cold-session pool, so background updates can no longer fold the list back to the first page.

## Changes

### Session list paging (#121)

`session list` used to take a small cold-page snapshot first and apply `--workspace`, `--grep`, `--status` and `--since` only afterwards. In a busy workspace the CLI could return 50 rows and the rail 20, even when hundreds of matching sessions existed. Both paths also trimmed independently, and neither offered a way to reach the rest.

The read path now builds the full cold candidate pool once, then filters, sorts and only then applies `offset`/`limit`. The rail (`/api/sessions` and both `sessions` WebSocket event producers) and the CLI share that pool. `--offset` walks the remaining rows and `meta.next` is the next offset, or `null` on the last page.

`--limit` accepts 1..1000 and a value above the cap now returns a structured `400 bad_request` with an explicit message instead of being clamped to 200. The cockpit contract is bumped to `schema_version 2`: `capped` mirrors `next`, and `meta.cold_omitted` counts only the cold rows *after* the current page (zero on the last page). Capabilities and the cockpit skill document the snapshot caveat: a session waking, being reaped or deleted while paging can shift offsets, so consumers should re-check as they walk pages.

## Fixes

- #121: filtering now runs before pagination, `--limit` is honoured or rejected explicitly, an offset/next-page exit exists, and rail/CLI/WS use one cold-row read path.
- Guard the third `sessions` broadcast producer (`SessionManager.#emitSessions`), which previously still emitted the old truncated cold page and could undo the rail fix on the next background event.
- Mutation checks: replacing `slice(offset, offset + limit)` with `slice(0, limit)` turns two assertions red; restoring the old `#emitSessions()` cold page turns two more red. Restoring the fix returns `session-list-paging` to 23/23 PASS.

## Notes

- Install: `npx hermes-studio@0.29.0` or `npm i -g hermes-studio@0.29.0`.
- Fork build: `studio/v0.23.0/merge-20261124-1432` on `LiangYang666/hermes-agent` — **unchanged in this release**; no new fork build, tag or fork Release was produced. The increment is entirely in the cockpit (server + CLI + docs).
- Verification in the release tree: `session-list-paging` 23/23, `cold-paging` 17/17, `voice-smoke` 84/84 (the 0.28.1 baseline fix is included), typecheck/build PASS, `package-smoke` PASS; two independent review rounds (R1 changes-requested with five findings, all fixed; R2 approve, one nit addressed).
- Issue review: #121 is delivered in this release. #120's Studio side was already delivered in 0.27.5 and still awaits an upstream PR; the 50 upstream issues were reviewed in the previous round and are not adopted here.
- CLI workflow capability (creating templates, starting instances, querying node parameters) remains a TODO and is not shipped.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.28.1...v0.29.0

## Upgrading

This release changes `packages/server`, so a running `:8788` instance must be restarted for the new paging contract to take effect. In this workspace the operator performs that restart explicitly with `bash scripts/dev.sh promote v0.29.0`; in-flight slots disconnect and resume, and the browser needs a hard refresh. No fork or gateway rebuild is required for this version.

---

发布回读（内部记录，不进入 Release 页面）：

- tag:
- tag object:
- npm shasum:
- CI:
- 闸门:
- Release:

## Highlights

- Add a Memory page: one cell per day, dots inside the cell, so the operator can see at a glance how much memory this machine has accumulated and when.
- Click any day to read its memories — text, type, validity, entities, tags and time — with search, state filter and paging.
- Two read-only server endpoints proxy Hindsight; its address, port and API key never reach the browser.

## Changes

- **Memory calendar.** A new rail entry opens a 7/30/90-day calendar. Each day renders up to nine dots scaled by that day's count, colored by world facts, experiences and observations. Days containing invalidated memories get a dashed outline; a fully invalidated day renders hollow dots.
- **Day drawer.** Selecting a day lists its memories with the full text, type, validity, entities, tags and timestamp. Search applies to the selected day, the filter switches between all / valid / invalidated, and results page 30 rows at a time.
- **Read-only proxy.** `GET /api/memory/overview` and `GET /api/memory/list` read the local Hindsight API and return a normalized shape; per-day buckets follow the viewer's local day rather than UTC. Nothing is written: no tables, no migrations.
- **Explicit empty state.** When Hindsight is unreachable, the bank is missing, or the response is not JSON, the page states the reason and paints no cells instead of an all-zero calendar.

## Notes

- **Recall counts are not available.** Hindsight never recorded a per-memory access counter (`access_count` was never written and has since been dropped from the schema), so this page does not chart "times recalled". When a memory's text matches a recall line that Studio itself recorded in the last seven days (`kind=note`, `category=memory`), the drawer shows a dashed `possible match ×N` badge and labels it as approximate.
- Dot count is a relative, non-linear scale (0.4 power, nine dots maximum): it shows volume and rhythm, not an exact count. The exact number is on the cell tooltip and in the drawer.
- Fork integration build: unchanged (`studio/v0.23.0/merge-20261206-1338`). This release contains no new Hermes fork build.
- Server-side change: restart the cockpit to expose the new endpoints.
- Install: `npx hermes-studio@0.44.0` · `npm i -g hermes-studio@0.44.0`
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.43.0...v0.44.0

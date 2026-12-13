## Fixes

- Notify-backed background shell tasks appear under the session again while they run, matching subagent rows.
- A finished background task writes its completion card again, with the command, exit code, and duration.
- The running row and completion card survive a page reload; the card is stored in the transcript, not only in the live websocket.
- Background snapshots are published only when the row set changes, so a ticking uptime does not repaint the list.

## Notes

Install: `npx hermes-studio@0.49.7` · `npm i -g hermes-studio@0.49.7`

Fork build: `studio/hermes-1.0.3+build2/merge-20261214-0021` on Hermes `v1.0.3`. This build restores the gateway's `background.tasks` snapshot publisher that was dropped during the v1.0.3 rebase. Restart the gateway after upgrading to load it.

Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.49.6...v0.49.7

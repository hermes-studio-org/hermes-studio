## Fixes

- Turns admitted by the gateway owner but not started from this surface (background wake-ups, cron, other surfaces) were invisible to the front-end as "running". Status displays now use a shared `runningNow` check that includes `foreignBusy`, so the main-agent star, plan bar, unread suppression, transcript cues, auto-read, and call face all agree with STOP/barge-in.
- Call mode repeated the opening prefix of a long reply several times when the turn came from a background wake-up. Tail flushing is now edge/silence-triggered and speaks only the increment beyond what was already queued, so a 20-character delta no longer re-speechs the whole 66-character prefix. The tool-flush path advances the same cursor.
- Rail waiting vs running states are no longer inverted. Waiting on a background task pulses only the small blue activity badge; an actually running turn (including a foreign one) lights the avatar ring and main-agent star; a settled turn shows neither.

## Notes

- Install: `npx hermes-studio@0.37.2` or `npm i -g hermes-studio@0.37.2`.
- Fork build: no new fork build in this release. Pin remains `studio/v0.23.0/merge-20261201-1913`; the increment is entirely in the cockpit front-end.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.37.1...v0.37.2

## Upgrading

This release changes the front-end only, but the root package version is bumped, so `dev.sh promote` will still restart `:8788` and briefly interrupt live slots. Hard-refresh the browser after promote to pick up the new asset. Gateway and fork do not need a restart for this version.

---

发布回读（内部记录，不进 Release 正文）：待填。

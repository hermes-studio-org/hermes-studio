## Highlights

- Restart the shared Hermes gateway from the backend list, next to the backend it belongs to.
- The button appears only on Hermes rows; Qoder and mock rows do not offer a restart they do not have.
- A confirmation step spells out that this restarts the gateway shared by all Hermes sessions.

## Changes

- Moved the gateway restart control out of the settings page and into each Hermes backend row. Clicking it asks for confirmation first; cancelling sends no request. The request targets `POST /api/gateway/restart?backend=<row id>`, and only one restart can be in flight at a time.
- The confirmation copy states plainly that the gateway is shared by every Hermes session, not just the row the button sits on; running turns may be drained or interrupted, sessions become cold and need `resume`, and a second restart is throttled for 30 seconds.
- Failure handling is explicit: 429 reports the throttle window, non-2xx and `ok:false` show the server's message or code, and the fallback `kickstart` path gets different copy from a graceful CLI restart. A successful response shows the new PID when supplied.
- The old standalone settings card, its navigation entry and its dedicated confirm dialog were removed, so there is one restart entry point rather than two.

## Notes

- Install: `npx hermes-studio@0.37.0` or `npm i -g hermes-studio@0.37.0`.
- Fork build: this release has no new fork build. It keeps the v0.36.0 pin `studio/v0.23.0/merge-20261201-1913`; the increment is entirely in the cockpit frontend.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.36.0...v0.37.0

## Upgrading

The feature itself is frontend-only: no server route, gateway, or fork change is required, so hard-refresh the browser to pick up the moved button. Promoting this version does change the root `package.json` start shape, so a promote will restart `:8788`; running sessions are interrupted briefly and resume afterwards. No gateway or fork restart is required.

---

发布回读（内部记录，不进 Release 正文）：待填。

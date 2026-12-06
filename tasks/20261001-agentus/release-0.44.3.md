## Fixes

- Fixed premature "finished" push-notifications. A reply-on-done registration could be settled as idle in the gap between a background task emitting `exited` and the gateway injecting the real completion notice (measured 0.5–4 s: turn ended 16:16:21, subtask exited 16:21:32.267, notification sent 16:21:32.939, gateway notice 16:21:33.423, next turn's first frame 16:21:36.364). The previous releases only refreshed the registration when a new turn frame arrived, so the quiet timer started at `exited` and fired before the real completion was registered. This release records a completion grace window on that transition and starts the quiet timer from `max(armed, holdUntil, lastActivityAt)`, so a notification is held while follow-up work is still expected.
- Fixed busy-target `--reply-on-done` dispatches. Previously the server answered 409 without delivering the message or registering a waiter, so the real completion had nobody waiting and no notification was ever sent. Now the message and its registration are queued together (200 `queued`, `delivered:false`), persisted so a restart cannot leave a registration with a lost message, and delivered when the target's current turn ends. Queued drains are serialized so multiple queued dispatches to one target all arrive after a restart, and a cold target that never comes back fails honestly instead of waiting forever.

## Notes

- Install: `npx hermes-studio@0.44.3` or `npm i -g hermes-studio@0.44.3`.
- Fork build: this release has no new fork build; the pin from v0.44.2 (`studio/v0.23.0/merge-20261206-1338`) is unchanged.
- Restart: this release changes the server. Restart the cockpit (`:8788`) for the fix to take effect; running sessions briefly disconnect and resume.
- Validation: verified on a DEV instance (`:8957`, HEAD `059e0c1`) with the real server, real CLI and mock agent — 10/10 covering the false-completion gap (no notification at exit+2 s, real completion after the next turn), busy-target queue (200 queued + registration + delivery + real completion notification) and the genuinely-finished case (notification still delivered after grace). Isolated QA sweeps: `idle-grace-gap` 8/8, `busy-reply-queue` 5/5, `busy-reply-queue-restart` 9/9, `reply-on-done` 40/40, `reply-on-done-v2` 32/32, `reply-on-done-v2-restart` 16/16, `turn-reply-units` 7/7; typecheck and build clean. Mutations confirmed the guards: removing the grace hold, removing queue persistence, and reverting the busy-target branch to 409 each turn the named assertions red.
- Three independent adversarial reviews; the final verdict was releasable after the multi-dispatch restart blocker and three minors were fixed.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.44.2...v0.44.3

---

Internal readback to be appended after release.

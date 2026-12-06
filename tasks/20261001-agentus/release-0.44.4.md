## Fixes

- Reverted the implicit busy-target queue introduced in v0.44.3. It was the wrong design: a `--reply-on-done` dispatch to a busy target silently queued instead of being refused, so callers could not tell their message was not delivered (company-line issue #131). This release removes the queue entirely — `queueDispatch` / `#deliverQueuedDispatch` / the queue state machine and timers, the `queued_dispatches` table, and every `queueId` / `position` / `eta` field and the `--queue` / unqueue CLI surface. On upgrade a migration runs `DROP TABLE IF EXISTS queued_dispatches` and terminalizes any leftover `phase='queued'` reply registration as `cancelled`, so no dead table or never-delivered waiter survives the upgrade.
- Restored the two-exit busy contract. Without `--interrupt`, any send to a busy target — with or without `--reply-on-done` — answers `409 target_busy` with `code:"target_busy"`, `queued:false`, `registered:false`, and a message directing the caller to pass `--interrupt` to take the floor now or wait and resend. The message is not delivered, not queued and not registered; no row is left in the database. With `--interrupt`, the original cancel → wait for the turn to really stop → start the new turn path is unchanged byte-for-byte.
- Kept the false-completion grace window from v0.44.3. On a subtask chain transitioning `running → exited`, a 10-second hold still defers the idle decision, so the 0.5–4 s gap before the gateway injects the real completion notice cannot produce a premature "finished" push-notification. This fix is independent of the queue and is preserved unchanged.

## Notes

- Install: `npx hermes-studio@0.44.4` or `npm i -g hermes-studio@0.44.4`.
- Fork build: this release has no new fork build; the pin from v0.44.3 (`studio/v0.23.0/merge-20261206-1338`) is unchanged.
- Restart: this release changes the server. Restart the cockpit (`:8788`) for the fix to take effect; running sessions briefly disconnect and resume.
- Validation: verified on a DEV instance (`:8901`) with the real server, real CLI and mock agent — 13/13 covering busy + plain send → 409, busy + `--reply-on-done` → 409 (never 200), busy + `--interrupt` → old turn cancelled and new turn started, the grace window (no notification within exit+2 s, real completion delivered afterwards), and the `queued_dispatches` table being dropped. A separate upgrade-shaped database (dead table present + a `phase='queued'` orphan row) was migrated and verified. Isolated QA sweeps: `busy-refusal-0444` 13/13, `idle-grace-gap` 8/8, `reply-on-done` 40/40, `reply-on-done-v2` 32/32, `reply-on-done-v2-restart` 16/16, `turn-reply-units` 7/7, `composer-busy` 12/12, `session-list-paging` 23/23; typecheck clean. Mutations confirmed the guards: reverting the busy branch to a 200/queued accept turns the refusal assertions red; `GRACE_MS=0` turns the grace assertion red. One independent adversarial review returned releasable with no blockers.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.44.3...v0.44.4

---

Internal readback to be appended after release.

## Fixes

- The skills page could fail outright — zero skills listed, `Hermes catalog failed: … no dependency environment is committed for this install` — for a cockpit started with the documented runtime knobs (`HERMES_STUDIO_HERMES_CMD`, `HERMES_STUDIO_SKILLS_PYTHON`, `HERMES_STUDIO_SKILLS_HERMES_ROOT`). The catalog helper read only the pre-rename `AGENTUS_*` spelling, so it fell back to whatever `hermes` sat on `PATH` — a different install, whose own dependency check took the whole page down. The current names are now read first, with the old spelling kept as the fallback, for the command and for both overrides. — 技能页整页 0 条、「读取失败」在本实例上不再出现.

## Notes

Install: `npx hermes-studio@0.45.7` or `npm i -g hermes-studio@0.45.7`.

This release contains no new Hermes fork build. The integration build remains pinned to `studio/v0.23.0/merge-20261206-1338`; the change is confined to `packages/server`, and it is backward compatible — a cockpit that exports the old `AGENTUS_*` names behaves exactly as before.

The fix is server-side: it takes effect once the cockpit process is restarted. No configuration change is required.

Hermes 1.0 landing — current state of this deployment:

- The Hermes runtime has moved to the fork 1.0 build for both the ACP slots and the gateway (`state.db` schema 35, `config` `_config_version` 57).
- `hermes gateway status` reports `Service definition is stale`; that is a cosmetic side effect of a hand-edited plist. Do not run `gateway start` as it suggests.
- `ai.hermes.gateway-guard` points at a script that no longer exists (exit status 127; historical). Its periodic retry fires harmlessly on a 600 s interval; no action needed.

Verification: `scripts/qa/skill-runtime-units.mts` 9 passed / 0 failed on the composed tree; reverting `packages/server/src/skills.ts` to the 0.45.6 implementation reddens exactly the three new assertions (6 passed / 3 failed), showing the guard is on the fixed path. Typecheck clean, web build green (`bundle-integrity PASS`).

Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.45.6...v0.45.7

---

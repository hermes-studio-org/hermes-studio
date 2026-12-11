## Changes

- The integration pin moves from `studio/v0.23.0/merge-20261206-1338` to `studio/v1.0.0/merge-20261211-2359`, the first fork build on the Hermes 1.0 base (upstream `up-v1.0.0`). The cockpit surface keeps working across that rebase: plan and tool frames, the per-session tool inventory, per-session toolset policy, the status channel and session budgets all follow the 1.0 names.
- A new installation section covers coming from the 0.23 build: the service definition and the home's session ownership still travel with the build, while storage needs nothing — `state.db` is already at schema 35 and `_config_version` 57.
- Documentation only: no runtime code changed in this release. The skills fix shipped in 0.45.7 is unchanged.

## Notes

Install: `npx hermes-studio@0.45.8` or `npm i -g hermes-studio@0.45.8`.

This release pins the fork build the cockpit and gateway are already running: `studio/v1.0.0/merge-20261211-2359`. 0.45.7 carried the server-side skills fix without a pin change; no other version sits between them.

Hermes 1.0 landing — current state of this deployment:

- The Hermes runtime has moved to the fork 1.0 build for both the ACP slots and the gateway (`state.db` schema 35, `config` `_config_version` 57).
- `hermes gateway status` reports `Service definition is stale`; that is a cosmetic side effect of a hand-edited plist. Do not run `gateway start` as it suggests.
- `ai.hermes.gateway-guard` points at a script that no longer exists (exit status 127; historical). Its periodic retry fires harmlessly on a 600 s interval; no action needed.

Verification: the four documentation pins and the tagged tree resolve to `studio/v1.0.0/merge-20261211-2359`; `scripts/preflight.sh` reports no failure across the pin, tag-tree, version, npm and Release checks.

Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.45.7...v0.45.8

---

## Highlights

- The session context-window CLI verb now uses the industry-standard "context window" name. The old `session context` verb is removed outright — there is no alias.

## Changes

### CLI verb renamed to `session context-window`

`hermes-studio session context-window <id>` reads the effective context window; `session context-window <id> --256k | --512k | --1m | --auto` sets it. Read-back still carries `model`, `context_budget`, `budget_source`, `context_limit`, `model_context_limit`, `reported_window` and `available_models`. Invalid budgets still return `bad_budget` without clamping, and a busy session still returns `target_busy` without queueing anything. Cold slots still read back their pending model and remembered model window.

The verb `session context` has been removed. There is no deprecated alias and no compatibility branch: the old invocation now answers `bad_request: unknown session command: context`. The cockpit REST route `/api/cockpit/session-context` and all response fields are unchanged; this is a CLI verb rename only.

Naming rationale: Qoder exposes `--context-window` and `model.contextWindow`; Hermes uses `context_window` in `model_overrides` and `context_length` in provider config; "context window" is the standard product term. `window` was preferred over `limit` (confusable with rate limits) and `budget` (confusable with spend and reasoning budgets).

## Notes

- **No new fork build**: the integration build pin stays at `studio/v0.23.0/merge-20261130-0940`. No gateway or Hermes fork restart is part of this release.
- **Restart required**: this release changes `bin/cli.mjs`, `bin/hermes-studio.mjs` and `packages/server/src/cockpit/api.ts`. Upgrading a running cockpit on `:8788` requires a restart before the new capabilities and CLI dispatch take effect; see Upgrading below.
- Install: `npx hermes-studio@0.32.1` / `npm i -g hermes-studio@0.32.1`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.32.0...v0.32.1

## Verification

- `npm run typecheck` / `npm run build` — green
- `npm run session-model-context-e2e` — 65 passed, 0 failed, including an explicit assertion that `session context` now answers `bad_request` and that capabilities no longer advertise it
- `npm run smoke` (dev :8901, mock backend) — SMOKE PASS
- `npm run workspace-smoke` — ALL 88 CHECKS PASS
- `npm run auth-smoke` — AUTH SMOKE PASS
- `npm run package-smoke` — PACKAGE SMOKE PASS
- `npm run cockpit-session-verbs-sweep` — 22 passed, 0 failed
- Two independent read-only reviews — both `approve`; no blocker or major findings

## Upgrading

Restart `:8788` after upgrading; skipping it leaves the old capabilities and CLI dispatch in service.

1. Stop the running cockpit (or let its service manager restart it).
2. Start the upgraded build; for a source checkout: `bash scripts/dev.sh promote v0.32.1`.
3. Confirm `curl -s --noproxy '*' http://127.0.0.1:8788/healthz` returns `ok: true`.
4. Confirm `curl -s --noproxy '*' http://127.0.0.1:8788/api/version` reports the new commit, then hard-refresh the browser (Cmd+Shift+R).

Running sessions are briefly interrupted and resume automatically. The gateway and Hermes fork are unchanged and need no restart.

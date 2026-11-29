## Highlights

- Restore a green CI for 0.28.0 by aligning one `voice-smoke` assertion with the shipped call defaults introduced in that release.
- Replace a false-green migration check with one that actually exercises the server's per-field normalization path, and add guards for the other two retired/operator-choice settings.

## Changes

### CI contract fix

`voice-smoke` still asserted the retired wake phrase `hi, Tus`, while 0.28.0 shipped `摇摇` and treats `hi, Tus` as a legacy value. The assertion now expects the shipped phrase, so the `check` job no longer fails on the release commit.

The first migration fixture was also misleading: every knob sat at a shipped value, so `pickCall` returned through its "nobody touched this section" fast path and never reached the retired-value normalization it claimed to test. That fixture now keeps one hand-tuned knob (`bargeSensitivity: 75`), forcing the per-field path; the check asserts both the normalized phrase and that the hand-tuned knob survives.

Two uncovered branches from the same 0.28.0 change now have guards: a stored `interruptMode: "voice"` becomes `button` both on an untouched row and beside a hand-tuned knob, and a stored `caption: true` is treated as an operator choice instead of being reset. A combined fixture with old numbers plus retired tokens verifies that those tokens are still recognised as "untouched", so the whole section resets instead of freezing at fossil values. The pre-rename `silenceMs` migration assertion was tightened as well.

## Fixes

- CI run `46241131949` (0.28.0) failed on one stale `voice-smoke` assertion; the previous release run was green, so this was a test-contract drift rather than a product regression.
- Mutation checks: removing the three per-field normalization branches turns exactly those three new assertions red; removing the retired-token recognition from the shipped-value test turns the combined fossil assertion red. Restoring them returns `voice-smoke` to 84/84 PASS.

## Notes

- Install: `npx hermes-studio@0.28.1` or `npm i -g hermes-studio@0.28.1`.
- Fork build: `studio/v0.23.0/merge-20261124-1432` on `LiangYang666/hermes-agent` — **unchanged in this release**; no new fork tag or fork Release was produced.
- This patch changes only `scripts/voice-smoke.mjs` and release documentation — no runtime code changed. Running installs do not need a new restart for 0.28.1 itself; the `:8788` restart requirement from 0.28.0 still applies to any install that has not yet picked up that release.
- Issue review for this patch: the repository has two open issues; #120's Studio side was already delivered in 0.27.5 and awaits an upstream PR, while #121 (CLI `session list` cold-session paging) needs a separate design decision on filter-before-pagination versus offset/cursor and is not included here. No upstream issue was adopted in this patch.
- CLI workflow capability (creating templates, starting instances, querying node parameters) remains a TODO and is not shipped.
- Verification: `voice-smoke` 84/84, typecheck/build PASS, `auth-smoke`, `workspace-smoke` 88 checks, `sentence-units` 9/9, `token-format` 13/13, `terminal-palette` 37/37, `android-trust-merge` 5/5 all PASS. `backend-smoke` has four environment-only failures locally (the operator fork venv lacks `ruamel.yaml`); the same four fail on the 0.28.0 baseline and the CI step is green.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.28.0...v0.28.1

---

发布回读（内部记录，不进入 Release 页面）：

- tag:
- tag object:
- npm shasum:
- CI:
- 闸门:
- Release:

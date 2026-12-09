## Highlights

- Raise the caption-face size ceiling from 100% to 500% and place a fixed white inverted-trapezoid stage light behind the face — 字幕小脸尺寸上限 100→500% 与白色倒梯形舞台光.
- Suppress the incremental affordance when an entire session group is folded — 会话列表整组折叠时不再出现「再显示 N 条」.

## Changes

- The caption-face slider now accepts 100–500%. The face behind the transcript grows up to five times the caption button, stays horizontally centred, and the caption panel moves down to keep the face clear. The stage-view face is unchanged.
- A white, non-phase-tinted stage light sits behind the caption face: an inverted trapezoid with a bottom edge about 60% of the face width, brightness 0.14 at the base, widening and fading upward. It stays white while the mic level changes.
- A folded session group no longer renders the “再显示 N 条” row, and leaves no empty slot behind. Expanded groups keep the existing 5 → 10 → 20 progressive disclosure; single-session folding is unaffected.

## Fixes

- Session-list folding previously gated only the group body; the incremental-more row was a sibling and ignored the folded state. It is now gated by the same state.

## Notes

Install: `npx hermes-studio@0.45.6` or `npm i -g hermes-studio@0.45.6`.

This release contains no new Hermes fork build. The integration build remains pinned to `studio/v0.23.0/merge-20261206-1338`; the two changes in this release are entirely in the cockpit web surface.

Verification (dev instance `:8901`, composed tree `514d4b6`, asset `B4CjOvid`): `call-caption-face` 31 passed / 0 failed on two consecutive fresh-profile runs; `rail-recent-sweep` 29 ok / 0 failed; `call-tail-edit` 38 passed / 0 failed; `voice-smoke` 84/84; `rail-nav-dom` 25 passed / 0 failed; `workspace-smoke` 88 checks pass; typecheck and build green. Baseline comparison: v0.45.5's own suites passed 29/0 (caption face) and 27/0 (rail recent). Running the composed suites against the v0.45.5 product reddened only the three new voice assertions and the one new folded-group assertion; no pre-existing assertion regressed.

Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.45.5...v0.45.6

## Upgrading

本版需要重启 :8788 才生效

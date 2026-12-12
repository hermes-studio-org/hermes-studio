## Fixes

- Fixed: completion receipts still showed "要看内容用 session messages" instead of the answer. The body parser now reads both the folded text-block array and the single text object the agent actually stores, while ignoring thinking and tool rows.
- Fixed: the card header named the dispatching session ("Main Bot") instead of the session that answered. It now shows the target session's title; the dispatch brief is no longer part of the card's visible header.
- Fixed: long answers were rendered in full. Bodies of more than five raw lines now show the first five lines with an "展开全部 N 行" control that expands and collapses the rest; five lines or fewer are shown whole with no button.
- Fixed: on the ordinary idle-delivery path the receipt body was not written back to `turn_replies`. Retired entries now keep their registration id so the durable row is frozen before delivery.

0.46.0 shipped the #133 card, but three seams kept it from ever working on real traffic: the parser recognized only one of the two stored payload shapes, the header used the origin's title, and the idle path lost the id needed to persist the body. This release changes those exact chains. No new fork build is included: the Hermes integration pin remains tag `studio/v1.0.1/merge-20261212-1105` on `v1.0.0`; the cockpit is unchanged on that side.

Verified on the dev instance at `:8901` with a real cross-session handoff: the `turn_replies` row carried a 779-character body, the rendered card header read "来自「升级studio 交回结果_0461」 · 跑完了 · 2 秒", and the browser showed "展开全部 31 行" with the full text appearing on click and hiding again on the second click. Regression suites: `reply-on-done-v2` 37/0 (four named assertions red on the previous tag), `turn-reply-units` 15/0, `reply-on-done` 40/0, `reply-on-done-v2-restart` 16/0, `idle-grace-gap` 8/0, `workspace-smoke` 88/0; typecheck, build, lint and test are green.

## Notes

Install: `npx hermes-studio@0.46.1` or `npm i -g hermes-studio@0.46.1`.

Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.46.0...v0.46.1

## Upgrading

This release changes server-side code. Restart the cockpit (`:8788`) for the new receipt parser and persistence path to take effect; running sessions are interrupted and resume automatically. The front-end fold is served from the new asset and needs a hard browser refresh. No gateway restart is required: the fork pin is unchanged.

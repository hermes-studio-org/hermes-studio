## Fixes

- The completion notice now puts the answering session's title in the small line above the card, wrapped in 「」 as `完成回推 · 来自「<session>」· <status> · <duration>`. The session name no longer appears inside the bubble.
- The card body now contains only the forwarded answer. Dispatch criteria, status text, character counts, duration and truncation hints are no longer drawn inside the bubble; criteria remain available as a hover title on the small line.
- Long answers collapse to their first five raw lines with a single `展开全部 N 行` / `收起` control. The earlier card-level expand/collapse step is removed, so the five-line preview is visible immediately.
- Batch replies give each item its own source line with its own 「」-wrapped session name, and fold each answer independently.

## Notes

- No new Hermes fork build in this release. The Studio build pin remains `studio/v1.0.1/merge-20261212-1105`.
- Verified on the dev instance at `:8901` with a real `reply-on-done` dispatch: a 31-line forwarded answer showed exactly five preview lines, expanded to all 31, and collapsed back to five; the small line read `完成回推 · 来自「升级studio 交回结果_0461」· 跑完了 · 2 秒`.
- The live instance has not been promoted as part of this release and remains on v0.46.0. Promote is a separate operator-authorized step.
- Install with `npx hermes-studio@0.46.2` or `npm i -g hermes-studio@0.46.2`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.46.1...v0.46.2

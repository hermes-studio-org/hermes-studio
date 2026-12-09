## Highlights

- Open every call in the caption view by default, with an optional caption-face size control.
- Draw the caption glow as a rectangle edge band that breathes at idle and widens with speech level.
- Keep all four corners at the same brightness as the ordinary edges, with no dark seam or scrollbar gutter.

## Changes

- Caption view is now the default call surface; an explicitly saved `caption:false` is still respected.
- The caption face is horizontally centred above the transcript and supports 100%–200% size; enlarging it keeps the top edge fixed and pushes the transcript down.
- The caption glow is level-driven: idle is a thin rim, speaking widens and brightens the band inward. The orb canvas is not painted in caption view.

## Fixes

- Suppress the late `speech recognition failed: aborted` error from a recognizer that was already cancelled, so it no longer overwrites the idle state.
- Remove the dark seam at the caption-glow corners and the black gutter on the right edge caused by the scrollbar.
- Keep the caption controls from shifting when the caption face or glow changes.

## Notes

- Install: `npx hermes-studio@0.45.5` or `npm i -g hermes-studio@0.45.5`.
- This release has no new Hermes fork build. The fork integration remains pinned to `studio/v0.23.0/merge-20261206-1338`.
- 本版不需要重启 `:8788`：live 已经运行本批 web 改动，发布物只增加版本提交。
- Verification: typecheck and build exit 0; `call-caption-face 29/29`, `call-tail-edit 38/38`, `voice-smoke 84/84`, `mode-migration 18/18`, `asr-abort-error 3/3`. Removing the corner mask turns `call-caption-face` red at `28/29`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.45.4...v0.45.5

---

发布回读（待补）

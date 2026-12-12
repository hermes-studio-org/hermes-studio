## Highlights
- Port aora-bot's curved-stroke face geometry onto the existing ball.
- Ship 47 moods: all 44 aora states plus `lookLeft`, `lookRight` and `error`.
- Keep the black ball and light strokes; the new renderer draws no mouth.
- `?tus=legacy` switches back to the old capsule renderer in one step.

## Changes
- Replace the capsule eye primitive with aora-bot's bowed stroke geometry, ported into `packages/web/src/aoraStrokes.ts` under its MIT licence.
- Expand the expression set from 20 to 47: the 44 aora states, nine of which reuse existing ids, plus our three unmapped states.
- Add the new ids to `EMO_TAG_VALUES` and the Chinese mood labels so the LLM can trigger every state with `[emo:x]`.
- Keep the existing ball, sphere projection, blink/squint/gaze, breathing, micro-actions, phase pulse, `globalAlpha = 1 - st.dots` fade, tool substates and per-sentence `[emo:x]` pipeline.
- Decouple aora shape height from the legacy capsule `yScale`; only `drowsy`, `sleep` and blinks keep the vertical squash.
- Add `NOTICE` attribution for aora-bot and source/geometry QA for the port and its rollback seam.

## Fixes
- `working`, `focus` and `calm` are no longer compressed into flat dashes by the old capsule height.
- The new states now have Chinese labels and are reachable from the sentence-level emotion tag.

## Notes
- Install: `npx hermes-studio@0.49.0` · `npm i -g hermes-studio@0.49.0`
- Fork build: `studio/v1.0.1/merge-20261212-1105` (no new fork build this release)
- The curved-stroke geometry is ported from [aora-bot](https://github.com/sam70361/aora-bot) (MIT); attribution is in `NOTICE`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.48.0...v0.49.0

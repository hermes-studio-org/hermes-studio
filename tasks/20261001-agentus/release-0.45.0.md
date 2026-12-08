## Highlights

- See a small face in caption mode, so the call still feels alive when the orb is hidden behind captions.
- Make the big face's eyes less flat without changing its character.

## Changes

- Caption mode now shows a 36px face, centred above the transcript and about the size of the caption button. It uses the same expression engine as the stage face, but stays out of the way of the conversation.
- The caption face can be switched off in the call page's own settings (the gear next to the caption button). The choice is stored with the other call settings on the server and defaults to on: in caption view the orb is behind the glass, so this face is the only continuous sign that the agent is still listening and responding.

## Fixes

- The stage face no longer reads as "very flat". Measurements in a real browser showed the canvas itself was nearly square (CSS 352 x 339.4 = 1.037:1; ball pixel bounds 402 x 393 = 1.023:1); the flat part was the horizontal capsule eye at 114 x 48 = 2.36:1. Only wide eyes (design ratio above 1.5) are narrowed 8% and raised 18%, giving 105 x 56 = 1.88:1. Tall eyes, `x` / arc shapes, the ball, its outline and its colours are unchanged, so it still looks like the same character.
- The caption face is not cropped on small canvases. Its scale now follows the 36px canvas instead of hitting the old 0.5 lower bound, which had drawn a 49px-radius ball into an 18px half-canvas and hidden the eyes.

## Notes

- Install: `npx hermes-studio@0.45.0` or `npm i -g hermes-studio@0.45.0`.
- Fork build: unchanged from v0.44.6 (`studio/v0.23.0/merge-20261206-1338`). This release changes the web bundle and the server-side call-settings schema; no fork or gateway rebuild is needed.
- Applying this release to a running instance requires restarting `:8788` because `packages/server/src/settings.ts` changed. In-flight call slots will be interrupted and resume afterwards. Publishing this release does not itself restart a running instance.
- Validation: typecheck and full build clean; voice-smoke clean; caption-face 13/13 (including real canvas pixels, persistence, restore-default and a rejected non-boolean setting); call-tail-edit 38/38; stage-face ratio checks green and turn red when the eye fix is reverted. A real browser on an isolated dev instance clicked the caption-face switch on, off and back on, and read the persisted server value back as `true`. Two independent adversarial reviews were run; the incremental recheck after the blocker fixes returned `approve-with-nits` with no remaining blocker or major.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.44.6...v0.45.0

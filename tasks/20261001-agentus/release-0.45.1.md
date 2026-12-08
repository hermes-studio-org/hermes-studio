## Fixes

- The 36 px caption face is now always visible in captions view. In v0.45.0 it was rendered as the first row of the transcript scroller, so any session with a few messages auto-scrolled it out of view and toggling the setting appeared to do nothing. It now sits in a dedicated centred strip outside the scroller.
- Settings and persistence are unchanged: the face is on by default, can be turned off in call settings, and the choice is stored server-side.

## Notes

- Install: `npx hermes-studio@0.45.1` or `npm i -g hermes-studio@0.45.1`.
- Fork build: unchanged from v0.45.0 (`studio/v0.23.0/merge-20261206-1338`). This release changes the web bundle only; no fork or gateway rebuild is needed.
- Applying this release to a running instance requires restarting `:8788` because the served web bundle changed. In-flight call slots will be interrupted and resume afterwards. Publishing this release does not itself restart a running instance.
- Validation: caption-face 14/14 (includes a regression that scrolls a long transcript to the bottom and asserts the face stays visible; the old implementation fails it), call-tail-edit 38/38, voice-smoke 84/84, typecheck and build clean. A real browser on an isolated dev instance at 390×844 scrolled the transcript to the bottom and measured the face at 36×36, centred, with no horizontal overflow.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.45.0...v0.45.1

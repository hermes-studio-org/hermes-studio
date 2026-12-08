## Fixes

- Correct the caption view's small face placement. The previous release placed it in a dedicated centred strip inside the transcript frame; this release places it immediately to the left of the caption toggle, on the same row, vertically centred, with the same size as that button.
- Keep the caption toggle and the adjacent settings button stationary when the face is switched off or on; the face is absolutely positioned and is removed from the DOM when disabled, so it neither occupies layout space nor shifts either button.

## Validation

- Real browser, mobile 390×844: face 42×42, caption button 42×42, vertical centre-line deviation 0 px, horizontal gap 8 px, clickable areas do not overlap; caption button x remains 284 before and after toggling, settings button x remains 334.
- Real browser, desktop 1280×800: face 38×38, caption button 38×38, vertical centre-line deviation 0 px, clickable areas do not overlap.
- `call-caption-face` 15/15; `call-tail-edit` 38/38; `voice-smoke` 84/84; typecheck and build succeed. Reverting the placement implementation turns the two placement assertions red (13 passed / 2 failed); restoring it returns to 15/15.

## Upgrading

Applying this release to a running instance requires a restart of `:8788`. 本版需要重启 `:8788` 才生效。 Publishing this release does not itself restart a running instance; in-flight call slots will be interrupted and resume afterwards when the operator restarts the service.

## Notes

- Installation: `npx hermes-studio@0.45.2` · `npm i -g hermes-studio@0.45.2`.
- Fork build: this release contains no new fork build. It pins `studio/v0.23.0/merge-20261206-1338`, unchanged from the previous release.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.45.1...v0.45.2

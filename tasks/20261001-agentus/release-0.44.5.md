## Fixes

- Chat settings no longer show the same permission decision twice. Hermes advertises its ACP permission mode and `edit_approval_policy` as two vocabularies for one state; the settings popover now hides the duplicate config group only when the advertised mode ids, policy values and display names form the complete Hermes mapping. `permission mode` remains the single control. Backends without that mapping, including Qoder, keep every option they advertise.
- Call endings no longer drop the last spoken sentence. All five send paths in the call surface now concatenate the finalized transcript with the still-in-flight interim text before sending, so a sentence recognized at the moment of hang-up reaches the agent intact.
- The key-interrupt call floor now offers an in-place correction path while the microphone is live: the right-hand control changes from `按住说话` to `改一改再发`. Selecting it stops capture, expands the recognized text into an editable field, and sends only after explicit confirmation; cancel leaves the call unchanged. When the microphone is idle the right-hand control remains `按住说话`.

## Notes

- Install: `npx hermes-studio@0.44.5` or `npm i -g hermes-studio@0.44.5`.
- Fork build: unchanged from v0.44.4 (`studio/v0.23.0/merge-20261206-1338`). This release contains no fork, server or gateway changes and requires no gateway restart.
- Validation: typecheck and full build clean. Dedicated sweeps: permission dedupe units 11/11, real-home browser E2E on `:8901` 19/19, call-tail-edit 30/30, call-send-ack 21/0 on three consecutive runs, voice-smoke 84/84. The permission-echo approval-card sweep remains at 49 passed / 4 failed, identical to the v0.44.4 baseline; the four failures are pre-existing and unrelated to this release. One independent adversarial review found no blocking issues.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.44.4...v0.44.5

---

Internal readback to be appended after release.

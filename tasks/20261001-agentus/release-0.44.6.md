## Fixes

- The call surface's right-hand floor control now follows a tighter state machine. `改一改再发` appears only in button-interrupt mode when the button is not held and the agent is either listening or has recognized text. Before capture, during a pointer hold (where the label stays `松开发送`), and after ending or cancelling, the control remains `按住说话`. Keyword and automatic-send modes never show the edit entry. This follows up v0.44.5, where the edit entry could appear in states where the push-to-talk button was still needed.

## Notes

- Install: `npx hermes-studio@0.44.6` or `npm i -g hermes-studio@0.44.6`.
- Fork build: unchanged from v0.44.5 (`studio/v0.23.0/merge-20261206-1338`). This release changes only the web bundle and QA sweeps; it contains no server, fork or gateway changes and requires no gateway restart.
- Validation: typecheck and full build clean; permission dedupe units 11/11 and real-home browser E2E on `:8901` 19/19; call-tail-edit 38/38 including pointer-hold, idle, cancel and keyword-mode edges; call-send-ack 21/0; voice-smoke 84/84. The independent adversarial review of the underlying change reported no blockers.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.44.5...v0.44.6

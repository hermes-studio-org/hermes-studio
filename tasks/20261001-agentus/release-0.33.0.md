## Highlights

- The default push-to-talk key is now the physical right Option key (`KeyboardEvent.code === "AltRight"`). The chat `Ctrl` hold and the call `Space` shortcut are no longer bound by default; either key can still be selected in the new setting, but chat and calls now share one configured key (the old two-key mapping cannot be restored simultaneously).
- Right Option supports both short presses and holds. In chat, a short press toggles recording and a hold talks until release. In a call, a short press follows the existing floor button state machine (interrupt → start listening → end and send), and a hold pushes to talk.
- A new per-browser setting lets the operator choose the key (`Right Option` default, `Left Ctrl`, `Space`, or `Off`). Pointer hold on the mic button and in the composer stays unchanged.

## Changes

### Chat composer

- Replaced the `Control` hold with a configurable keyboard path. Short press starts dictation; a second short press stops it and drops the transcript into the composer. Holding past 250 ms starts dictation immediately and stops on release.
- The composer textarea keeps its focus rule for modifier keys: bare Option/Ctrl does not type a character, so the hotkey works while typing. `Space` is deliberately not stolen from a focused textarea; when selected as the hotkey it works only when no text input has focus.
- Mouse/pen hold on the microphone button and the composer left-button hold are untouched.

### Calls

- Replaced the `Space` push-to-talk with the same configurable key. Short press now mirrors the floor button in the current interrupt mode: in button mode it is the three-state `打断/开始说话/结束` toggle; in keyword mode it follows the `打断` / `说完了` buttons.
- Long press pushes to talk and sends on release.
- Any other keydown while the hotkey is held cancels the gesture, so `Option+E` stays an input-method dead key rather than half a sentence. The selected key is distinguished by `code` (`AltRight` versus `AltLeft`), `repeat` is ignored, and `preventDefault` runs only for an accepted trigger.

### Settings

- Added 按住说话快捷键 under Settings → 语音 → 这个浏览器. Options: 右 Option（默认）, 左 Ctrl, 空格, 关闭键盘快捷键. Choice is stored in the existing browser voice preferences and validated on load.

## Notes

- **Keyboard migration**: `Ctrl` in chat and `Space` in calls are no longer bound by default. Operators who used those keys can select them in the new setting.
- **Restart required**: the release changes the web bundle and bumps the root `package.json` during versioning. Upgrading a running cockpit on `:8788` requires a restart; see Upgrading below.
- **No fork/gateway change**: the integration build pin stays at `studio/v0.23.0/merge-20261130-0940`. No gateway or Hermes fork restart is part of this release.
- Install: `npx hermes-studio@0.33.0` / `npm i -g hermes-studio@0.33.0`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.32.1...v0.33.0

## Verification

- `npm run typecheck` / `npm run build` — green
- `npm run hold-to-talk-units` — 30 passed, 0 failed, including default `AltRight`, left/right separation, repeat/modifier handling, the hold threshold, and preservation of the browser-local hotkey across a mocked server-settings sync
- Settings QA (in `hold-to-talk-sweep`) — the real settings panel shows the new select with four options, defaults to `AltRight`, and persists `off` to browser prefs; `Ctrl`/`Space` produce no dictation in chat and no mic open in a call
- `node scripts/qa/hold-to-talk-sweep.mjs` (CDP Edge) — 23 passed, 1 failed; the sole failure (pointer released off the mic button) is pre-existing and reproduces unchanged on `v0.32.1`. New right-Option cases all pass: short-press start, second short-press stop, long hold start/release stop, combo cancellation, old-key reverse guards, and the settings select.
- `node scripts/qa/call-button-tri.mjs` (CDP Edge) — 31 passed, 0 failed, including short-press start, combo cancellation, second short-press send, long-hold send, three-state keyboard interrupt cycle, and old-key reverse guards; the old Space assertion is gone.
- `npm run voice-smoke` — 84/84 checks passed
- `node scripts/qa/call-sweep.mjs` (CDP Edge) — 118 passed, 11 failed; the same 11 failures reproduce on the `v0.32.1` baseline (Silero/ONNX asset availability, mock-turn timing, and an existing phone bottom-sheet assertion). No new failures from this change.
- Two independent read-only reviews were held; their findings (server-sync loss of the local hotkey, chat press dead zone, QA wording/guard gaps, release-note contradictions) were fixed and re-verified before the release commit.

## Upgrading

Restart `:8788` after upgrading; skipping it leaves the old bundle in service.

1. Stop the running cockpit (or let its service manager restart it).
2. Start the upgraded build; for a source checkout: `bash scripts/dev.sh promote v0.33.0`.
3. Confirm `curl -s --noproxy '*' http://127.0.0.1:8788/healthz` returns `ok: true`.
4. Confirm `curl -s --noproxy '*' http://127.0.0.1:8788/api/version` reports the new commit, then hard-refresh the browser (Cmd+Shift+R).

Running sessions are briefly interrupted and resume automatically. The gateway and Hermes fork are unchanged and need no restart.

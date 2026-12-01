// One configurable hold-to-talk key, shared by the chat composer and the call.
//
// Why `code` and not `key`/`altKey`: both Option keys report `key: "Alt"` and set `altKey`.
// Only `code` separates them ("AltRight" is the physical right Option / AltGr key), which is
// exactly what the operator asked for. The rule is the same in both surfaces:
//   1. ignore `repeat`;
//   2. any OTHER keydown while the key is held cancels the gesture — Option+letter must stay
//      a dead key / input-method combo, not become a half-spoken sentence;
//   3. `preventDefault` only on the keydown we accept, never on the cancelled ones;
//   4. Space is not a character we want to steal while the operator is typing. Modifier keys
//      are safe in the chat textarea (bare Option/Ctrl types nothing), so those are allowed there.

import type { VoicePrefs } from "./voice";

export type VoiceHotkey = NonNullable<VoicePrefs["hotkey"]>;

/** Hold past this to start dictation immediately; a release before it is a short press. */
export const HOT_KEY_HOLD_MS = 250;

export const VOICE_HOTKEYS: { value: VoiceHotkey; label: string }[] = [
  { value: "AltRight", label: "右 Option（⌥，默认）" },
  { value: "ControlLeft", label: "左 Ctrl" },
  { value: "Space", label: "空格" },
  { value: "off", label: "关闭键盘快捷键" },
];

export function hotkeyOf(prefs: VoicePrefs): VoiceHotkey {
  return prefs.hotkey ?? "AltRight";
}

export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
}

/** Chat composer: modifier keys are allowed while the textarea is focused (that is where dictation
 *  lands). Call: no text field may steal the key. Space is never allowed on a typing target. */
export function hotkeyAllowed(target: EventTarget | null, key: VoiceHotkey, surface: "chat" | "call"): boolean {
  if (key === "off") return false;
  if (!isTypingTarget(target)) return true;
  return surface === "chat" && key !== "Space";
}

/** The chosen key itself SETS its modifier flag (AltRight → altKey, ControlLeft → ctrlKey).
 *  Only the OTHER modifiers mean "this is a shortcut, not a bare hold". */
export function hotkeyModifiersBlock(e: KeyboardEvent, key: VoiceHotkey): boolean {
  if (key === "AltRight") return e.metaKey || e.ctrlKey || e.shiftKey;
  if (key === "ControlLeft") return e.metaKey || e.altKey || e.shiftKey;
  return e.metaKey || e.ctrlKey || e.altKey || e.shiftKey;
}

export function isHotkeyDown(e: KeyboardEvent, key: VoiceHotkey): boolean {
  return key !== "off" && e.code === key && !e.repeat && !hotkeyModifiersBlock(e, key);
}

export function isHotkeyUp(e: KeyboardEvent, key: VoiceHotkey | string): boolean {
  return key !== "off" && e.code === key && !e.repeat;
}

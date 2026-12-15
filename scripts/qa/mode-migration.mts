// Unit checks for the 2026-12-15 call overhaul: the call now has exactly two engines —
// 按键打断 (button, cascade) and 实时通话 (live, Qwen realtime) — and the retired values
// (voice / keyword / wakePhrase / caption toggle) must normalize away on both sides.
//
// Run: npx tsx scripts/qa/mode-migration.mts
import { CALL_DEFAULT, INTERRUPT_MODES, normalizeCall } from "../../packages/web/src/callSettings.ts";
import { CALL_DEFAULT as SERVER_CALL_DEFAULT } from "../../packages/server/src/settings.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

// --- 1. shipped defaults -----------------------------------------------------------------------
check("default mode is button", CALL_DEFAULT.interruptMode === "button", CALL_DEFAULT.interruptMode);
check("only two modes are offered", INTERRUPT_MODES.length === 2
  && INTERRUPT_MODES.map((m) => m.id).join(",") === "button,live", JSON.stringify(INTERRUPT_MODES.map((m) => m.id)));
check("button is the leftmost mode", INTERRUPT_MODES[0].id === "button");
check("retired fields are gone from the web shape", !("wakePhrase" in CALL_DEFAULT) && !("caption" in CALL_DEFAULT));
check("retired fields are gone from the server shape", !("wakePhrase" in SERVER_CALL_DEFAULT) && !("caption" in SERVER_CALL_DEFAULT));

// --- 2. legacy migration: old rows must not open in a hidden mode -------------------------------
{
  const old = normalizeCall({ interruptMode: "voice", wakePhrase: "hi, Tus", caption: false });
  check("legacy voice migrates to button", old.interruptMode === "button", old.interruptMode);
  check("legacy wake phrase is dropped", !("wakePhrase" in old));
  check("legacy caption toggle is dropped", !("caption" in old));
  const kw = normalizeCall({ interruptMode: "keyword", wakePhrase: "小灵" });
  check("legacy keyword migrates to button", kw.interruptMode === "button", kw.interruptMode);
  const none = normalizeCall(null);
  check("no stored settings -> button", none.interruptMode === "button", none.interruptMode);
}

// --- 3. deliberate choices are preserved -------------------------------------------------------
{
  const live = normalizeCall({ interruptMode: "live" });
  check("an explicit live choice survives", live.interruptMode === "live", live.interruptMode);
  const cc = normalizeCall({ captionFace: false, captionMoodLabel: true, captionFaceScale: 150 });
  check("captions face prefs survive", cc.captionFace === false && cc.captionMoodLabel === true && cc.captionFaceScale === 150,
    JSON.stringify(cc));
  const junk = normalizeCall({ interruptMode: "bogus" });
  check("unknown mode falls back to button", junk.interruptMode === "button", junk.interruptMode);
}

// --- 4. server and web agree on the shipped defaults ---------------------------------------------
check("server ships the same mode as the web", SERVER_CALL_DEFAULT.interruptMode === CALL_DEFAULT.interruptMode,
  `${SERVER_CALL_DEFAULT.interruptMode} vs ${CALL_DEFAULT.interruptMode}`);
check("server ships the same face prefs as the web",
  SERVER_CALL_DEFAULT.captionFace === CALL_DEFAULT.captionFace
  && SERVER_CALL_DEFAULT.captionMoodLabel === CALL_DEFAULT.captionMoodLabel
  && SERVER_CALL_DEFAULT.captionFaceScale === CALL_DEFAULT.captionFaceScale);

console.log(`\nmode-migration: ${pass} ok / ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;

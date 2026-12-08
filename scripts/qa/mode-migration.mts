// Unit checks for retiring the 语音打断 mode from the frontend (issue #111 follow-up).
// The operator decided voice barge is too hard to get right; only 关键词打断 and 按键打断 remain,
// and the shipped wake phrase is 「摇摇」 (扶摇的摇). The server still stores old values for a while,
// so normalizeCall MUST migrate them or a fresh install would open in a now-hidden mode.
//
// Run: npx tsx scripts/qa/mode-migration.mts
import {
  CALL_DEFAULT, INTERRUPT_MODES, normalizeCall, matchesWakePhrase,
} from "../../packages/web/src/callSettings.ts";
import { CALL_DEFAULT as SERVER_CALL_DEFAULT } from "../../packages/server/src/settings.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

// --- 1. shipped defaults -----------------------------------------------------------------------
check("default mode is button", CALL_DEFAULT.interruptMode === "button", CALL_DEFAULT.interruptMode);
check("default wake phrase is 摇摇", CALL_DEFAULT.wakePhrase === "摇摇", CALL_DEFAULT.wakePhrase);
check("captions default on", CALL_DEFAULT.caption === true, String(CALL_DEFAULT.caption));
check("only two modes are offered", INTERRUPT_MODES.length === 2
  && INTERRUPT_MODES.every((m) => m.id !== "voice"), JSON.stringify(INTERRUPT_MODES.map((m) => m.id)));
check("button is the leftmost mode", INTERRUPT_MODES[0].id === "button",
  JSON.stringify(INTERRUPT_MODES.map((m) => m.id)));

// --- 2. legacy migration: an untouched old install must not open in a hidden mode ---------------
{
  const old = normalizeCall({
    interruptMode: "voice", bargeSensitivity: 60, bargeMs: 300, silenceMs: 1500, minChars: 3,
    wakePhrase: "hi, Tus",
  });
  check("legacy voice mode migrates to button", old.interruptMode === "button", old.interruptMode);
  check("legacy hi,Tus phrase migrates to 摇摇", old.wakePhrase === "摇摇", old.wakePhrase);
}
{
  const none = normalizeCall(null);
  check("no stored settings -> button/摇摇/captions on",
    none.interruptMode === "button" && none.wakePhrase === "摇摇" && none.caption === true,
    JSON.stringify(none));
}

// --- 3. deliberate choices are preserved -------------------------------------------------------
{
  const button = normalizeCall({ interruptMode: "button", wakePhrase: "hi, Tus" });
  check("an explicit button choice survives", button.interruptMode === "button", button.interruptMode);
  const custom = normalizeCall({ interruptMode: "keyword", wakePhrase: "小灵" });
  check("a custom phrase survives", custom.wakePhrase === "小灵", custom.wakePhrase);
  const cc = normalizeCall({ caption: false });
  check("an explicit captions choice survives", cc.caption === false, String(cc.caption));
  const junk = normalizeCall({ caption: "yes" });
  check("a non-boolean captions value falls back to the default", junk.caption === true, String(junk.caption));
}

// --- 4. 摇摇 matches the way ASR writes it ------------------------------------------------------
check("摇摇 matches itself", matchesWakePhrase("摇摇", "摇摇"));
check("spaced 摇 摇 matches (ASR inserts spaces)", matchesWakePhrase("小 摇 摇 同学", "摇摇"));
check("a different homophone does not match (扶摇的摇 is explicit)", !matchesWakePhrase("遥遥", "摇摇"));

// --- 5. server and web agree on what "shipped" means -------------------------------------------
// The two CALL_DEFAULTs drifted before (server voice/hi,Tus vs web keyword/摇摇) and the old install
// kept the retired values forever. These three assertions pin the cross-layer contract.
check("server ships the same mode as the web", SERVER_CALL_DEFAULT.interruptMode === CALL_DEFAULT.interruptMode,
  `${SERVER_CALL_DEFAULT.interruptMode} vs ${CALL_DEFAULT.interruptMode}`);
check("server ships the same wake phrase as the web", SERVER_CALL_DEFAULT.wakePhrase === CALL_DEFAULT.wakePhrase,
  `${SERVER_CALL_DEFAULT.wakePhrase} vs ${CALL_DEFAULT.wakePhrase}`);
check("server ships the same caption default as the web", SERVER_CALL_DEFAULT.caption === CALL_DEFAULT.caption,
  `${SERVER_CALL_DEFAULT.caption} vs ${CALL_DEFAULT.caption}`);

console.log(`\nmode-migration: ${pass} ok / ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;

// OpenAI API spend settings: prefs.openaiCycleStartDay default 1, allowed 1..28, persisted through
// the existing /api/settings preferences path (savePrefs), and exposed to publicSettings.
//
//   npx tsx scripts/qa/openai-spend-settings-units.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { Store } = await import("../../packages/server/src/store/store.ts");
const {
  OPENAI_CYCLE_START_RANGE, PREFS_DEFAULT, clampOpenaiCycleStartDay,
  getSettings, initSettings, publicSettings, savePrefs,
} = await import("../../packages/server/src/settings.ts");

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentus-openai-cycle-"));
try {
  check("default is 1 and range is 1..28",
    PREFS_DEFAULT.openaiCycleStartDay === 1
    && OPENAI_CYCLE_START_RANGE[0] === 1 && OPENAI_CYCLE_START_RANGE[1] === 28);

  check("clamp helper folds bad values into 1..28",
    clampOpenaiCycleStartDay(undefined) === 1
    && clampOpenaiCycleStartDay(Number.NaN) === 1
    && clampOpenaiCycleStartDay(0) === 1
    && clampOpenaiCycleStartDay(-5) === 1
    && clampOpenaiCycleStartDay(99) === 28
    && clampOpenaiCycleStartDay(15) === 15
    && clampOpenaiCycleStartDay(15.6) === 16);

  // Fresh store: default 1 is visible in getSettings and publicSettings and persisted.
  const dbPath = path.join(dir, "settings.sqlite");
  const db = new Store(dbPath);
  initSettings(dir, db);
  check("fresh install defaults to openaiCycleStartDay 1",
    getSettings().prefs.openaiCycleStartDay === 1,
    JSON.stringify(getSettings().prefs));
  const pub = publicSettings() as { prefs?: { openaiCycleStartDay?: number }; prefsDefaults?: { openaiCycleStartDay?: number }; openaiCycleStartRange?: [number, number] };
  check("publicSettings exposes the current prefs value, default and range",
    pub.prefs?.openaiCycleStartDay === 1
    && pub.prefsDefaults?.openaiCycleStartDay === 1
    && Array.isArray(pub.openaiCycleStartRange)
    && pub.openaiCycleStartRange[0] === 1 && pub.openaiCycleStartRange[1] === 28);

  // Saving through savePrefs (the /api/settings prefs route) persists and is returned by publicSettings.
  savePrefs({ openaiCycleStartDay: 15 });
  check("savePrefs stores a valid day (15)",
    getSettings().prefs.openaiCycleStartDay === 15
    && (publicSettings() as { prefs?: { openaiCycleStartDay?: number } }).prefs?.openaiCycleStartDay === 15);

  // Reload from the same DB: explicit choice survives.
  const db2 = new Store(dbPath);
  initSettings(dir, db2);
  check("explicit day survives a reload",
    getSettings().prefs.openaiCycleStartDay === 15,
    JSON.stringify(getSettings().prefs));

  // Out-of-range values are clamped, not stored verbatim.
  savePrefs({ openaiCycleStartDay: 0 });
  check("below-range value clamps to 1", getSettings().prefs.openaiCycleStartDay === 1);
  savePrefs({ openaiCycleStartDay: 99 });
  check("above-range value clamps to 28", getSettings().prefs.openaiCycleStartDay === 28);
  savePrefs({ openaiCycleStartDay: 28.4 });
  check("fractional value rounds then clamps (28.4 -> 28)", getSettings().prefs.openaiCycleStartDay === 28);

  let threw = false;
  try { savePrefs({ openaiCycleStartDay: "abc" }); } catch { threw = true; }
  check("non-numeric value is rejected and the previous value stays", threw && getSettings().prefs.openaiCycleStartDay === 28);

  // An older prefs row without the field adopts the default; an out-of-range stored field clamps on load.
  const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentus-openai-cycle-old-"));
  try {
    const oldDb = new Store(path.join(oldDir, "old.sqlite"));
    oldDb.setSetting("prefs", { ...PREFS_DEFAULT, openaiCycleStartDay: undefined });
    initSettings(oldDir, oldDb);
    check("legacy prefs row missing the field gets default 1",
      getSettings().prefs.openaiCycleStartDay === 1, JSON.stringify(getSettings().prefs));

    const badDb = new Store(path.join(oldDir, "bad.sqlite"));
    badDb.setSetting("prefs", { ...PREFS_DEFAULT, openaiCycleStartDay: 400 });
    initSettings(oldDir, badDb);
    check("stored out-of-range day clamps to 28 on load",
      getSettings().prefs.openaiCycleStartDay === 28, JSON.stringify(getSettings().prefs));
  } finally {
    fs.rmSync(oldDir, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

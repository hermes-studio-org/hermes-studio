// #163 — cockpitSend ships ON for a fresh install, while an explicitly stored `false` survives.
//
// Two separate promises:
//   1. a new data dir gets `agent.cockpitSend === true` (so cockpit/secretary deliveries work out of
//      the box, no manual settings-page toggle and no `sends_disabled at ensure_session`);
//   2. a user who explicitly saved `false` is not silently re-enabled on reload.
//
//   npx tsx scripts/qa/cockpit-send-default-units.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { Store } = await import("../../packages/server/src/store/store.ts");
const { AGENT_DEFAULT, initSettings, getSettings, saveAgent } = await import("../../packages/server/src/settings.ts");

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `  — ${detail}` : ""}`);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentus-send-default-"));
try {
  check("AGENT_DEFAULT.cockpitSend is true (#163)", AGENT_DEFAULT.cockpitSend === true, String(AGENT_DEFAULT.cockpitSend));

  // Fresh store: initSettings must expose true AND persist that default for the fresh box.
  const freshDb = path.join(dir, "fresh.sqlite");
  const fresh = new Store(freshDb);
  initSettings(dir, fresh);
  check("fresh install reads cockpitSend=true from /api/settings data", getSettings().agent.cockpitSend === true,
    JSON.stringify(getSettings().agent));
  const persisted = fresh.listSettings() as { agent?: { cockpitSend?: boolean } };
  check("fresh install persists cockpitSend=true", persisted.agent?.cockpitSend === true,
    JSON.stringify(persisted.agent));

  // Explicit opt-out survives a reload of the same DB.
  saveAgent({ cockpitSend: false });
  const optOut = new Store(freshDb);
  initSettings(dir, optOut);
  check("explicitly saved false survives initSettings", getSettings().agent.cockpitSend === false,
    JSON.stringify(getSettings().agent));
  const reloaded = optOut.listSettings() as { agent?: { cockpitSend?: boolean } };
  check("…and the stored false stays false", reloaded.agent?.cockpitSend === false,
    JSON.stringify(reloaded.agent));

  // An OLD row that explicitly stored false (while the shipped default was still false) is not
  // overwritten either.
  const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentus-send-old-"));
  try {
    const oldDb = path.join(oldDir, "old.sqlite");
    const old = new Store(oldDb);
    old.setSetting("agent", { ...AGENT_DEFAULT, cockpitSend: false });
    initSettings(oldDir, old);
    check("old explicitly-saved false is preserved (not force-overwritten)", getSettings().agent.cockpitSend === false,
      JSON.stringify(getSettings().agent));
  } finally {
    fs.rmSync(oldDir, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

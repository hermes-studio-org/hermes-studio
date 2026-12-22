// Named mutations for #163 / #164 — every fix is reverted one at a time and the focused test must
// turn red (killed). Restores each file before moving on, so the tree never stays mutated.
//
// Run: npx tsx scripts/qa/mutation-reply-dedup-166.mts
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SM = path.join(ROOT, "packages/server/src/acp/session-manager.ts");
const STORE = path.join(ROOT, "packages/server/src/store/store.ts");
const SETTINGS = path.join(ROOT, "packages/server/src/settings.ts");
const BODY = path.join(ROOT, "packages/server/src/acp/reply-body.ts");
const CLI = path.join(ROOT, "bin/cli.mjs");

type Mut = { id: string; file: string; from: string; to: string; test: string[]; why: string };
const MUTS: Mut[] = [
  {
    id: "M1 fresh default off", file: SETTINGS,
    from: "idleKillMin: 5, warmSlots: 5, warmTtlHours: 24, cockpitSend: true, completionWake: true, modelWriteBack: true,",
    to: "idleKillMin: 5, warmSlots: 5, warmTtlHours: 24, cockpitSend: false, completionWake: true, modelWriteBack: true,",
    test: ["npx", "tsx", "scripts/qa/cockpit-send-default-units.mts"],
    why: "cockpitSend default flips back to false (#163)",
  },
  {
    id: "M2 explicit false overwritten", file: SETTINGS,
    from: "if (typeof r.cockpitSend === \"boolean\") out.cockpitSend = r.cockpitSend;",
    to: "out.cockpitSend = true;",
    test: ["npx", "tsx", "scripts/qa/cockpit-send-default-units.mts"],
    why: "reload force-enables users who saved false (#163)",
  },
  {
    id: "M3 R1 self-delivery ignored", file: SM,
    from: "if (selfAt != null) suppressed = \"self\";",
    to: "if (false && selfAt != null) suppressed = \"self\";",
    test: ["node", "scripts/qa/reply-dedup-164.mjs"],
    why: "fallback re-attaches body even after target self-pushed (R1)",
  },
  {
    id: "M4 completion notice counted as self-push", file: STORE,
    from: "          and json_extract(payload, '$.completion') is null\n",
    to: "",
    test: ["node", "scripts/qa/reply-dedup-164.mjs"],
    why: "own neutral receipt masquerades as target self-delivery (R1/R2)",
  },
  {
    id: "M5 R2 fingerprint dedup removed", file: SM,
    from: "else if (body && sameDeliveredBody(priorBody, body)) suppressed = \"same\";",
    to: "else if (false && body && sameDeliveredBody(priorBody, body)) suppressed = \"same\";",
    test: ["node", "scripts/qa/reply-dedup-164.mjs"],
    why: "neutral → timeout repeats the same body (R2)",
  },
  {
    id: "M6 R3 warning removed", file: SM,
    from: "正文可能与该会话此前自行推送的内容重复，请先核是否已处置",
    to: "",
    test: ["node", "scripts/qa/reply-dedup-164.mjs"],
    why: "neutral notice loses the duplicate-check warning (R3)",
  },
  {
    id: "M7 R4 conclusion gate always true", file: BODY,
    from: "return stopReason === \"end_turn\";",
    to: "return true;",
    test: ["npx", "tsx", "scripts/qa/reply-dedup-units.mts"],
    why: "non-end_turn turns would quote arbitrary fragments as the conclusion (R4)",
  },
  {
    id: "M8 R5 settle downgraded to cancel", file: CLI,
    from: "const data = await postJSON(\"/api/cockpit/replies\", { id: replyId, settle: true });",
    to: "const data = await postJSON(\"/api/cockpit/replies\", { id: replyId });",
    test: ["node", "scripts/qa/reply-dedup-164.mjs"],
    why: "silent settle posts a cancellation receipt instead (R5)",
  },
  {
    id: "M9 R5 origin allowed to settle", file: SM,
    from: "if (caller && row.target !== caller) return { status: \"forbidden\" };",
    to: "if (caller && row.origin !== caller) return { status: \"forbidden\" };",
    test: ["node", "scripts/qa/reply-dedup-164.mjs"],
    why: "target-only silent settle check inverted (R5 auth)",
  },
];

let killed = 0, survived = 0;
const results: string[] = [];
for (const m of MUTS) {
  const original = fs.readFileSync(m.file, "utf8");
  if (!original.includes(m.from)) {
    console.log(`  SETUP-FAIL ${m.id}: anchor not found in ${path.relative(ROOT, m.file)}`);
    survived++;
    results.push(`${m.id}: SETUP-FAIL`);
    continue;
  }
  let failed = false, detail = "";
  try {
    fs.writeFileSync(m.file, original.replace(m.from, m.to));
    try {
      execFileSync(m.test[0], m.test.slice(1), { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
      detail = "tests still passed";
    } catch (e) {
      failed = true;
      const out = `${String(e.stdout ?? "")}\n${String(e.stderr ?? "")}`;
      const line = out.split("\n").find((l) => l.includes("FAIL ") || l.includes("SyntaxError") || l.includes("error [")) ?? "non-zero exit";
      detail = line.trim().slice(0, 160);
    }
  } finally {
    fs.writeFileSync(m.file, original);
  }
  if (failed) { killed++; console.log(`  killed   ${m.id} — ${detail}`); results.push(`${m.id}: killed — ${detail}`); }
  else { survived++; console.log(`  SURVIVED ${m.id} — ${m.why}`); results.push(`${m.id}: SURVIVED`); }
}
console.log(`\n${survived === 0 ? "PASS" : "FAIL"} — ${killed} killed, ${survived} survived`);
process.exit(survived === 0 ? 0 : 1);

// Named mutations for the 0.63.4 reply-registration merge / delivery coalescing fix.
// Each mutation reverts one guard and the focused regression must turn red.
//
// Run: npx tsx scripts/qa/mutation-reply-merge.mts
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SM = path.join(ROOT, "packages/server/src/acp/session-manager.ts");
type Mut = { id: string; from: string; to: string; test: string[]; why: string };
const MUTS: Mut[] = [
  {
    id: "M1 registration merge disabled", from: "if (r.turnSeq != null && existingRows) {",
    to: "if (false && r.turnSeq != null && existingRows) {",
    test: ["node", "scripts/qa/reply-merge-same-turn.mjs"],
    why: "same-turn repeated --reply-on-done creates separate rows/deliveries again",
  },
  {
    id: "M2 delivery grouping disabled", from: "else groups[at].push(entry);",
    to: "else groups.push([entry]);",
    test: ["npx", "tsx", "scripts/qa/turn-reply-units.mts"],
    why: "duplicate entries for one origin→target→turn no longer collapse at delivery",
  },
  {
    id: "M3 queued same-turn coalescing disabled", from: "out[i] = mergeSameTurnCompletions([out[i], item]);",
    to: "out[i] = out[i];",
    test: ["npx", "tsx", "scripts/qa/turn-reply-units.mts"],
    why: "pending queue drops the duplicate brief/body merge fallback",
  },
  {
    id: "M4 brief merge keeps only the first brief", from: "const joined = `${first}；${next}`;",
    to: "const joined = first;",
    test: ["npx", "tsx", "scripts/qa/turn-reply-units.mts"],
    why: "a steer supplement's brief disappears from the merged receipt",
  },
];

let killed = 0, survived = 0;
for (const m of MUTS) {
  const original = fs.readFileSync(SM, "utf8");
  if (!original.includes(m.from)) {
    console.log(`  SETUP-FAIL ${m.id}: anchor not found`);
    survived += 1;
    continue;
  }
  let red = false, detail = "";
  try {
    fs.writeFileSync(SM, original.replace(m.from, m.to));
    try {
      execFileSync(m.test[0], m.test.slice(1), {
        cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000,
        env: { ...process.env, STUDIO_COCKPIT_BIN: "", STUDIO_COCKPIT_ENDPOINT: "",
          STUDIO_COCKPIT_SESSION: "", STUDIO_COCKPIT_TOKEN: "" },
      });
      detail = "tests still passed";
    } catch (e) {
      red = true;
      detail = `failed as expected (${String(e.status ?? "timeout")})`;
    }
  } finally {
    fs.writeFileSync(SM, original);
  }
  if (red) { killed += 1; console.log(`  ok   ${m.id} — ${detail} (${m.why})`); }
  else { survived += 1; console.log(`  FAIL ${m.id} — ${detail} (${m.why})`); }
}
console.log(`\n${survived === 0 ? "PASS" : "FAIL"} — ${killed} killed, ${survived} survived`);
process.exit(survived === 0 ? 0 : 1);

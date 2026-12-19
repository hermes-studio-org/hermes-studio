// Named-mutation harness for the proactivity v0.60.0 QA suite.
// Each mutation temporarily breaks one fix, runs the owning test, and requires the named assertion
// to turn RED before restoring the file. A surviving mutation is a test gap, not a pass.
// Run: npx tsx scripts/qa/mutation-v060.mts
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
type Mutation = { name: string; file: string; old: string; next: string; test: string; expect: string };
const M: Mutation[] = [
  { name: "quiet marker honoured", file: "packages/server/src/watch/routing.ts",
    old: "export function eventIsQuiet(raw: Record<string, unknown>): boolean {\n  if (raw.quiet === true) return true;\n  const s = typeof raw.summary === \"string\" ? raw.summary.trim() : \"\";\n  return /^\\[(?:quiet|silent)\\]$/i.test(s);\n}",
    next: "export function eventIsQuiet(_raw: Record<string, unknown>): boolean {\n  return false;\n}",
    test: "scripts/qa/proactivity-v060.mts", expect: "FAIL  7 quiet" },
  { name: "quiet-hours deferred row wakes when window ends", file: "packages/server/src/watch/service.ts",
    old: "for (const row of store.listOutbox(\"pending\")) {",
    next: "for (const row of ([] as ReturnType<typeof store.listOutbox>)) {",
    test: "scripts/qa/proactivity-v060.mts", expect: "FAIL  9 quiet hours: window end" },
  { name: "source_key dedupe", file: "packages/server/src/watch/service.ts",
    old: "if (sourceKey && store.hasWatchEventSource(id, sourceKey)) {",
    next: "if (false && sourceKey && store.hasWatchEventSource(id, sourceKey)) {",
    test: "scripts/qa/proactivity-v060.mts", expect: "FAIL  10 source_key UNIQUE" },
  { name: "readonly role rejects write", file: "packages/server/src/auth.ts",
    old: "readOnly: true };\n  }",
    next: "readOnly: false };\n  }",
    test: "scripts/qa/proactivity-v060.mts", expect: "FAIL  8 readonly role" },
  { name: "busy check keeps attention queued", file: "packages/server/src/watch/service.ts",
    old: "if (row.sessionId && this.#deps.isSessionBusy?.(row.sessionId)) {",
    next: "if (false && row.sessionId && this.#deps.isSessionBusy?.(row.sessionId)) {",
    test: "scripts/qa/proactivity-contract-units.mts", expect: "FAIL C busy: attention held" },
  { name: "one target per tick", file: "packages/server/src/watch/service.ts",
    old: "break; // one target per tick",
    next: "// mutation: no break (all targets in one tick)",
    test: "scripts/qa/proactivity-contract-units.mts", expect: "FAIL D politeness" },
  { name: "digest notes do not fold", file: "packages/server/src/store/store.ts",
    old: "if (note.fold !== false && last && last.seq === edge.seq) {",
    next: "if (last && last.seq === edge.seq) {",
    test: "scripts/qa/proactivity-contract-units.mts", expect: "FAIL D politeness" },
  { name: "3 consecutive stalled creates replan", file: "packages/server/src/watch/ledger.ts",
    old: "const stalled = goal.evaluations.slice(-3); // getGoal already includes this evaluation",
    next: "const stalled = [...goal.evaluations, evaluation].slice(-3);",
    test: "scripts/qa/proactivity-contract-units.mts", expect: "FAIL G ledger: partial #2" },
  { name: "observer forbidden action rejected", file: "packages/server/src/watch/observer.ts",
    old: "if (bad) { error = `observer_error: disallowed action blocked: ${bad}`; verdict = null; }",
    next: "if (false && bad) { error = `observer_error: disallowed action blocked: ${bad}`; verdict = null; }",
    test: "scripts/qa/proactivity-contract-units.mts", expect: "FAIL F read-only observer" },
  { name: "observer hourly budget", file: "packages/server/src/watch/observer.ts",
    old: "if (hour >= this.#budget.perHour) return { ok: false, why: \"hourly budget reached\" };",
    next: "if (false) return { ok: false, why: \"hourly budget reached\" };",
    test: "scripts/qa/proactivity-contract-units.mts", expect: "FAIL F hourly budget" },
  { name: "observer auto-pause after 3 raised", file: "packages/server/src/watch/observer.ts",
    old: "if (raised >= 3) {",
    next: "if (false && raised >= 3) {",
    test: "scripts/qa/proactivity-contract-units.mts", expect: "FAIL F auto-pause" },
];

let killed = 0, survived = 0;
for (const m of M) {
  const abs = path.join(REPO, m.file);
  const orig = fs.readFileSync(abs, "utf8");
  if (!orig.includes(m.old)) {
    console.log(`FAIL  mutation ${m.name}: anchor not found in ${m.file}`);
    survived++;
    continue;
  }
  let out = "";
  try {
    fs.writeFileSync(abs, orig.replace(m.next === "" ? m.old : m.old, m.next));
    try {
      out = execFileSync(process.execPath, ["--import", "tsx", m.test], { cwd: REPO, encoding: "utf8", timeout: 180_000 });
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string };
      out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    }
  } finally {
    fs.writeFileSync(abs, orig);
  }
  const red = out.includes(m.expect) && out.includes("FAIL");
  if (red) { killed++; console.log(`KILLED  ${m.name} — ${m.expect}`); }
  else { survived++; console.log(`SURVIVED  ${m.name} — expected ${m.expect}`); }
}
console.log(`\nmutation-v060: ${killed} killed, ${survived} survived`);
process.exit(survived ? 1 : 0);

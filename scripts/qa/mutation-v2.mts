// Named-mutation harness for the v0.61.0 proactive-watch-v2 QA suite.
// Each mutation breaks one contract in the implementation, runs the owning test, requires the named
// assertion to turn RED, then restores the file. A surviving mutation is a test gap, not a pass.
// Run: npx tsx scripts/qa/mutation-v2.mts
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
type Mutation = { name: string; file: string; old: string; next: string; test: string; expect: string };
const M: Mutation[] = [
  { name: "schedule onceAt fires at due time", file: "packages/server/src/watch/schedule.ts",
    old: "  if (s.onceAt != null) return s.onceAt;",
    next: "  if (s.onceAt != null) return from + 60_000;",
    test: "scripts/qa/proactivity-v2.mts", expect: "FAIL  9 scheduled: onceAt fires" },
  { name: "failed/unmet dependency keeps watch waiting", file: "packages/server/src/watch/service.ts",
    old: "export function dependenciesSatisfied(store: Store, deps: string[]): boolean {\n  return deps.every((id) => {",
    next: "export function dependenciesSatisfied(store: Store, deps: string[]): boolean {\n  return true || deps.every((id) => {",
    test: "scripts/qa/proactivity-v2.mts", expect: "FAIL  16 dependsOn: dependent watch starts waiting" },
  { name: "merge window merges attention items into one wake", file: "packages/server/src/watch/runtime.ts",
    old: "const existing = store.findMergeableWakeJob(cur.ownerSessionId, now - policy.mergeWindowMs);",
    next: "const existing = null as ReturnType<Store[\"findMergeableWakeJob\"]>;",
    test: "scripts/qa/proactivity-v2.mts", expect: "FAIL  12 merge window: 3 attention items merge" },
  { name: "cooldown skips second wake", file: "packages/server/src/watch/runtime.ts",
    old: "if (last && last.delivered && now - last.at < policy.cooldownMs) {",
    next: "if (false && last && last.delivered && now - last.at < policy.cooldownMs) {",
    test: "scripts/qa/proactivity-v2.mts", expect: "FAIL  13 cooldown: second wake inside cooldown" },
  { name: "hourly wake budget", file: "packages/server/src/watch/runtime.ts",
    old: "if (n >= policy.maxPerHour) {",
    next: "if (false && n >= policy.maxPerHour) {",
    test: "scripts/qa/proactivity-v2.mts", expect: "FAIL  13 budget: hourly wake cap" },
  { name: "daily wake budget", file: "packages/server/src/watch/runtime.ts",
    old: "if (n >= policy.maxPerDay) {",
    next: "if (false && n >= policy.maxPerDay) {",
    test: "scripts/qa/proactivity-v2.mts", expect: "FAIL  14 budget: daily wake cap" },
  { name: "readonly token rejects writes", file: "packages/server/src/auth.ts",
    old: "return { kind: \"token\", username: `${st.username}:readonly`, expiresAt: null, readOnly: true };",
    next: "return { kind: \"token\", username: `${st.username}:readonly`, expiresAt: null, readOnly: false };",
    test: "scripts/qa/proactivity-v2.mts", expect: "FAIL  5 readonly: ALL writes return 403" },
  { name: "quiet marker never wakes", file: "packages/server/src/watch/service.ts",
    old: "        if (quiet) {\n          // `[quiet]` / `[SILENT]` protocol marker: state + panel only, never a push or wake-up.\n        } else if (level === \"off\") {",
    next: "        if (false && quiet) {\n          // `[quiet]` / `[SILENT]` protocol marker: state + panel only, never a push or wake-up.\n        } else if (level === \"off\") {",
    test: "scripts/qa/proactivity-v060.mts", expect: "FAIL  7 quiet" },
  { name: "wake failure accounts wake_failed + attempt", file: "packages/server/src/watch/runtime.ts",
    old: "this.#recordRun(job.watchId, { kind: \"wake\", at: now, verdict: \"failed\", decision: \"wake_failed\", summary: \"无法唤醒 owner：owner session not found\", error: \"owner session not found\" });",
    next: "this.#recordRun(job.watchId, { kind: \"wake\", at: now, verdict: \"failed\", decision: \"wake_skipped\", summary: \"无法唤醒 owner：owner session not found\", error: \"owner session not found\" });",
    test: "scripts/qa/proactivity-v2.mts", expect: "FAIL  13 wake failure: bounded failure" },
];

let killed = 0, survived = 0;
const only = process.env.MUTATION_ONLY ?? "";
for (const m of M) {
  if (only && !m.name.includes(only)) continue;
  const abs = path.join(REPO, m.file);
  const orig = fs.readFileSync(abs, "utf8");
  if (!orig.includes(m.old)) {
    console.log(`FAIL  mutation ${m.name}: anchor not found in ${m.file}`);
    survived++;
    continue;
  }
  let out = "";
  try {
    fs.writeFileSync(abs, orig.replace(m.old, m.next));
    try {
      out = execFileSync(process.execPath, ["--import", "tsx", m.test], { cwd: REPO, encoding: "utf8", timeout: 240_000 });
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string };
      out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    }
  } finally {
    fs.writeFileSync(abs, orig);
  }
  const red = out.includes(m.expect);
  if (red) { killed++; console.log(`KILLED  ${m.name} — ${m.expect}`); }
  else {
    survived++;
    const fails = out.split("\n").filter((l) => l.startsWith("FAIL") || l.includes("FATAL")).slice(0, 4).join(" | ");
    console.log(`SURVIVED  ${m.name} — expected ${m.expect}${fails ? ` (saw: ${fails})` : ""}`);
  }
}
console.log(`\nmutation-v2: ${killed} killed, ${survived} survived`);
process.exit(survived ? 1 : 0);

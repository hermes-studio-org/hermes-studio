// Named-mutation harness for the v0.62.0 fork-patrol QA suite.
// Run: npx tsx scripts/qa/mutation-fork.mts   (MUTATION_ONLY substring filter supported)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
type Mutation = { name: string; file: string; old: string; next: string; test: string; expect: string };
const M: Mutation[] = [
  { name: "warm observer fork is reused (no re-fork per patrol)", file: "packages/server/src/watch/patrol-observer.ts",
    old: "const existing = store.getWatchObserver(watchId);\n    if (existing) {",
    next: "const existing = store.getWatchObserver(watchId);\n    if (existing && process.env.MUTATION_NEVER) {",
    test: "scripts/qa/proactivity-fork.mts", expect: "FAIL  fork: second patrol reuses the same warm observer" },
  { name: "incremental evidence cursor advances after a valid look", file: "packages/server/src/watch/runtime.ts",
    old: "if (result && !result.error) {",
    next: "if (result && !result.error && process.env.MUTATION_NEVER) {",
    test: "scripts/qa/proactivity-fork.mts", expect: "FAIL  delta: second look sends only the incremental slice" },
  { name: "terminal/stop/delete releases the observer fork", file: "packages/server/src/watch/patrol-observer.ts",
    old: "async release(watchId: string): Promise<void> {\n    const store = this.#deps.store;",
    next: "async release(watchId: string): Promise<void> {\n    if (watchId) return;\n    const store = this.#deps.store;",
    test: "scripts/qa/proactivity-fork.mts", expect: "FAIL  lifecycle: stop closes and purges the observer fork" },
  { name: "cold fork/resume look gets the cold-start timeout allowance", file: "packages/server/src/watch/observer.ts",
    old: "const lookTimeoutMs = coldStart\n      ? Math.max(this.#budget.timeoutMs, this.#deps.coldStartTimeoutMs ?? OBSERVER_COLD_START_DEFAULT_MS)\n      : this.#budget.timeoutMs;",
    next: "const lookTimeoutMs = this.#budget.timeoutMs;",
    test: "scripts/qa/proactivity-cold-start.mts", expect: "FAIL  cold-start: cold fork look gets the cold-start allowance and succeeds" },
  { name: "needsColdStart marks first/target-change/restored fork looks", file: "packages/server/src/watch/patrol-observer.ts",
    old: "if (input.mode !== \"patrol\") return false;",
    next: "if (input.mode !== \"patrol\" || Date.now() > 0) return false;",
    test: "scripts/qa/proactivity-fork.mts", expect: "FAIL  cold-start: first patrol survives a fork slower than the normal look budget" },
  // #159: no-target patrols take the fresh observer path (new session every look) and must get the
  // cold-start allowance; marking only targeted forks cold reproduced the 15s timeout → stale bug.
  { name: "no-target patrol fresh look gets the cold-start allowance", file: "packages/server/src/watch/patrol-observer.ts",
    old: "if (!targetId) return true;",
    next: "if (!targetId) return false;",
    test: "scripts/qa/proactivity-fork.mts", expect: "FAIL  cold-start: patrol without target gets the cold-start allowance on its fresh observer" },
  // #160: CLI must not use --session as owner; --session is only the target.
  { name: "CLI defaults --owner to caller session, never --session target", file: "bin/cli.mjs",
    old: "else if (!body.ownerSessionId && SELF) body.ownerSessionId = SELF;",
    next: "else if (!body.ownerSessionId) body.ownerSessionId = flags.session || flags[\"session-id\"] || SELF;",
    test: "scripts/qa/watch-cli-docs.mts", expect: "FAIL  CLI #160: agent watch create --mode supervise --session <other> succeeds with owner=caller" },
  // #161: stale detection must go through emitEvent/onAttention so urgency=now wakes the owner.
  { name: "stale attention routes through unified event channel (owner wake)", file: "packages/server/src/watch/service.ts",
    old: "this.emitEvent(w.id, { kind: \"attention\", fingerprint: fp, summary, urgency: \"now\", stale: true });",
    next: "this.emitEvent(w.id, { kind: \"attention\", fingerprint: fp, summary, urgency: \"now\", stale: true, quiet: true });",
    test: "scripts/qa/proactivity-stale-wake.mts", expect: "FAIL  stale: urgency=now attention enters the unified channel and wakes the owner" },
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
console.log(`\nmutation-fork: ${killed} killed, ${survived} survived`);
process.exit(survived ? 1 : 0);

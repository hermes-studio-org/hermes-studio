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
  // v0.62.4: no short wall-clock timeout; stall watchdog aborts stuck looks, progress resets it,
  // hard cap bounds hangs while honouring an already emitted parseable JSON verdict, single-flight
  // prevents stacked looks, and failed looks do not advance the success heartbeat (stale wake).
  { name: "stall watchdog aborts a stuck look with the named stalled error", file: "packages/server/src/watch/observer.ts",
    old: "const err = new Error(`observer stalled: no progress for ${stallMs}ms`);\n          controller.abort(err);\n          fail(err);",
    next: "const err = new Error(`observer stalled: no progress for ${stallMs}ms`);\n          controller.abort(err);",
    test: "scripts/qa/proactivity-cold-start.mts", expect: "FAIL  watchdog: no progress for stallMs aborts look and falls back quiet" },
  { name: "progress resets the stall watchdog timer", file: "packages/server/src/watch/observer.ts",
    old: "const reportProgress = () => {\n        if (!stallArmed) return;\n        resetStall();\n      };",
    next: "const reportProgress = () => {\n        if (stallArmed) return;\n      };",
    test: "scripts/qa/proactivity-cold-start.mts", expect: "FAIL  watchdog: progress resets the stall timer" },
  { name: "hard cap bounds a continuously progressing look", file: "packages/server/src/watch/observer.ts",
    old: "const err = new Error(`observer hard limit exceeded (${hardMs}ms)`);\n        controller.abort(err);",
    next: "const err = new Error(`observer hard limit hit (${hardMs}ms)`);\n        controller.abort(err);",
    test: "scripts/qa/proactivity-cold-start.mts", expect: "FAIL  hard-cap: continuously progressing look is bounded" },
  { name: "parseable JSON already emitted at the hard cap wins over fallback", file: "packages/server/src/watch/observer.ts",
    old: "const err = new Error(`observer hard limit exceeded (${hardMs}ms)`);\n        controller.abort(err);",
    next: "const err = new Error(`observer hard limit exceeded (${hardMs}ms)`);\n        fail(err);\n        controller.abort(err);",
    test: "scripts/qa/proactivity-cold-start.mts", expect: "FAIL  hard-cap: parseable JSON emitted at the cap is used" },
  { name: "single-flight engine skips a concurrent look for the same watch", file: "packages/server/src/watch/observer.ts",
    old: "reason: \"patrol already in flight\", skipped: true, durationMs: 0,",
    next: "reason: \"patrol already in flight\", skipped: false, durationMs: 0,",
    test: "scripts/qa/proactivity-cold-start.mts", expect: "FAIL  single-flight: concurrent patrol for the same watch skips" },
  { name: "manual patrol route skips while a look is in flight (single-flight)", file: "packages/server/src/index.ts",
    old: "            else if (runtimeRef.current?.isPatrolInFlight(id)) {\n              // Single-flight: never stack a second observer on the same watch.\n              watchService.broadcastSnapshot();\n              return send(res, 200, { ok: true, watchId: id, skipped: true, inFlight: true, nextRunAt: watchService.detail(id)?.nextRunAt ?? null });",
    next: "            else if (runtimeRef.current?.isPatrolInFlight(id)) {\n              // Single-flight: never stack a second observer on the same watch.\n              watchService.broadcastSnapshot();\n              return send(res, 200, { ok: true, watchId: id, skipped: false, inFlight: true, nextRunAt: watchService.detail(id)?.nextRunAt ?? null });",
    test: "scripts/qa/proactivity-watchdog.mts", expect: "FAIL  single-flight: manual patrol while in flight is skipped" },
  { name: "patrol start does not advance the success heartbeat (lastLookAt)", file: "packages/server/src/watch/runtime.ts",
    old: "const nominal = Math.max(patrol.intervalMs, 50);\n    this.#deps.service.runtimeUpdate(w.id, { nextRunAt: now + nominal });",
    next: "const nominal = Math.max(patrol.intervalMs, 50);\n    this.#deps.service.runtimeUpdate(w.id, { nextRunAt: now + nominal, lastLookAt: now });",
    test: "scripts/qa/proactivity-watchdog.mts", expect: "FAIL  stale: repeated watchdog failures reach stale attention and wake the owner" },
  { name: "watchdog abort releases the observer binding instead of keeping it", file: "packages/server/src/watch/patrol-observer.ts",
    old: "if (opts.signal.aborted || /observer (?:stalled|hard limit|timeout)/i.test(msg)) {\n          await this.#releaseBinding(input.watchId, binding.sid, \"watchdog-abort\");\n          throw e;\n        }",
    next: "if (false && (opts.signal.aborted || /observer (?:stalled|hard limit|timeout)/i.test(msg))) {\n          await this.#releaseBinding(input.watchId, binding.sid, \"watchdog-abort\");\n          throw e;\n        }",
    test: "scripts/qa/proactivity-watchdog.mts", expect: "FAIL  watchdog: stalled observer is aborted, marked degraded, releases its session" },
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

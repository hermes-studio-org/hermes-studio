// v0.62.4 patrol look supervision units.
// No short 15s/45s wall-clock timeout: cold fork, fresh observer and warm reuse all run until a
// verdict. A busy observer with no progress for STALL_MS is aborted (fallback quiet, no false
// attention), observable progress resets the stall timer, and a wide HARD_MS safety cap bounds
// hangs while still honouring a parseable JSON verdict already emitted. One look per watch.
// Run: npx tsx scripts/qa/proactivity-cold-start.mts
import * as obs from "../../packages/server/src/watch/observer.ts";
const { ObserverEngine } = obs;
import type { WatchView } from "../../packages/shared/src/index.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ""}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ""}`); }
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const makeStore = () => {
  const looks: any[] = [];
  const state = { paused: false, raisedWithoutInteraction: 0, budget: {} } as any;
  return {
    looks,
    getObserverState: () => state,
    saveObserverState: (p: any) => { Object.assign(state, p); },
    listObserverLooks: () => looks.slice(),
    addObserverLook: (l: any) => { looks.push(l); },
    listRules: () => [],
  } as any;
};
const watch = {
  id: "w_watchdog", title: "watchdog unit", ownerSessionId: "s_owner", state: "active", mode: "patrol",
  targets: [{ id: "s_target", kind: "session" }], attentions: [], createdAt: Date.now(), updatedAt: Date.now(), revision: 1,
  goal: "finish", instruction: "check", patrol: { enabled: true, intervalMs: 1000, idleBackoffMs: 2000, maxChecks: 0, noChangeAfterChecks: 0 },
  wakePolicy: { mode: "never", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 1, maxPerDay: 1 },
} as unknown as WatchView;
const keepAlive = setTimeout(() => {}, 5000);

// No short timeout (#1): a look that runs longer than the legacy per-look timeout, with real
// observable progress, completes instead of being killed.
{
  const store = makeStore();
  const eng = new ObserverEngine({
    store,
    budget: { timeoutMs: 80 },
    runner: async (_input, opts) => {
      opts.armStall?.();
      for (let i = 0; i < 8; i++) {
        await sleep(30);
        opts.reportProgress?.();
      }
      return { verdict: "quiet", summary: "slow tool ok", actions: [], steps: 2 };
    },
  });
  const r = await eng.patrol(watch, "e");
  check("no-short-timeout: patrol look longer than budget.timeoutMs succeeds with progress",
    r.error == null && r.decision === "quiet" && r.fallback === false && r.durationMs >= 220,
    JSON.stringify({ error: r.error, decision: r.decision, durationMs: r.durationMs }));
}

// No short timeout (#2): legacy cold-start knobs passed by old callers are ignored for patrol;
// cold/warm/fresh paths all run under the stall watchdog + wide hard cap only.
{
  const store = makeStore();
  const eng = new ObserverEngine({
    store,
    budget: { timeoutMs: 90 },
    coldStartTimeoutMs: 90,
    needsColdStart: () => true,
    runner: async (_input, opts) => {
      opts.armStall?.();
      for (let i = 0; i < 8; i++) {
        await sleep(30);
        opts.reportProgress?.();
      }
      return { verdict: "progress", summary: "cold/warm/fresh all ok", actions: [], steps: 1 };
    },
  } as any);
  const r = await eng.patrol(watch, "e");
  check("no-short-timeout: legacy cold allowance options do not kill a slow look",
    r.error == null && r.decision === "progress" && r.durationMs >= 220,
    JSON.stringify({ error: r.error, decision: r.decision, durationMs: r.durationMs }));
}

// Stall watchdog: busy look with no progress for stallMs is aborted, falls back quiet (never a
// false attention even when the deterministic sensor signal was attention), and aborts the signal.
{
  const store = makeStore();
  let aborted = false;
  const eng = new ObserverEngine({
    store, budget: { timeoutMs: 150 }, stallMs: 60, hardMs: 2000,
    runner: (_input, opts) => {
      opts.armStall?.();
      opts.signal.addEventListener("abort", () => { aborted = true; });
      return new Promise(() => { /* stuck observer: no messages, no tool calls */ });
    },
  });
  const r = await eng.patrol(watch, "e", { deterministicSignal: "attention" });
  check("watchdog: no progress for stallMs aborts look and falls back quiet",
    /observer_error: observer stalled: no progress for 60ms/.test(String(r.error))
      && r.decision === "fallback" && r.verdict === "quiet" && r.fallback === true && aborted
      && r.durationMs >= 40 && r.durationMs < 500,
    JSON.stringify({ error: r.error, verdict: r.verdict, decision: r.decision, aborted, durationMs: r.durationMs }));
}

// Progress resets the stall timer: periodic progress keeps a long look alive past stallMs.
{
  const store = makeStore();
  const eng = new ObserverEngine({
    store, budget: { timeoutMs: 100 }, stallMs: 80, hardMs: 4000,
    runner: async (_input, opts) => {
      opts.armStall?.();
      for (let i = 0; i < 9; i++) {
        await sleep(30);
        opts.reportProgress?.();
      }
      return { verdict: "quiet", summary: "kept alive by progress", actions: [], steps: 2 };
    },
  });
  const r = await eng.patrol(watch, "e");
  check("watchdog: progress resets the stall timer",
    r.error == null && r.decision === "quiet" && r.durationMs >= 240,
    JSON.stringify({ error: r.error, decision: r.decision, durationMs: r.durationMs }));
}

// Hard cap: continuous progress defeats the stall watchdog but never escapes the wide cap; the
// look falls back quiet (no false attention) and is bounded.
{
  const store = makeStore();
  const eng = new ObserverEngine({
    store, budget: { timeoutMs: 150 }, stallMs: 50, hardMs: 220,
    runner: (_input, opts) => {
      opts.armStall?.();
      const t = setInterval(() => opts.reportProgress?.(), 25);
      return new Promise(() => { /* never resolves; progress forever */ }).finally(() => clearInterval(t));
    },
  });
  const r = await eng.patrol(watch, "e", { deterministicSignal: "attention" });
  check("hard-cap: continuously progressing look is bounded and falls back quiet",
    /observer_error: observer hard limit exceeded \(220ms\)/.test(String(r.error))
      && r.decision === "fallback" && r.verdict === "quiet" && r.fallback === true
      && r.durationMs >= 180 && r.durationMs < 900,
    JSON.stringify({ error: r.error, verdict: r.verdict, durationMs: r.durationMs }));
}

// Hard cap: if a parseable JSON verdict was already emitted when the cap hits, the look uses it
// instead of falling back.
{
  const store = makeStore();
  const eng = new ObserverEngine({
    store, budget: { timeoutMs: 80 }, stallMs: 500, hardMs: 120,
    runner: (_input, opts) => {
      opts.armStall?.();
      const t = setInterval(() => opts.reportProgress?.(), 20);
      return new Promise((resolve) => {
        opts.signal.addEventListener("abort", () => {
          clearInterval(t);
          resolve({ verdict: "progress", summary: "emitted at cap", actions: [], steps: 1 });
        });
      });
    },
  });
  const r = await eng.patrol(watch, "e");
  check("hard-cap: parseable JSON emitted at the cap is used, not fallback",
    r.error == null && r.decision === "progress" && r.summary === "emitted at cap" && r.fallback === false
      && r.durationMs >= 90 && r.durationMs < 800,
    JSON.stringify({ error: r.error, decision: r.decision, summary: r.summary, durationMs: r.durationMs }));
}

// Single-flight: a second patrol for the same watch while the first is in flight is skipped
// (no second runner call, no stacked observer); after completion a new look runs normally.
{
  const store = makeStore();
  let calls = 0;
  const eng = new ObserverEngine({
    store, stallMs: 5000, hardMs: 20_000,
    runner: (_input, opts) => {
      calls += 1;
      opts.armStall?.();
      return new Promise((resolve) => {
        setTimeout(() => {
          opts.reportProgress?.();
          resolve({ verdict: "quiet", summary: "done", actions: [], steps: 1 });
        }, 180);
      });
    },
  });
  const p1 = eng.patrol(watch, "e1");
  await sleep(20);
  const p2 = await eng.patrol(watch, "e2");
  const duringLooks = store.looks.length;
  const r1 = await p1;
  const r3 = await eng.patrol(watch, "e3");
  check("single-flight: concurrent patrol for the same watch skips and runs one observer",
    p2.skipped === true && p2.decision === "in_flight" && p2.error == null && calls === 2
      && duringLooks === 0 && r1.error == null && r1.decision === "quiet"
      && store.looks.length === 2 && r3.error == null && r3.decision === "quiet",
    JSON.stringify({ p2: { decision: p2.decision, skipped: p2.skipped, error: p2.error }, duringLooks, calls, r1: r1.decision, looks: store.looks.length, r3: r3.decision }));
}

check("watchdog: defaults are stall 120s and hard 10m",
  (obs as any).OBSERVER_STALL_DEFAULT_MS === 120_000 && (obs as any).OBSERVER_HARD_DEFAULT_MS === 600_000,
  JSON.stringify({ stall: (obs as any).OBSERVER_STALL_DEFAULT_MS, hard: (obs as any).OBSERVER_HARD_DEFAULT_MS }));

clearTimeout(keepAlive);
console.log(`\nproactivity-cold-start: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

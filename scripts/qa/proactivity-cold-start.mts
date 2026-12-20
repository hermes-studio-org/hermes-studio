// v0.62.2 cold-start look allowance unit checks.
// A cold fork/resume of a real backend pays a process-spawn cost before the prompt runs, so the
// first look (or a restore after restart) gets a larger cold-start timeout, while live warm looks
// and reactive observers keep the normal per-look budget. Timeouts still fall back deterministically.
// Run: npx tsx scripts/qa/proactivity-cold-start.mts
import { ObserverEngine } from "../../packages/server/src/watch/observer.ts";
import { PatrolObserverSessions } from "../../packages/server/src/watch/patrol-observer.ts";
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
  id: "w_cold", title: "cold unit", ownerSessionId: "s_owner", state: "active", mode: "patrol",
  targets: [{ id: "s_target", kind: "session" }], attentions: [], createdAt: Date.now(), updatedAt: Date.now(), revision: 1,
  goal: "finish", instruction: "check", patrol: { enabled: true, intervalMs: 1000, idleBackoffMs: 2000, maxChecks: 0, noChangeAfterChecks: 0 },
  wakePolicy: { mode: "never", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 1, maxPerDay: 1 },
} as unknown as WatchView;
const keepAlive = setTimeout(() => {}, 2000);

// Cold look: a slow fork/resume longer than the warm look budget succeeds under the cold allowance.
{
  const store = makeStore();
  let seenTimeout = 0;
  const eng = new ObserverEngine({
    store,
    budget: { timeoutMs: 120 },
    coldStartTimeoutMs: 1200,
    needsColdStart: () => true,
    runner: async (_input, opts) => {
      seenTimeout = opts.timeoutMs;
      await sleep(350);
      return { verdict: "quiet", summary: "cold ok", actions: [], steps: 1 };
    },
  });
  const r = await eng.patrol(watch, "e");
  check("cold-start: cold fork look gets the cold-start allowance and succeeds",
    r.error == null && r.decision === "quiet" && r.fallback === false && seenTimeout === 1200 && r.durationMs >= 300,
    JSON.stringify({ error: r.error, decision: r.decision, seenTimeout, durationMs: r.durationMs }));
}

// Warm look: the same slow runner exceeds the normal budget and falls back deterministically.
{
  const store = makeStore();
  let seenTimeout = 0;
  const eng = new ObserverEngine({
    store,
    budget: { timeoutMs: 120 },
    coldStartTimeoutMs: 1200,
    needsColdStart: () => false,
    runner: async (_input, opts) => {
      seenTimeout = opts.timeoutMs;
      await sleep(400);
      return { verdict: "quiet", summary: "late", actions: [], steps: 1 };
    },
  });
  const r = await eng.patrol(watch, "e", { deterministicSignal: "attention" });
  check("cold-start: warm look keeps the normal timeout and falls back on timeout",
    /observer_error: observer timeout/.test(String(r.error)) && r.decision === "fallback" && r.fallback === true
      && r.verdict === "attention" && seenTimeout === 120 && r.durationMs >= 100 && r.durationMs < 360,
    JSON.stringify({ error: r.error, decision: r.decision, verdict: r.verdict, seenTimeout, durationMs: r.durationMs }));
}

// Cold allowance is still bounded: a hung cold look times out and falls back.
{
  const store = makeStore();
  let seenTimeout = 0;
  const eng = new ObserverEngine({
    store,
    budget: { timeoutMs: 100 },
    coldStartTimeoutMs: 260,
    needsColdStart: () => true,
    runner: async (_input, opts) => {
      seenTimeout = opts.timeoutMs;
      return await new Promise(() => { /* never resolves */ });
    },
  });
  const r = await eng.patrol(watch, "e");
  check("cold-start: hung cold look is still bounded with observer_error timeout fallback",
    /observer_error: observer timeout/.test(String(r.error)) && r.decision === "fallback" && r.fallback === true
      && seenTimeout === 260 && r.durationMs >= 220 && r.durationMs < 700,
    JSON.stringify({ error: r.error, decision: r.decision, seenTimeout, durationMs: r.durationMs }));
}

// A budget larger than the cold allowance is never lowered.
{
  const store = makeStore();
  let seenTimeout = 0;
  const eng = new ObserverEngine({
    store,
    budget: { timeoutMs: 2000 },
    coldStartTimeoutMs: 500,
    needsColdStart: () => true,
    runner: async (_input, opts) => {
      seenTimeout = opts.timeoutMs;
      return { verdict: "quiet", summary: "fast", actions: [], steps: 1 };
    },
  });
  const r = await eng.patrol(watch, "e");
  check("cold-start: allowance is max(normal budget, cold-start)",
    r.error == null && seenTimeout === 2000,
    JSON.stringify({ seenTimeout }));
}

// Omitting coldStartTimeoutMs uses the 45s default.
{
  const store = makeStore();
  let seenTimeout = 0;
  const eng = new ObserverEngine({
    store,
    budget: { timeoutMs: 120 },
    needsColdStart: () => true,
    runner: async (_input, opts) => {
      seenTimeout = opts.timeoutMs;
      return { verdict: "quiet", summary: "default", actions: [], steps: 1 };
    },
  });
  const r = await eng.patrol(watch, "e");
  check("cold-start: default cold allowance is 45s",
    r.error == null && seenTimeout === 45_000,
    JSON.stringify({ seenTimeout }));
}

// No needsColdStart callback (reactive observer) keeps the original timeout.
{
  const store = makeStore();
  let seenTimeout = 0;
  const eng = new ObserverEngine({
    store,
    budget: { timeoutMs: 180 },
    coldStartTimeoutMs: 1200,
    runner: async (_input, opts) => {
      seenTimeout = opts.timeoutMs;
      return { verdict: "quiet", summary: "reactive", actions: [], steps: 1 };
    },
  });
  const r = await eng.patrol(watch, "e");
  check("cold-start: look without cold predicate keeps the base budget",
    r.error == null && seenTimeout === 180,
    JSON.stringify({ seenTimeout }));
}

// A patrol watch without a session target runs #freshLook on every look (a brand new observer
// session each time) — that spawn must get the cold-start allowance too, not the warm timeout.
{
  const pool = new PatrolObserverSessions({
    store: { getWatchObserver: () => null, getSession: () => null } as any,
    sessions: { hasSession: () => false } as any,
    observerBackend: () => "mock" as any,
    scratchRoot: () => "/tmp",
    readApiHint: () => "",
  });
  const noTargetInput = {
    watchId: "w_no_target", mode: "patrol", title: "no target", goal: null, instruction: null,
    brief: { targets: [] }, evidence: {},
  } as any;
  const noTargetCold = pool.needsColdStart(noTargetInput);
  const reactiveCold = pool.needsColdStart({ ...noTargetInput, mode: "external" });
  check("cold-start: patrol without target (fresh observer path) counts as cold",
    noTargetCold === true && reactiveCold === false,
    JSON.stringify({ noTargetCold, reactiveCold }));
}

clearTimeout(keepAlive);
console.log(`\nproactivity-cold-start: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

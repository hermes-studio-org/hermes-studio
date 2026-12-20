// v0.61.0 proactivity v2 units: persisted schedule helpers + Patrol observer budget/timeout guards.
// Run: npx tsx scripts/qa/proactivity-v2-units.mts
import { validateSchedule, nextRunAtForSchedule, nextCronAfter } from "../../packages/server/src/watch/schedule.ts";
import { ObserverEngine } from "../../packages/server/src/watch/observer.ts";
import type { WatchView } from "../../packages/shared/src/index.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const throwsField = (fn: () => unknown): boolean => {
  try { fn(); return false; } catch (e) { return (e as { field?: string })?.field === "schedule"; }
};

// ---- schedule validation / next-run ----
const now = Date.UTC(2026, 2, 1, 15, 59, 0); // 2026-03-01T15:59Z = 23:59 Asia/Shanghai
check("schedule: interval < 60s rejected", throwsField(() => validateSchedule({ intervalMs: 1000 }, now)));
check("schedule: interval >= 60s accepted", validateSchedule({ intervalMs: 60_000 }, now)?.intervalMs === 60_000);
check("schedule: invalid cron rejected", throwsField(() => validateSchedule({ cron: "61 * * * *" }, now)));
check("schedule: bad timezone rejected", throwsField(() => validateSchedule({ cron: "0 0 * * *", timezone: "Mars/Olympus" }, now)));
check("schedule: invalid onceAt rejected", throwsField(() => validateSchedule({ onceAt: "not-a-date" }, now)));
const iso = validateSchedule({ onceAt: "2026-03-01T16:02:00Z" }, now);
check("schedule: ISO onceAt parsed to epoch ms", iso?.onceAt === Date.UTC(2026, 2, 1, 16, 2, 0));
check("schedule: missedPolicy defaults run_once", iso?.missedPolicy === "run_once");
const sched = validateSchedule({ cron: "0 0 * * *", timezone: "Asia/Shanghai" }, now)!;
const next = nextRunAtForSchedule(sched, now)!;
check("schedule: cron timezone crosses UTC day boundary (midnight CST = 16:00Z)",
  next === Date.UTC(2026, 2, 1, 16, 0, 0), new Date(next).toISOString());
const localNext = nextRunAtForSchedule(validateSchedule({ cron: "0 0 * * *", timezone: "UTC" }, now)!, now)!;
check("schedule: same cron in UTC needs a full day", localNext === Date.UTC(2026, 2, 2, 0, 0, 0), new Date(localNext).toISOString());
check("schedule: interval next = from + interval", nextRunAtForSchedule({ intervalMs: 120_000, missedPolicy: "run_once" }, now) === now + 120_000);
check("schedule: nextCronAfter dom+dow OR semantics", nextCronAfter("0 0 1 * 1", Date.UTC(2026, 2, 2, 0, 0, 0), "UTC") === Date.UTC(2026, 2, 9, 0, 0, 0));

// ---- ObserverEngine.patrol budget / timeout / malformed / forbidden / steps / paused ----
const makeStore = (over: Record<string, unknown> = {}) => {
  const looks: any[] = [];
  const state = { paused: false, raisedWithoutInteraction: 0, budget: {}, ...over } as any;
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
  id: "w_unit", title: "unit", ownerSessionId: "s_owner", state: "active", mode: "patrol",
  targets: [], attentions: [], createdAt: now, updatedAt: now, revision: 1,
  goal: "finish", instruction: "check", patrol: { enabled: true, intervalMs: 1000, idleBackoffMs: 2000, maxChecks: 0, noChangeAfterChecks: 0 },
  wakePolicy: { mode: "never", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 1, maxPerDay: 1 },
} as unknown as WatchView;

// hourly budget: second call must NOT invoke runner
{
  const store = makeStore();
  let calls = 0;
  const eng = new ObserverEngine({
    store, budget: { perHour: 1, perDay: 10, timeoutMs: 500, maxStepsPerLook: 6 },
    runner: async () => { calls++; return { verdict: "quiet", summary: "ok", actions: [], steps: 1 }; },
  });
  const a = await eng.patrol(watch, "evidence-1");
  const b = await eng.patrol(watch, "evidence-2");
  check("patrol budget: first call invokes runner", calls === 1 && a.verdict === "quiet" && !a.error, JSON.stringify(a));
  check("patrol budget: exhausted budget skips runner + observer_error", calls === 1 && b.decision === "budget_exhausted" && /hourly budget reached/.test(String(b.error)) && b.fallback === true, JSON.stringify(b));
  check("patrol budget: exhaustion recorded as a look for audit", store.looks.some((l: any) => /hourly budget reached/.test(String(l.error))));
}
// paused observer never invokes runner
{
  const store = makeStore({ paused: true, pausedReason: "3 raised" });
  let calls = 0;
  const eng = new ObserverEngine({ store, runner: async () => { calls++; return { verdict: "quiet", summary: "", actions: [], steps: 1 }; } });
  const r = await eng.patrol(watch, "e");
  check("patrol paused: runner skipped and error names paused", calls === 0 && r.decision === "observer_paused" && /observer paused/.test(String(r.error)), JSON.stringify(r));
}
// stall watchdog falls back deterministically (no false attention)
{
  const store = makeStore();
  const eng = new ObserverEngine({
    store, budget: { timeoutMs: 120 }, stallMs: 40, hardMs: 2000,
    runner: (_input, opts) => { opts.armStall?.(); return new Promise(() => { /* never resolves, no progress */ }); },
  });
  const keep = setTimeout(() => {}, 300); // the engine's watchdog timers are unref'ed; keep the event loop alive
  const r = await eng.patrol(watch, "e", { deterministicSignal: "attention" });
  clearTimeout(keep);
  check("patrol watchdog: no progress for stallMs → fallback quiet observer_error",
    /observer_error: observer stalled: no progress for 40ms/.test(String(r.error)) && r.verdict === "quiet" && r.fallback === true,
    JSON.stringify(r));
}
// malformed JSON
{
  const store = makeStore();
  const eng = new ObserverEngine({ store, runner: async () => "not json at all" });
  const r = await eng.patrol(watch, "e");
  check("patrol invalid JSON: observer_error invalid output + quiet fallback", /observer_error/.test(String(r.error)) && r.verdict === "quiet" && r.fallback === true, JSON.stringify(r));
}
// forbidden action (write/send) rejected with no side effect
{
  const store = makeStore();
  const eng = new ObserverEngine({ store, runner: async () => ({ verdict: "attention", summary: "x", actions: ["send_message:owner"], steps: 1 }) });
  const r = await eng.patrol(watch, "e");
  check("patrol forbidden action: blocked + recorded + does not raise attention", /disallowed action blocked: send_message:owner/.test(String(r.error)) && r.verdict === "quiet" && store.looks.length === 1 && store.looks[0].verdict === "fallback", JSON.stringify(r));
}
// step budget
{
  const store = makeStore();
  const eng = new ObserverEngine({ store, runner: async () => ({ verdict: "progress", summary: "x", actions: [], steps: 99 }) });
  const r = await eng.patrol(watch, "e");
  check("patrol step budget: over maxStepsPerLook rejected + fallback", /step budget exceeded/.test(String(r.error)) && r.fallback === true, JSON.stringify(r));
}
// normal terminal verdict returned to caller (single voice; engine does not wake)
{
  const store = makeStore();
  const eng = new ObserverEngine({ store, runner: async () => ({ verdict: "terminal", summary: "done", actions: [], steps: 2 }) });
  const r = await eng.patrol(watch, "e");
  check("patrol verdict returned to WatchService, engine has no wake channel", r.verdict === "terminal" && r.summary === "done" && !r.error && r.budgetUsed === 2);
  check("patrol verdict: engine only records a look (no notify/wake fields)", store.looks.length === 1 && store.looks[0].watchId === "w_unit");
}

console.log(`\nproactivity-v2-units: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

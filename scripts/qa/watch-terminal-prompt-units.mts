// QA #167: a watch that already reached a terminal state must not be told to run finish again.
//
// Unit-level over the real WatchService + WatchRuntime + Store (temp db, no server):
//   A. terminal watch (done) → terminal wake prompt says the project is closed and contains NO
//      `watch finish` instruction;
//   B. mixed batch (done watch + active attention watch) → per-item status, finish instruction
//      targets only the still-open watch, and says the closed one must not be finished again;
//   C. still-active watch → prompt still carries the watch finish instruction.
// Also re-renders a merged batch after a watch moves to closed_no_change / failed to prove every
// terminal state is treated as closed, not only `done`.
// Run: npx tsx scripts/qa/watch-terminal-prompt-units.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store, type SessionRow } from "../../packages/server/src/store/store.ts";
import { WatchService } from "../../packages/server/src/watch/service.ts";
import { WatchRuntime } from "../../packages/server/src/watch/runtime.ts";
import type { ProactivitySettings, ServerEvent, WatchView } from "../../packages/shared/src/index.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "watch-terminal-prompt-"));
const store = new Store(path.join(tmp, "test.sqlite"));
for (const id of ["owner-1"]) {
  store.upsertSession({
    id, backend: "mock" as SessionRow["backend"], acpSessionId: null, cwd: tmp,
    title: id, status: "ready" as SessionRow["status"], pid: null,
    createdAt: 1, closedAt: null, archivedAt: null,
  } as SessionRow);
}
let now = Date.now();
const proactivity: ProactivitySettings = { enabled: true, level: "default", quietHours: { enabled: false, start: "22:00", end: "08:00" } };
let runtime: WatchRuntime;
const svc = new WatchService({
  store,
  emit: (_e: ServerEvent) => {},
  getProactivity: () => proactivity,
  publishNotice: () => {},
  dismissNotice: () => {},
  now: () => now,
  digestMs: 60_000,
  runtimeAvailable: () => true,
  observerAvailable: () => false,
  onAttention: (watch, attention) => runtime.onAttention(watch, attention),
  onTerminal: (watch) => runtime.onTerminal(watch),
});
runtime = new WatchRuntime({
  store,
  service: svc,
  observer: {} as never,
  sessions: {
    list: () => [],
    isBusy: () => false,
    resume: async () => ({}),
    awaitReady: async () => ({}),
    prompt: async () => ({}),
    pendingPermissions: () => [],
    backgroundSnapshots: () => [],
  },
  now: () => now,
  runtimeEnabled: () => true,
  observerAvailable: () => false,
  pollCron: () => null,
});

const mkWatch = (title: string, mergeWindowMs: number): WatchView =>
  svc.create({
    title, mode: "patrol", ownerSessionId: "owner-1", patrol: { enabled: false }, chatDigest: false,
    wakePolicy: { mode: "both", cooldownMs: 0, mergeWindowMs, maxPerHour: 50, maxPerDay: 100 },
  }).watch;
const jobFor = (title: string) => {
  const w = store.listWatches().find((x) => x.title === title);
  if (!w) throw new Error(`no watch ${title}`);
  const jobs = store.listWakeJobs({ status: "pending", limit: 50 });
  const items = jobs.flatMap((j) => store.listWakeItems(j.id).map((it) => ({ job: j, item: it })))
    .filter((x) => x.item.watchId === w.id);
  return items.at(-1)?.job ?? null;
};

// ---- A. pure terminal (done) wake: closed, no finish instruction ----------------------------
const wDone = mkWatch("已完成项目", 60_000);
svc.emitEvent(wDone.id, { kind: "terminal", summary: "全部步骤完成" });
const doneJob = jobFor("已完成项目");
const donePrompt = doneJob?.prompt ?? "";
check("terminal watch wake job exists and carries the summary",
  Boolean(doneJob) && /全部步骤完成/.test(donePrompt), donePrompt.slice(0, 260));
check("terminal (done) wake says the project is closed",
  /已收口（done）/.test(donePrompt) && /无需再次收口/.test(donePrompt), donePrompt);
check("terminal (done) wake does NOT contain a watch finish command",
  !/hermes-studio watch finish/.test(donePrompt) && !/仍需处理的项目/.test(donePrompt), donePrompt);

// ---- B. mixed batch: done project + active attention project --------------------------------
const wOpen = mkWatch("仍需处理项目", 60_000);
now += 10;
svc.emitEvent(wOpen.id, { kind: "attention", fingerprint: "open-1", summary: "需要操作者处理", urgency: "now" });
const mixedJob = jobFor("仍需处理项目");
// The attention merged into the existing pending job (same owner/window) or formed a new one; in
// either case the prompt must classify both projects correctly when they share a job.
const mergedPrompt = mixedJob?.prompt ?? "";
const hasBoth = mergedPrompt.includes(wDone.id) && mergedPrompt.includes(wOpen.id);
check("mixed: the pending job batches both projects", hasBoth, JSON.stringify({ doneJob: doneJob?.id, mixedJob: mixedJob?.id, prompt: mergedPrompt.slice(0, 420) }));
check("mixed: done project line is marked closed, active project line is marked pending",
  new RegExp(`${wDone.id}[^\\n]*已收口（done）`).test(mergedPrompt)
    && new RegExp(`${wOpen.id}[^\\n]*待处理`).test(mergedPrompt), mergedPrompt.slice(0, 420));
check("mixed: finish instruction lists ONLY the active project",
  new RegExp(`仍需处理的项目（${wOpen.id}）`).test(mergedPrompt)
    && !new RegExp(`仍需处理的项目（[^）]*${wDone.id}`).test(mergedPrompt)
    && /hermes-studio watch finish/.test(mergedPrompt), mergedPrompt);
check("mixed: warns not to finish the already-closed project again",
  /只需处理列出的待处理项目，不要对已收口项目重复 finish/.test(mergedPrompt), mergedPrompt.slice(-300));

// ---- C. pure active wake from a non-merged policy still asks for finish ---------------------
const wActive = mkWatch("纯待处理项目", 0);
now += 10;
svc.emitEvent(wActive.id, { kind: "attention", fingerprint: "active-only", summary: "独立告警", urgency: "now" });
const activeJob = jobFor("纯待处理项目");
const activePrompt = activeJob?.prompt ?? "";
check("non-terminal wake still carries the finish instruction",
  new RegExp(`仍需处理的项目（${wActive.id}）`).test(activePrompt)
    && /hermes-studio watch finish/.test(activePrompt), activePrompt);

// ---- D. other terminal states (closed_no_change / failed) also read as closed -----------------
const wState = mkWatch("状态变体项目", 60_000);
svc.emitEvent(wState.id, { kind: "terminal", summary: "状态变体完成" });
const wOther = mkWatch("混入项目", 60_000);
for (const state of ["closed_no_change", "failed"] as const) {
  store.updateWatch(wState.id, { state, updatedAt: now });
  now += 10;
  svc.emitEvent(wOther.id, { kind: "attention", fingerprint: `mix-${state}`, summary: `混入 ${state}`, urgency: "now" });
  const job = jobFor("混入项目") ?? jobFor("状态变体项目");
  const prompt = job?.prompt ?? "";
  check(`terminal state ${state} is rendered as closed (not asked to finish again)`,
    new RegExp(`${wState.id}[^\\n]*已收口（${state}）`).test(prompt)
      && !new RegExp(`仍需处理的项目（[^）]*${wState.id}`).test(prompt), prompt.slice(0, 420));
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} ok, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

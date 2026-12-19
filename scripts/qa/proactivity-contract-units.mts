// Contract units for the reliability / ledger / observer layers (issue #157 §7.5 #12-#16).
// No server: a temporary Store + fake clock + injected busy/watching hooks exercise the exact
// guarantees that are hard to make deterministic over HTTP (crash recovery, concurrency, budgets).
// Run: npx tsx scripts/qa/proactivity-contract-units.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store, type SessionRow } from "../../packages/server/src/store/store.ts";
import { WatchService, type WatchNotice } from "../../packages/server/src/watch/service.ts";
import { GoalLedger } from "../../packages/server/src/watch/ledger.ts";
import { ObserverEngine } from "../../packages/server/src/watch/observer.ts";
import type { ProactivitySettings } from "../../packages/shared/src/index.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "proactivity-contract-"));
const store = new Store(path.join(tmp, "test.sqlite"));
store.upsertSession({
  id: "s1", backend: "hermes" as SessionRow["backend"], acpSessionId: null, cwd: tmp,
  title: "owner", status: "ready" as SessionRow["status"], pid: null,
  createdAt: 1, closedAt: null, archivedAt: null,
} as SessionRow);

let now = new Date(2026, 11, 19, 10, 0, 0, 0).getTime();
let proactivity: ProactivitySettings = { enabled: true, level: "default", quietHours: { enabled: false, start: "22:00", end: "08:00" } };
const notices: WatchNotice[] = [];
let busy = false, watching = false, inCall = false;
const svc = new WatchService({
  store,
  emit: () => undefined,
  getProactivity: () => proactivity,
  publishNotice: (n) => notices.push(n),
  dismissNotice: () => undefined,
  isSessionBusy: () => busy,
  isWatching: () => watching,
  inCall: () => inCall,
  now: () => now,
  digestMs: 60_000,
});
const notes = (category?: string) => store.messagesAfter("s1", 0, 500)
  .filter((m) => m.kind === "note")
  .filter((m) => !category || (m.payload as Record<string, unknown>).category === category);
const huge = { staleAfterMs: 1e12, escalateAfterMs: 1e12 };

// ---- A. outbox concurrency + crash recovery -----------------------------------------------
store.enqueueOutbox({ sourceKey: "race", sessionId: "s1", watchId: null, kind: "digest", payload: { text: "race" }, deliverAt: now, createdAt: now });
const claimA = store.claimOutbox(now, 10);
const claimB = store.claimOutbox(now, 10);
check("A concurrent claim: same source row claimed only once", claimA.length === 1 && claimB.length === 0 && claimA[0].sourceKey === "race");
store.markOutboxDelivered(claimA[0].id, now);
const rec1 = store.recoverOutbox(now);
check("A recovery: delivered-not-finalized row is finalized, not re-delivered",
  rec1.finalized >= 1 && store.getOutboxBySource("race")?.status === "finalized" && rec1.requeued === 0);

// claimed-but-not-delivered row is requeued and delivered exactly once
const wCrash = svc.create({ title: "crash", ownerSessionId: "s1", chatDigest: false, ...huge }).watch;
store.enqueueOutbox({ sourceKey: "crash-note", sessionId: "s1", watchId: wCrash.id, kind: "terminal", payload: { text: "恢复投递", body: "恢复投递" }, deliverAt: now, createdAt: now });
const claimedCrash = store.claimOutbox(now, 10).find((r) => r.sourceKey === "crash-note");
check("A crash setup: row claimed mid-flight", Boolean(claimedCrash));
const rec2 = store.recoverOutbox(now);
check("A recovery: claimed row requeued", rec2.requeued >= 1 && store.getOutboxBySource("crash-note")?.status === "pending");
// tick before service recovery is one-shot; use a fresh service whose start() runs recovery, or call recovery directly via new store?
const beforeCrashNotes = notes("watch-terminal").length;
svc.tick(now);
svc.tick(now + 1000);
check("A recovery: requeued delivery lands exactly once", notes("watch-terminal").length === beforeCrashNotes + 1);

// note idempotency when crash happened after note write but before finalize
store.enqueueOutbox({ sourceKey: "note-once", sessionId: "s1", watchId: wCrash.id, kind: "digest", payload: { text: "只写一次", body: "只写一次" }, deliverAt: now, createdAt: now });
const r = store.claimOutbox(now, 10).find((x) => x.sourceKey === "note-once")!;
store.appendNoteOnce("s1", { category: "watch-digest", text: "只写一次", createdAt: now, fold: false }, "note-once");
store.markOutboxDelivered(r.id, now);
store.recoverOutbox(now); // finalizes delivered
const dBefore = notes("watch-digest").length;
store.claimOutbox(now, 10);
// simulate requeue and redelivery path for same source
store.requeueOutbox(r.id, now);
svc.tick(now + 100);
check("A recovery: note_keys makes redelivery a no-op (no duplicate note)", notes("watch-digest").length === dBefore);

// overdue reminder across many periods delivers once
const overdue = svc.createReminder({ text: "逾期提醒", ownerSessionId: "s1", deliverAt: now - 5 * 60_000 });
notices.length = 0;
svc.tick(now);
svc.tick(now + 60_000);
svc.tick(now + 120_000);
const remNotices = notices.filter((n) => n.kind === "watch_reminder");
check("A overdue reminder: multi-period overdue is delivered exactly once", remNotices.length === 1
  && remNotices[0].activityId === `reminder:${overdue.id}`);

// ---- C. busy check / inbox queue -----------------------------------------------------------
const wBusy = svc.create({ title: "busy", ownerSessionId: "s1", chatDigest: false, ...huge }).watch;
notices.length = 0;
busy = true;
svc.emitEvent(wBusy.id, { kind: "attention", fingerprint: "b1", summary: "busy attention" });
svc.tick(now);
svc.tick(now + 2000);
check("C busy: attention held in inbox queue (0 push) while owner session is busy", notices.length === 0
  && store.getWatch(wBusy.id)!.attentions.some((a) => a.fingerprint === "b1" && a.notifiedAt == null)
  && store.listOutbox().some((o) => o.sourceKey === `attn:${wBusy.id}:b1` && o.status === "pending"));
busy = false;
svc.tick(now + 3000);
svc.tick(now + 4000);
check("C busy ends: queued attention delivered once", notices.filter((n) => n.activityId === `watch:${wBusy.id}:b1`).length === 1);
// busy also queues notes (inbox queue)
const wBusyNote = svc.create({ title: "busy-note", ownerSessionId: "s1", ...huge }).watch;
const bn0 = notes("watch-terminal").length;
busy = true;
svc.emitEvent(wBusyNote.id, { kind: "terminal", summary: "busy terminal" });
svc.tick(now + 5000);
check("C busy: note delivery queued not lost", notes("watch-terminal").length === bn0);
busy = false;
svc.tick(now + 6000);
svc.tick(now + 7000);
check("C busy ends: queued note delivered once", notes("watch-terminal").length === bn0 + 1);

// ---- D. one target per tick -----------------------------------------------------------------
now += 10_000;
const wA = svc.create({ title: "one-a", ownerSessionId: "s1", chatDigest: true, ...huge }).watch;
const wB = svc.create({ title: "one-b", ownerSessionId: "s1", chatDigest: true, ...huge }).watch;
const d0 = notes("watch-digest").length;
svc.emitEvent(wA.id, { kind: "progress", progress: "A" });
svc.emitEvent(wB.id, { kind: "progress", progress: "B" });
now += 61_000;
svc.tick(now);
const d1 = notes("watch-digest").length;
svc.tick(now + 100);
const d2 = notes("watch-digest").length;
check("D politeness: at most one target advanced per tick", d1 === d0 + 1 && d2 === d0 + 2, `${d0}->${d1}->${d2}`);

// ---- E. per-track level override + [SILENT]/[quiet] + quiet hours queue ---------------------
const wOff = svc.create({ title: "track-off", ownerSessionId: "s1", chatDigest: true, level: "off", ...huge }).watch;
notices.length = 0;
const dOff = notes("watch-digest").length;
svc.emitEvent(wOff.id, { kind: "progress", progress: "off-progress" });
svc.emitEvent(wOff.id, { kind: "attention", fingerprint: "o1", summary: "off-attn" });
now += 61_000;
svc.tick(now);
check("E per-track off: no push/note, state still recorded", notices.length === 0
  && notes("watch-digest").length === dOff && store.getWatch(wOff.id)!.progress === "off-progress"
  && store.getWatch(wOff.id)!.attentions.length === 1);
proactivity = { ...proactivity, level: "low" };
const wHigh = svc.create({ title: "track-high", ownerSessionId: "s1", chatDigest: true, level: "high", ...huge }).watch;
const dHigh = notes("watch-digest").length;
svc.emitEvent(wHigh.id, { kind: "liveness", summary: "high heartbeat" });
now += 61_000;
svc.tick(now);
check("E per-track high overrides global low (liveness reports)", notes("watch-digest").length === dHigh + 1
  && String((notes("watch-digest").at(-1)!.payload as Record<string, unknown>).text).includes("high heartbeat"));
proactivity = { ...proactivity, level: "default" };
const wSilent = svc.create({ title: "silent", ownerSessionId: "s1", chatDigest: true, ...huge }).watch;
notices.length = 0;
const dSilent = notes("watch-digest").length;
svc.emitEvent(wSilent.id, { kind: "progress", summary: "[SILENT]" });
svc.emitEvent(wSilent.id, { kind: "attention", summary: "[quiet]", fingerprint: "qq" });
now = new Date(2026, 11, 19, 23, 30, 0, 0).getTime();
svc.tick(now);
check("E [SILENT]/[quiet]: 0 notes, 0 pushes", notes("watch-digest").length === dSilent
  && !notices.some((n) => n.activityId?.includes(wSilent.id)));
const wQh = svc.create({ title: "qh", ownerSessionId: "s1", chatDigest: false, ...huge }).watch;
proactivity = { ...proactivity, quietHours: { enabled: true, start: "22:00", end: "08:00" } };
notices.length = 0;
svc.emitEvent(wQh.id, { kind: "attention", fingerprint: "q1", summary: "quiet hours item" });
svc.tick(now);
check("E quiet hours: queued, not pushed", notices.filter((n) => n.activityId === `watch:${wQh.id}:q1`).length === 0);
now = new Date(2026, 11, 20, 8, 0, 5, 0).getTime();
proactivity = { ...proactivity, quietHours: { enabled: false, start: "22:00", end: "08:00" } };
svc.tick(now);
svc.tick(now + 5000);
check("E quiet hours ends: queued attention delivered exactly once", notices.filter((n) => n.activityId === `watch:${wQh.id}:q1`).length === 1);

// ---- F. observer isolation / fallback / budgets / auto-pause --------------------------------
const seen: Array<{ keys: string[]; input: Record<string, unknown> }> = [];
let runnerImpl: (input: Record<string, unknown>) => Promise<unknown> = async () => ({ verdict: "quiet", summary: "nothing" });
const verdicts: Array<{ watchId: string; verdict: string }> = [];
const obs = new ObserverEngine({
  store,
  runner: async (input, _opts) => { seen.push({ keys: Object.keys(input).sort(), input: input as unknown as Record<string, unknown> }); return runnerImpl(input as unknown as Record<string, unknown>); },
  onVerdict: (watchId, v) => verdicts.push({ watchId, verdict: v.verdict }),
  enabled: () => true,
  now: () => now,
  budget: { maxStepsPerLook: 3, timeoutMs: 40, perHour: 30, perDay: 720 },
  mergeMs: 50,
  log: () => undefined,
});
const wObs = svc.create({ title: "observed", ownerSessionId: "s1", chatDigest: false, ...huge }).watch;
obs.notify(wObs.id, "progress", "s1");
for (let i = 2; i <= 100; i++) obs.notify(wObs.id, "progress", `s${i}`);
await obs.flush(wObs.id);
const firstInput = seen[0]?.input as { delta?: { count?: number }; brief?: Record<string, unknown>; rules?: unknown };
check("F burst: 100 events inside merge window → 1 evaluation with count=100", seen.length === 1 && firstInput?.delta?.count === 100);
check("F isolation: observer input carries only brief/delta/rules (no transcript/session messages)",
  JSON.stringify(seen[0]?.keys) === JSON.stringify(["brief", "delta", "rules", "watchId"])
  && !Object.keys((firstInput?.brief ?? {}) as object).includes("messages")
  && !JSON.stringify(firstInput).includes("transcript"));
const look0 = obs.stateView().looks[0];
check("F valid quiet: recorded look, no push/wake", look0?.verdict === "quiet" && look0.error == null
  && obs.stateView().raisedWithoutInteraction === 0 && verdicts.length === 1 && verdicts[0].verdict === "quiet");

// invalid JSON → deterministic fallback + observer_error
runnerImpl = async () => "not json at all";
await obs.flush((obs.notify(wObs.id, "attention", "broken output"), wObs.id));
let lastLook = obs.stateView().looks[0];
check("F invalid output: fallback recorded with observer_error, no verdict applied", lastLook.verdict === "fallback"
  && String(lastLook.error).includes("invalid output") && verdicts.length === 1);

// forbidden action → rejected + audited
runnerImpl = async () => ({ verdict: "attention", summary: "do it", actions: ["send_message: hi"] });
obs.notify(wObs.id, "attention", "forbidden");
await obs.flush(wObs.id);
lastLook = obs.stateView().looks[0];
check("F read-only observer: send/write/exec action rejected + audited", String(lastLook.error).includes("disallowed action blocked")
  && verdicts.length === 1);

// timeout → fallback with observer_error
runnerImpl = async () => new Promise(() => undefined);
const tStart = Date.now();
obs.notify(wObs.id, "progress", "hang");
await obs.flush(wObs.id);
lastLook = obs.stateView().looks[0];
check("F timeout: bounded timeout → fallback observer_error", String(lastLook.error).includes("timeout") && Date.now() - tStart < 2000);

// step budget exceeded → fallback + observer_error
runnerImpl = async () => ({ verdict: "progress", summary: "too many steps", steps: 99 });
obs.notify(wObs.id, "progress", "steps");
await obs.flush(wObs.id);
lastLook = obs.stateView().looks[0];
check("F step budget: steps above maxStepsPerLook rejected + audited", String(lastLook.error).includes("step budget exceeded"));

// heldBack visible in Recent looks
runnerImpl = async () => ({ verdict: "quiet", summary: "held", heldBack: "deferred noise" });
obs.notify(wObs.id, "progress", "held");
await obs.flush(wObs.id);
check("F held back: recorded in look and stateView.heldBack", obs.stateView().heldBack.includes("deferred noise"));

// 3 raised without feedback → auto-pause; history/rules survive resume
runnerImpl = async () => ({ verdict: "attention", summary: "raise me" });
const raisedBefore = verdicts.length;
for (let i = 0; i < 3; i++) { obs.notify(wObs.id, "attention", `raise ${i}`); await obs.flush(wObs.id); }
const stPaused = obs.stateView();
check("F auto-pause: 3 raised without feedback → paused, raised counter=3", stPaused.paused === true
  && stPaused.raisedWithoutInteraction >= 3 && String(stPaused.pausedReason).includes("自动暂停") && verdicts.length === raisedBefore + 3);
obs.notify(wObs.id, "attention", "while paused");
await obs.flush(wObs.id);
check("F paused: no further evaluations", verdicts.length === raisedBefore + 3);
const looksBeforeResume = stPaused.looks.length;
obs.feedback({ watchId: wObs.id, value: "useful", text: "这个提醒有用" });
obs.resume();
const stResumed = obs.stateView();
const learnedRule = stResumed.learned.find((r) => r.text.includes("这个提醒有用"));
check("F feedback + resume: rule saved, paused cleared, history/rule retained", Boolean(learnedRule) && learnedRule!.enabled === true
  && stResumed.paused === false && stResumed.looks.length >= looksBeforeResume && stResumed.learned.some((r) => r.text.includes("这个提醒有用")));
const rulePatched = store.updateRule(learnedRule!.id, { text: "用户认可：构建失败" , enabled: false, updatedAt: now });
check("F learned rule is editable (text/enabled)", rulePatched?.text === "用户认可：构建失败" && rulePatched.enabled === false);
const fb2 = obs.feedback({ watchId: wObs.id, value: "not_useful", text: "太吵" });
check("F not_useful feedback creates disabled rule", fb2.rule?.enabled === false && String(fb2.rule?.source).includes("not_useful"));

// hourly budget: a fresh engine with perHour=2 blocks the 3rd look and audits it
const obsBudget = new ObserverEngine({
  store,
  runner: async () => ({ verdict: "quiet", summary: "budget ok" }),
  enabled: () => true, now: () => now, budget: { perHour: 2, perDay: 10, timeoutMs: 50, maxStepsPerLook: 2 }, mergeMs: 5,
});
const wBud = svc.create({ title: "budget", ownerSessionId: "s1", ...huge }).watch;
// existing looks from prior observer count toward the hour; use a fresh store for an isolated bucket
const store2 = new Store(path.join(tmp, "budget.sqlite"));
store2.upsertSession({ id: "s1", backend: "hermes" as SessionRow["backend"], acpSessionId: null, cwd: tmp, title: "owner", status: "ready" as SessionRow["status"], pid: null, createdAt: 1, closedAt: null, archivedAt: null } as SessionRow);
const obsB2 = new ObserverEngine({
  store: store2, runner: async () => ({ verdict: "quiet", summary: "budget ok" }),
  enabled: () => true, now: () => now, budget: { perHour: 2, perDay: 10, timeoutMs: 50, maxStepsPerLook: 2 }, mergeMs: 5,
});
const svc2 = new WatchService({ store: store2, emit: () => undefined, getProactivity: () => proactivity, now: () => now });
const wB2 = svc2.create({ title: "b2", ...huge }).watch;
for (let i = 0; i < 3; i++) { obsB2.notify(wB2.id, "progress", `x${i}`); await obsB2.flush(wB2.id); }
const bLooks = obsB2.stateView().looks;
check("F hourly budget: 3rd evaluation blocked and audited (not > perHour)", bLooks.length === 3
  && String(bLooks[0].error).includes("hourly budget reached"), JSON.stringify(bLooks.map((l) => l.error)));
void obsBudget; void wBud;

// ---- G. ledger edge cases -------------------------------------------------------------------
const ledger = new GoalLedger({ store, now: () => now });
const goal = ledger.createGoal({ title: "stalled goal", steps: [{ title: "a" }] });
for (let i = 1; i <= 2; i++) {
  const out = ledger.evaluate({ goalId: goal.id, contractHash: "c3", runId: "r", attempt: i, verdict: "partial", evidenceDigest: `p${i}` });
  check(`G ledger: partial #${i} → continue, no replan yet`, out.evaluation.decision === "continue" && !out.proposal);
}
const third = ledger.evaluate({ goalId: goal.id, contractHash: "c3", runId: "r", attempt: 3, verdict: "unknown", evidenceDigest: "p3" });
const gAfter = ledger.get(goal.id)!;
check("G ledger: 3 consecutive stalled → replan proposal (pending, steps unchanged)", Boolean(third.proposal)
  && third.proposal!.status === "pending" && gAfter.steps.length === 1
  && gAfter.proposals.some((p) => p.reason.includes("连续 3 次")));
let directThrew = false;
try { ledger.updateStep(goal.id, gAfter.steps[0].id, { title: "sneak" }); } catch (e) { directThrew = (e as { code?: string }).code === "proposal_required"; }
check("G ledger: direct title change requires proposal", directThrew);
try {
  ledger.evaluate({ goalId: goal.id, contractHash: "c3", runId: "r", attempt: 1, verdict: "partial", evidenceDigest: "DIFFERENT" });
  check("G ledger: conflicting replay throws", false);
} catch (e) { check("G ledger: conflicting replay throws evaluation_conflict", (e as { code?: string }).code === "evaluation_conflict"); }
const replay = ledger.evaluate({ goalId: goal.id, contractHash: "c3", runId: "r", attempt: 2, verdict: "partial", evidenceDigest: "p2" });
check("G ledger: identical replay returns same evaluation without new row", replay.duplicate === true
  && replay.evaluation.attempt === 2 && ledger.get(goal.id)!.evaluations.length === 3);
// persistence across a new Store handle (DB + timeline auditable)
const storeReopen = new Store(path.join(tmp, "test.sqlite"));
const ledgerReopen = new GoalLedger({ store: storeReopen });
check("G ledger: goals/evaluations persist in DB for audit", ledgerReopen.get(goal.id)?.evaluations.length === 3
  && Boolean(ledgerReopen.get(goal.id)?.proposals.some((p) => p.status === "pending")));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nproactivity-contract-units: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

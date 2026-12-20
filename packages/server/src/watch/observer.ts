// Watch observer (issue #157 §7.3 #13-14, §7.5 #15-16).
//
// Isolation rules:
//   · The observer gets ONLY a brief + event delta + learned rules. It never receives the
//     target session's transcript, and its runner spawns a separate system session in its own
//     scratch directory with a read-only mode when the backend supports one.
//   · It can only emit a structured verdict (quiet/progress/attention/terminal). Anything else
//     (malformed JSON, unknown verdict, timeout, budget exhaustion) falls back to the
//     deterministic watcher result and is recorded with observer_error.
//   · Burst merging + hourly/daily budgets + auto-pause after 3 raised items with no feedback.
import { randomUUID } from "node:crypto";
import type {
  LearnedRuleView, ObserverLookView, ObserverStateView, WatchView,
} from "../../../shared/src/index.js";
import type { Store } from "../store/store.js";

export const OBSERVER_VERDICTS = ["quiet", "progress", "attention", "terminal"] as const;
/** The observer is read-only: actions that would speak to the user or touch state are rejected. */
const FORBIDDEN_ACTION = /^(send|message|post|reply|write|edit|patch|exec|shell|run|spawn|kill|delete|remove|approve|click|publish)/i;
export function hasForbiddenAction(raw: unknown): string | null {
  let v = raw;
  if (typeof v === "string") {
    const m = v.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try { v = JSON.parse(m[0]); } catch { return null; }
  }
  if (!v || typeof v !== "object") return null;
  const actions = (v as { actions?: unknown }).actions;
  if (!Array.isArray(actions)) return null;
  const bad = actions.find((a) => typeof a === "string" && FORBIDDEN_ACTION.test(a.trim()));
  return typeof bad === "string" ? bad.trim().slice(0, 80) : null;
}
export type ObserverVerdictKind = (typeof OBSERVER_VERDICTS)[number];

export interface ObserverOutput {
  verdict: ObserverVerdictKind;
  summary: string;
  actions?: string[];
  reason?: string;
  heldBack?: string;
  /** The observer's own running judgment notes, persisted per watch and fed back in the handoff. */
  notes?: string;
  /** Number of tool/model steps the runner spent (for budget/audit). */
  steps?: number;
}

export interface ObserverInput {
  watchId: string;
  brief: { title: string; state: string; summary?: string | null; progress?: string | null; targets: unknown };
  delta: { kind: string; summary: string; count: number };
  rules: Array<{ id: string; text: string }>;
  /** v2 patrol context: goal/instruction, evidence the Sensor gathered, and the run id. */
  goal?: string | null;
  instruction?: string | null;
  until?: string | null;
  attentions?: Array<{ fingerprint?: string | null; summary: string; since?: number | null }>;
  lastVerdict?: string | null;
  lastSummary?: string | null;
  lastPatrolAt?: number | null;
  /** Persisted observer notes from the previous valid look (if any). */
  notes?: string | null;
  /** The session target this observer should fork/reuse (session-kind watches). */
  targetSessionId?: string | null;
  mode?: string;
  evidence?: string;
  runId?: string;
  readApiHint?: string;
}

export interface PatrolResult {
  verdict: ObserverVerdictKind;
  decision: string;
  summary: string;
  reason?: string | null;
  evidence?: string | null;
  error?: string | null;
  durationMs: number;
  budgetUsed: number;
  fallback?: boolean;
  /** True when this call was skipped because the same watch already has a look in flight. */
  skipped?: boolean;
}

/** Options handed to an observer runner. Patrol looks no longer have a short wall-clock budget:
 *  they run until a conclusion, guarded by a no-progress watchdog (`stallMs`) and a wide safety
 *  cap (`hardMs`). `timeoutMs` remains for the legacy reactive look path. */
export interface ObserverRunOptions {
  signal: AbortSignal;
  /** Legacy reactive-look timeout; patrol looks ignore it (kept for API compatibility). */
  timeoutMs?: number;
  /** No-progress watchdog (patrol): abort when busy with no new message/tool activity for this long. */
  stallMs?: number;
  /** Wide safety cap (patrol): never hang forever; a parseable JSON verdict already emitted wins. */
  hardMs?: number;
  /** Call once the prompt has been submitted and the observer is working toward a conclusion. */
  armStall?: () => void;
  /** Call whenever the observer makes observable progress; resets the stall watchdog timer. */
  reportProgress?: () => void;
}

export type ObserverRunner = (input: ObserverInput, opts: ObserverRunOptions) => Promise<unknown>;

export interface ObserverDeps {
  store: Store;
  /** Apply a validated verdict to the deterministic service (single routing owner). */
  onVerdict?: (watchId: string, verdict: ObserverOutput) => void;
  runner?: ObserverRunner;
  enabled?: () => boolean;
  /** Patrol runs by default; kept separate from the legacy reactive observer switch. */
  patrolEnabled?: () => boolean;
  now?: () => number;
  budget?: Partial<ObserverBudget>;
  mergeMs?: number;
  /** Patrol no-progress watchdog duration (default OBSERVER_STALL_DEFAULT_MS). */
  stallMs?: number;
  /** Patrol hard safety cap (default OBSERVER_HARD_DEFAULT_MS). */
  hardMs?: number;
  log?: (line: string) => void;
}

export interface ObserverBudget {
  maxStepsPerLook: number;
  timeoutMs: number;
  perHour: number;
  perDay: number;
}

export const OBSERVER_BUDGET_DEFAULT: ObserverBudget = {
  maxStepsPerLook: 6,
  timeoutMs: 15_000,
  perHour: 30,
  perDay: 720,
};

/** v0.62.4: no short cold/warm wall-clock timeout for patrol looks. An observer that is busy
 *  (prompt submitted, no conclusion yet) but makes no observable progress for this long is
 *  considered stalled: abort the look, release the observer session, record observer_error/degraded
 *  and fall back to quiet. Progress (new message / tool call / tool result) resets the timer. */
export const OBSERVER_STALL_DEFAULT_MS = 120_000;
/** Wide hard safety cap only (never hang forever). If a parseable JSON verdict was already emitted
 *  when the cap is reached, the runner returns it and the look succeeds instead of falling back. */
export const OBSERVER_HARD_DEFAULT_MS = 600_000;
/** @deprecated v0.62.4: patrol looks no longer use the 45s cold-start wall-clock timeout. The
 *  constant is kept so old imports do not break; cold/warm/fresh looks all use stallMs+hardMs. */
export const OBSERVER_COLD_START_DEFAULT_MS = 45_000;

interface PendingBurst {
  watchId: string;
  kind: string;
  summary: string;
  count: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export class ObserverEngine {
  #deps: ObserverDeps;
  #now: () => number;
  #budget: ObserverBudget;
  #mergeMs: number;
  #stallMs: number;
  #hardMs: number;
  #pending = new Map<string, PendingBurst>();
  #inFlight = 0;
  /** Single-flight defense inside the engine: one patrol look per watch at a time. */
  #patrolInFlight = new Set<string>();

  constructor(deps: ObserverDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#budget = { ...OBSERVER_BUDGET_DEFAULT, ...(deps.budget ?? {}) };
    this.#mergeMs = deps.mergeMs ?? 120;
    this.#stallMs = deps.stallMs && deps.stallMs > 0 ? deps.stallMs : OBSERVER_STALL_DEFAULT_MS;
    this.#hardMs = deps.hardMs && deps.hardMs > 0 ? deps.hardMs : OBSERVER_HARD_DEFAULT_MS;
  }

  stateView(): ObserverStateView {
    const st = this.#deps.store.getObserverState();
    const looks = this.#deps.store.listObserverLooks(30).slice().reverse();
    const held = looks.map((l) => l.heldBack).filter((x): x is string => Boolean(x));
    return {
      paused: st.paused, pausedReason: st.pausedReason, pausedAt: st.pausedAt,
      raisedWithoutInteraction: st.raisedWithoutInteraction,
      looks, learned: this.#deps.store.listRules(), heldBack: held.slice(0, 20),
      budget: { ...this.#budget },
    };
  }

  /** Feed one watch event into the observer. Bursts for the same watch within mergeMs coalesce. */
  notify(watchId: string, kind: string, summary: string): void {
    if (!this.#enabled()) return;
    const st = this.#deps.store.getObserverState();
    if (st.paused) return;
    const cur = this.#pending.get(watchId);
    if (cur) {
      cur.count += 1;
      cur.kind = kind;
      cur.summary = summary || cur.summary;
      return;
    }
    const burst: PendingBurst = { watchId, kind, summary, count: 1, timer: null };
    burst.timer = setTimeout(() => { void this.flush(watchId); }, this.#mergeMs);
    burst.timer.unref?.();
    this.#pending.set(watchId, burst);
  }

  /** Test hook / graceful shutdown: immediately flush a watch's pending burst. */
  async flush(watchId?: string): Promise<void> {
    const ids = watchId ? [watchId] : [...this.#pending.keys()];
    for (const id of ids) {
      const burst = this.#pending.get(id);
      if (!burst) continue;
      if (burst.timer) clearTimeout(burst.timer);
      this.#pending.delete(id);
      await this.#lookWithBudget(burst);
    }
  }

  #enabled(): boolean {
    return this.#deps.enabled ? this.#deps.enabled() : true;
  }

  /** v2 Patroller: a scheduled read-only agent look for one watch, with the same budget/steps/
   *  forbidden-action guardrails as the reactive observer. The caller routes the verdict through
   *  WatchService so there is still exactly ONE voice. It NEVER wakes or notifies by itself. */
  async patrol(
    watch: WatchView,
    evidence: string,
    opts: { runId?: string; readApiHint?: string; deterministicSignal?: string | null } = {},
  ): Promise<PatrolResult> {
    const started = this.#now();
    const base: PatrolResult = {
      verdict: "quiet", decision: "quiet", summary: "quiet", evidence, error: null,
      durationMs: 0, budgetUsed: 0, fallback: false,
    };
    if (!(this.#deps.patrolEnabled ? this.#deps.patrolEnabled() : this.#enabled()) || !this.#deps.runner) {
      return { ...base, decision: "observer_disabled", error: "observer_error: observer disabled or no runner", fallback: true,
        reason: "deterministic fallback", durationMs: 0 };
    }
    const st = this.#deps.store.getObserverState();
    if (st.paused) {
      const err = `observer_error: observer paused (${st.pausedReason ?? "paused"})`;
      this.#recordLook({
        id: `look_${randomUUID().slice(0, 10)}`, watchId: watch.id, at: started,
        verdict: "quiet", decision: "quiet", summary: "", heldBack: "observer paused",
        error: err, durationMs: 0, budgetUsed: 0,
      });
      return { ...base, decision: "observer_paused", error: err, fallback: true, reason: "deterministic fallback" };
    }
    // Single-flight: a scheduled tick or manual patrol request while this watch's previous look is
    // still running must skip, never stack a second observer session on the same watch.
    if (this.#patrolInFlight.has(watch.id)) {
      return {
        ...base, decision: "in_flight", summary: "", evidence,
        reason: "patrol already in flight", skipped: true, durationMs: 0,
      };
    }
    const within = this.#withinBudget(started);
    if (!within.ok) {
      const err = `observer_error: ${within.why}`;
      this.#recordLook({
        id: `look_${randomUUID().slice(0, 10)}`, watchId: watch.id, at: started,
        verdict: "quiet", decision: "quiet", summary: "", heldBack: evidence.slice(0, 500),
        error: err, durationMs: 0, budgetUsed: 0,
      });
      return { ...base, decision: "budget_exhausted", error: err, fallback: true, reason: "deterministic fallback" };
    }
    const rules = this.#deps.store.listRules().filter((r) => r.enabled).map((r) => ({ id: r.id, text: r.text }));
    const store = this.#deps.store;
    const patrolRuns = typeof store.listWatchRuns === "function"
      ? store.listWatchRuns(watch.id, 20).filter((r) => r.kind === "patrol")
      : [];
    const lastRun = patrolRuns.at(-1) ?? null;
    const targets = Array.isArray(watch.targets) ? watch.targets : [];
    const targetSessionId = (targets.find((t) => t.kind === "session" || t.kind == null)?.id ?? null) as string | null;
    const notes = typeof store.getObserverNotes === "function" ? store.getObserverNotes(watch.id) : null;
    const input: ObserverInput = {
      watchId: watch.id,
      mode: "patrol",
      goal: watch.goal ?? null,
      instruction: watch.instruction ?? null,
      until: watch.until ?? null,
      attentions: watch.attentions.map((a) => ({ fingerprint: a.fingerprint, summary: a.summary, since: a.since })),
      lastVerdict: lastRun?.verdict ?? null,
      lastSummary: lastRun?.summary ?? watch.summary ?? null,
      lastPatrolAt: lastRun?.at ?? watch.lastLookAt ?? null,
      notes,
      targetSessionId,
      evidence,
      runId: opts.runId,
      readApiHint: opts.readApiHint,
      brief: {
        title: watch.title, state: watch.state, summary: watch.summary,
        progress: watch.progress, targets: watch.targets,
      },
      delta: { kind: "patrol", summary: evidence.slice(0, 800), count: 1 },
      rules,
    };
    const controller = new AbortController();
    this.#patrolInFlight.add(watch.id);
    let raw: unknown;
    let error: string | null = null;
    const stallMs = this.#stallMs;
    const hardMs = this.#hardMs;
    this.#inFlight += 1;
    try {
      raw = await this.#runPatrolJob(input, controller, stallMs, hardMs);
    } catch (e) {
      error = `observer_error: ${String((e as Error)?.message ?? e)}`;
    } finally {
      this.#inFlight -= 1;
      this.#patrolInFlight.delete(watch.id);
    }
    const durationMs = this.#now() - started;
    let verdict = error ? null : validateObserverOutput(raw);
    ({ error, verdict } = this.#guardOutput(error, raw, verdict));
    const rawSteps = Number((raw as { steps?: unknown } | null)?.steps ?? 0);
    if (!error && verdict && rawSteps > this.#budget.maxStepsPerLook) {
      error = `observer_error: step budget exceeded (${rawSteps} > ${this.#budget.maxStepsPerLook})`;
      verdict = null;
    }
    if (!verdict) {
      error = error ?? "observer_error: invalid output";
      // Watcher/transport failures (stall watchdog, hard cap) must not raise a false attention;
      // the deterministic sensor signal only survives ordinary observer failures.
      const watchdogFailure = /observer_error: observer (?:stalled|hard limit)/.test(error);
      const det = !watchdogFailure && (opts.deterministicSignal === "attention" || opts.deterministicSignal === "terminal")
        ? opts.deterministicSignal
        : "quiet";
      verdict = {
        verdict: det === "quiet" ? "quiet" : "attention",
        summary: det === "quiet" ? "" : (watch.summary || evidence.slice(0, 200) || "deterministic sensor signal"),
        reason: "deterministic fallback",
      };
    }
    const steps = Number.isFinite(rawSteps) && rawSteps > 0 ? rawSteps : 1;
    const capped = Math.max(0, Math.min(steps, this.#budget.maxStepsPerLook));
    // Record the look and apply the auto-pause counter, but do NOT route the verdict here: the
    // runtime sends it through WatchService (single voice, no direct notify/send path).
    const look: ObserverLookView = {
      id: `look_${randomUUID().slice(0, 10)}`, watchId: watch.id, at: this.#now(),
      verdict: error && raw ? "fallback" : verdict.verdict,
      decision: verdict.verdict, summary: verdict.summary ?? "",
      reason: verdict.reason ?? null, heldBack: verdict.heldBack ?? null,
      error, durationMs, budgetUsed: capped,
    };
    // Persist the observer's own notes only on a valid, unguarded output: a malformed/forbidden
    // answer must never poison the next handoff sheet.
    if (!error && verdict.notes !== undefined && typeof store.setObserverNotes === "function") {
      store.setObserverNotes(watch.id, verdict.notes, this.#now());
    }
    this.#recordLook(look);
    this.#countRaised(verdict.verdict, st.raisedWithoutInteraction);
    return {
      verdict: verdict.verdict, decision: error ? "fallback" : verdict.verdict,
      summary: verdict.summary ?? "", reason: verdict.reason ?? null,
      evidence, error, durationMs, budgetUsed: capped, fallback: Boolean(error),
    };
  }

  /** Runs one patrol look under the no-progress watchdog and the wide hard safety cap. There is
   *  deliberately NO short wall-clock timeout: cold fork, fresh observer and warm reuse all run
   *  until the observer returns a verdict. The stall timer is armed once the runner reports the
   *  prompt was submitted (`armStall`), and every observable progress event resets it. */
  async #runPatrolJob(input: ObserverInput, controller: AbortController, stallMs: number, hardMs: number): Promise<unknown> {
    const runner = this.#deps.runner;
    if (!runner) throw new Error("observer runner not configured");
    let settled = false;
    let stallArmed = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    return await new Promise((resolve, reject) => {
      const cleanup = () => {
        if (stallTimer) clearTimeout(stallTimer);
        if (hardTimer) clearTimeout(hardTimer);
        if (graceTimer) clearTimeout(graceTimer);
        stallTimer = null; hardTimer = null; graceTimer = null;
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const resetStall = () => {
        if (settled || !stallArmed) return;
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          const err = new Error(`observer stalled: no progress for ${stallMs}ms`);
          controller.abort(err);
          fail(err);
        }, stallMs);
        stallTimer.unref?.();
      };
      const armStall = () => {
        stallArmed = true;
        resetStall();
      };
      const reportProgress = () => {
        if (!stallArmed) return;
        resetStall();
      };
      hardTimer = setTimeout(() => {
        if (settled) return;
        const err = new Error(`observer hard limit exceeded (${hardMs}ms)`);
        controller.abort(err);
        // Wide-cap grace: a runner that already emitted a parseable JSON verdict can return it
        // now and still win; otherwise the look fails deterministically after a short grace.
        graceTimer = setTimeout(() => fail(err), 300);
        graceTimer.unref?.();
      }, hardMs);
      hardTimer.unref?.();
      let p: Promise<unknown>;
      try {
        p = Promise.resolve(runner(input, {
          signal: controller.signal, stallMs, hardMs, armStall, reportProgress,
        }));
      } catch (e) {
        fail(e instanceof Error ? e : new Error(String(e)));
        return;
      }
      p.then((v) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(v);
      }, (e) => {
        if (settled) return;
        if (controller.signal.aborted && controller.signal.reason instanceof Error) {
          fail(controller.signal.reason);
        } else {
          fail(e instanceof Error ? e : new Error(String(e)));
        }
      });
    });
  }

  #withinBudget(now: number): { ok: boolean; why?: string } {
    const looks = this.#deps.store.listObserverLooks(1000);
    const hour = looks.filter((l) => now - l.at < 3_600_000).length;
    const day = looks.filter((l) => now - l.at < 86_400_000).length;
    if (hour >= this.#budget.perHour) return { ok: false, why: "hourly budget reached" };
    if (day >= this.#budget.perDay) return { ok: false, why: "daily budget reached" };
    return { ok: true };
  }

  async #lookWithBudget(burst: PendingBurst): Promise<ObserverLookView | null> {
    const now = this.#now();
    const within = this.#withinBudget(now);
    if (!within.ok) {
      this.#recordLook({
        id: `look_${randomUUID().slice(0, 10)}`, watchId: burst.watchId, at: now,
        verdict: "quiet", decision: "quiet", summary: "", heldBack: burst.summary,
        error: `observer_error: ${within.why}`, durationMs: 0, budgetUsed: 0,
      });
      return null;
    }
    const watch = this.#deps.store.getWatch(burst.watchId);
    if (!watch) return null;
    const input: ObserverInput = {
      watchId: watch.id,
      brief: { title: watch.title, state: watch.state, summary: watch.summary, progress: watch.progress, targets: watch.targets },
      delta: { kind: burst.kind, summary: burst.summary, count: burst.count },
      rules: this.#deps.store.listRules().filter((r) => r.enabled).map((r) => ({ id: r.id, text: r.text })),
    };
    const started = this.#now();
    const controller = new AbortController();
    let raw: unknown;
    let error: string | null = null;
    this.#inFlight += 1;
    try {
      if (!this.#deps.runner) throw new Error("observer runner not configured");
      raw = await Promise.race([
        this.#deps.runner(input, { timeoutMs: this.#budget.timeoutMs, signal: controller.signal }),
        new Promise((_, reject) => setTimeout(() => {
          controller.abort();
          reject(new Error("observer timeout"));
        }, this.#budget.timeoutMs)),
      ]);
    } catch (e) {
      error = `observer_error: ${String((e as Error)?.message ?? e)}`;
    } finally {
      this.#inFlight -= 1;
    }
    const durationMs = this.#now() - started;
    let verdict = error ? null : validateObserverOutput(raw);
    ({ error, verdict } = this.#guardOutput(error, raw, verdict));
    if (!error && verdict && Number((raw as { steps?: unknown } | null)?.steps ?? 0) > this.#budget.maxStepsPerLook) {
      error = `observer_error: step budget exceeded (${String((raw as { steps?: unknown }).steps)} > ${this.#budget.maxStepsPerLook})`;
      verdict = null;
    }
    if (!verdict) {
      error = error ?? "observer_error: invalid output";
      // Deterministic fallback: attention/terminal stay as they are; progress/liveness stay quiet.
      verdict = {
        verdict: burst.kind === "attention" ? "attention" : burst.kind === "terminal" ? "terminal" : "quiet",
        summary: burst.summary, reason: "deterministic fallback",
      };
    }
    const steps = Number((raw as { steps?: unknown } | null)?.steps ?? 1);
    const capped = Math.max(0, Math.min(Number.isFinite(steps) ? steps : 1, this.#budget.maxStepsPerLook));
    const look: ObserverLookView = {
      id: `look_${randomUUID().slice(0, 10)}`, watchId: burst.watchId, at: this.#now(),
      verdict: error && raw ? "fallback" : verdict.verdict,
      decision: verdict.verdict, summary: verdict.summary ?? "",
      reason: verdict.reason ?? null, heldBack: verdict.heldBack ?? null,
      error, durationMs, budgetUsed: capped,
    };
    this.#recordLook(look);
    if (!error && raw) {
      this.#applyVerdict(watch, verdict);
    }
    return look;
  }

  #applyVerdict(watch: WatchView, verdict: ObserverOutput): void {
    const st = this.#deps.store.getObserverState();
    this.#countRaised(verdict.verdict, st.raisedWithoutInteraction);
    this.#deps.onVerdict?.(watch.id, verdict);
  }

  /** Shared guardrail: observer outputs never get to perform mutating/spoken actions. */
  #guardOutput(error: string | null, raw: unknown, verdict: ObserverOutput | null): { error: string | null; verdict: ObserverOutput | null } {
    if (!error && raw) {
      const bad = hasForbiddenAction(raw);
      if (bad) { error = `observer_error: disallowed action blocked: ${bad}`; verdict = null; }
    }
    return { error, verdict };
  }

  /** Shared anti-spam budget: 3 raised items without feedback auto-pause the observer. */
  #countRaised(verdict: string, prior: number): void {
    if (verdict !== "attention" && verdict !== "terminal") return;
    const raised = prior + 1;
    if (raised >= 3) {
      this.#deps.store.saveObserverState({
        paused: true, pausedReason: "连续 3 条主动提醒没有收到反馈，已自动暂停", pausedAt: this.#now(),
        raisedWithoutInteraction: raised,
      });
      this.#deps.log?.("[watch] observer auto-paused after 3 raised items without feedback");
    } else {
      this.#deps.store.saveObserverState({ raisedWithoutInteraction: raised });
    }
  }

  #recordLook(l: ObserverLookView): void {
    this.#deps.store.addObserverLook(l);
  }

  /** Useful/Not useful/dismiss feedback: resets the no-interaction counter and teaches a rule. */
  feedback(input: { watchId: string; fingerprint?: string | null; value: "useful" | "not_useful" | "dismiss"; text?: string }): { rule: LearnedRuleView | null } {
    const now = this.#now();
    const watch = this.#deps.store.getWatch(input.watchId);
    this.#deps.store.addFeedback({
      id: `fb_${randomUUID().slice(0, 10)}`, watchId: input.watchId, fingerprint: input.fingerprint ?? null,
      value: input.value, at: now,
    });
    this.#deps.store.saveObserverState({ raisedWithoutInteraction: 0 });
    const summary = (input.text ?? watch?.summary ?? watch?.title ?? "").trim();
    if (!summary) return { rule: null };
    const prefix = input.value === "useful" ? "用户认可：" : input.value === "not_useful" ? "用户不感兴趣：" : "用户忽略：";
    const rule: LearnedRuleView = {
      id: `rule_${randomUUID().slice(0, 8)}`, text: `${prefix}${summary}`.slice(0, 300),
      enabled: input.value === "useful", source: `feedback:${input.value}`, createdAt: now, updatedAt: now,
    };
    this.#deps.store.addRule(rule);
    return { rule };
  }

  resume(): void {
    this.#deps.store.saveObserverState({ paused: false, pausedReason: null, pausedAt: null, raisedWithoutInteraction: 0 });
  }

  /** Rule test: returns recent watch events whose summary matches the supplied text/rule. */
  testRule(text: string, limit = 10): Array<{ watchId: string; kind: string; summary: string; at: number }> {
    const needle = text.trim().toLowerCase();
    if (!needle) return [];
    const out: Array<{ watchId: string; kind: string; summary: string; at: number }> = [];
    for (const w of this.#deps.store.listWatches()) {
      for (const e of this.#deps.store.listWatchEvents(w.id, 200)) {
        const hay = `${e.kind} ${e.summary ?? ""}`.toLowerCase();
        if (hay.includes(needle)) out.push({ watchId: w.id, kind: e.kind, summary: e.summary ?? "", at: e.at });
      }
    }
    return out.sort((a, b) => b.at - a.at).slice(0, limit);
  }
}

export function validateObserverOutput(raw: unknown): ObserverOutput | null {
  let v = raw;
  if (typeof v === "string") {
    // Allow fenced/unfenced JSON emitted by a model.
    const m = v.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try { v = JSON.parse(m[0]); } catch { return null; }
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const verdict = String(o.verdict ?? "");
  if (!OBSERVER_VERDICTS.includes(verdict as ObserverVerdictKind)) return null;
  const summary = typeof o.summary === "string" ? o.summary.trim().slice(0, 800) : "";
  if (!summary) return null;
  if (o.actions !== undefined && (!Array.isArray(o.actions) || o.actions.some((a) => typeof a !== "string"))) return null;
  if (o.reason !== undefined && typeof o.reason !== "string") return null;
  if (o.heldBack !== undefined && typeof o.heldBack !== "string") return null;
  if (o.notes !== undefined && typeof o.notes !== "string") return null;
  return {
    verdict: verdict as ObserverVerdictKind,
    summary,
    actions: (o.actions as string[] | undefined)?.slice(0, 10),
    reason: typeof o.reason === "string" ? o.reason.slice(0, 500) : undefined,
    heldBack: typeof o.heldBack === "string" ? o.heldBack.slice(0, 500) : undefined,
    notes: typeof o.notes === "string" ? o.notes.slice(0, 1000) : undefined,
    steps: typeof o.steps === "number" && Number.isFinite(o.steps) ? o.steps : undefined,
  };
}

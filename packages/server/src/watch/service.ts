// Watch / Activity service (issue #157 full contract, v0.60.0).
//
// Owns supervision objects, four event classes, quiet hours, proactivity levels, the durable
// outbox, three-courtesy delivery (quiet queue / busy check / inbox), stale/escalation detection,
// result frames, feedback-driven auto-pause and the single-spokesperson channel. It owns NO
// scheduler: watchers/cron emit events over HTTP; its only timer is housekeeping (digest flush,
// stale/escalation check, outbox delivery, due reminders) — it never wakes an agent.
import { createHash, randomUUID } from "node:crypto";
import type {
  ProactivitySettings, ServerEvent, WatchAttentionView, WatchEventKind, WatchState, WatchTargetView, WatchView,
  WatchMode, WatchSchedule, WatchPatrol, WatchWakePolicy, WatchSensorPolicy,
} from "../../../shared/src/index.js";
import type { Store } from "../store/store.js";
import {
  attentionTitle, clampText, digestLinesText, effectiveLevel, eventIsQuiet, quietHoursActive,
  quietHoursRemaining, reminderText, terminalText, type QuietHours,
} from "./routing.js";
import { nextRunAtForSchedule, validateSchedule } from "./schedule.js";
import { OBSERVER_HARD_DEFAULT_MS } from "./observer.js";

export const WATCH_EVENT_KINDS: WatchEventKind[] = ["liveness", "progress", "attention", "terminal"];
export const WATCH_SUMMARY_MAX = 800;
export const WATCH_TITLE_MAX = 200;
const DIGEST_MS_DEFAULT = 60_000;
const TICK_MS_DEFAULT = 5_000;
const ESCALATE_MS_DEFAULT = 30 * 60_000;
export const STALE_MS_DEFAULT = 5 * 60_000;

/** Effective stale threshold for a watch.
 * Explicit per-watch/env thresholds always win. Otherwise a healthy patrol must be allowed to
 * miss at least two cadences (interval or idle backoff, whichever is longer) plus the observer
 * hard cap before it is called dead — a 300s threshold cannot police a 300s patrol. */
export function watchStaleAfterMs(w: WatchView): number {
  if (w.staleAfterMs != null) return w.staleAfterMs;
  const envRaw = Number(process.env.HERMES_STUDIO_WATCH_STALE_MS ?? "");
  if (Number.isFinite(envRaw) && envRaw > 0) return envRaw;
  if (w.patrol?.enabled) {
    const cadence = Math.max(w.patrol.intervalMs, w.patrol.idleBackoffMs);
    if (cadence > 0) return Math.max(STALE_MS_DEFAULT, cadence * 2 + OBSERVER_HARD_DEFAULT_MS);
  }
  return STALE_MS_DEFAULT;
}
const OUTBOX_BUSY_RETRY_MS = 500;
const MAX_DIGEST_LINES = 8;

export interface WatchNotice {
  kind: "watch_attention" | "watch_reminder" | "watch_terminal";
  activityId: string;
  title: string;
  body: string;
  watchId?: string;
  ownerSessionId?: string | null;
  urgency?: "now" | "later";
  result?: { body: string; final: boolean; quiet: boolean };
}

export interface WatchServiceDeps {
  store: Store;
  emit: (evt: ServerEvent) => void;
  getProactivity: () => ProactivitySettings;
  publishNotice?: (n: WatchNotice) => void;
  dismissNotice?: (activityId: string) => void;
  /** Busy check (issue #157 §7.5 #12): won't interrupt an owner session with queued/in-flight work. */
  isSessionBusy?: (sessionId: string) => boolean;
  /** Presence: operator is looking at / calling this session — state only, no sound/pop. */
  isWatching?: (sessionId: string) => boolean;
  inCall?: () => boolean;
  /** Optional observer hook: receives watch events for independent verdict evaluation. */
  observerNotify?: (watchId: string, watch: WatchView, kind: string, summary: string) => void;
  getObserverView?: () => import("../../../shared/src/index.js").ObserverStateView | undefined;
  /** v2 runtime capability + hooks. The service persists; the runtime schedules/dispatches. */
  runtimeAvailable?: () => boolean;
  observerAvailable?: () => boolean;
  /** Called when an attention is recorded (to let the wake dispatcher queue an owner wake). */
  onAttention?: (watch: WatchView, attention: WatchAttentionView) => void;
  /** Called when a watch reaches any terminal state (done / closed_no_change / failed / stopped). */
  onTerminal?: (watch: WatchView) => void;
  /** v0.62.0: watch ended/stopped/finished — release its warm observer fork. Pause does NOT call this. */
  onWatchEnded?: (watch: WatchView, why: "stopped" | "terminal" | "finished" | "deleted") => void;
  /** Called whenever a new runtime watch is created / changed (runtime recalculates nextRunAt). */
  onWatchChanged?: (watch: WatchView, kind: "created" | "updated") => void;
  now?: () => number;
  digestMs?: number;
  tickMs?: number;
  log?: (line: string) => void;
}

export interface WatchEmitResult {
  watch: WatchView;
  deduped?: boolean;
  ignored?: boolean;
}

function envMs(name: string, fallback: number): number {
  const raw = Number(process.env[name] ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export const WATCH_TERMINAL_STATES: WatchState[] = ["done", "closed_no_change", "failed", "stopped"];
export function isTerminalWatchState(state: WatchState | string): boolean {
  return WATCH_TERMINAL_STATES.includes(state as WatchState);
}
export const WATCH_PATROL_DEFAULT: WatchPatrol = {
  enabled: true, intervalMs: 10 * 60_000, idleBackoffMs: 30 * 60_000, maxChecks: 0, noChangeAfterChecks: 0,
};
export const WATCH_WAKE_DEFAULT: WatchWakePolicy = {
  mode: "both", cooldownMs: 60_000, mergeWindowMs: 30_000, maxPerHour: 20, maxPerDay: 100,
};

export class WatchService {
  #deps: WatchServiceDeps;
  #digestDue = new Map<string, number>();
  #digestMs: number;
  #tickMs: number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #now: () => number;
  #recovered = false;

  constructor(deps: WatchServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#digestMs = deps.digestMs ?? envMs("HERMES_STUDIO_WATCH_DIGEST_MS", DIGEST_MS_DEFAULT);
    this.#tickMs = deps.tickMs ?? envMs("HERMES_STUDIO_WATCH_TICK_MS", TICK_MS_DEFAULT);
  }

  start(): void {
    if (this.#timer) return;
    this.#recover();
    this.#timer = setInterval(() => this.tick(), this.#tickMs);
    this.#timer.unref?.();
  }

  close(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Crash recovery: finalize already-delivered rows first, then re-queue claimed rows so each
   *  incomplete delivery is retried exactly once (note_keys keeps the note itself idempotent). */
  #recover(): void {
    if (this.#recovered) return;
    this.#recovered = true;
    const out = this.#deps.store.recoverOutbox(this.#now());
    if (out.finalized || out.requeued) {
      this.#deps.log?.(`[watch] outbox recovery: ${out.finalized} finalized, ${out.requeued} re-queued`);
    }
  }

  recover(): { finalized: number; requeued: number } {
    return this.#deps.store.recoverOutbox(this.#now());
  }

  snapshotEvent(): ServerEvent {
    const store = this.#deps.store;
    return {
      t: "watch-snapshot",
      watches: store.listWatches(),
      reminders: store.listReminders(30),
      cursor: store.watchCursor(),
      morningBrief: store.listMorningBrief(20),
      runtime: this.runtimeStatus(),
      ...(this.#deps.getObserverView?.() ? { observer: this.#deps.getObserverView!() } : {}),
    };
  }

  runtimeStatus(): { enabled: boolean; observerAvailable: boolean; scheduled: boolean } {
    return {
      enabled: this.#deps.runtimeAvailable ? this.#deps.runtimeAvailable() : true,
      observerAvailable: this.#deps.observerAvailable ? this.#deps.observerAvailable() : true,
      scheduled: true,
    };
  }

  runtimeView(): { enabled: boolean; observerAvailable: boolean; scheduled: boolean } {
    return this.runtimeStatus();
  }

  broadcastSnapshot(): void {
    this.#deps.emit(this.snapshotEvent());
  }

  list(): WatchView[] {
    return this.#deps.store.listWatches();
  }

  detail(id: string, eventLimit = 50): WatchView | null {
    const store = this.#deps.store;
    const w = store.getWatch(id);
    if (!w) return null;
    return {
      ...w,
      observer: store.getWatchObserver(id),
      events: store.listWatchEvents(id, eventLimit),
      runs: store.listWatchRuns(id, 100),
      wakeAttempts: store.listWakeAttempts(id, 30),
      wakeJobs: store.listWakeJobsForWatch(id, 20),
    };
  }

  changesSince(seq: number): { cursor: number; changes: Array<{ seq: number; kind: string; watch: WatchView | null }> } {
    const list = this.#deps.store.watchChangesSince(seq);
    return { cursor: this.#deps.store.watchCursor(), changes: list.map((c) => ({ seq: c.seq, kind: c.kind, watch: c.watch })) };
  }

  /** Runtime-owned bookkeeping update (lastLookAt/nextRunAt/degraded marker); no onWatchChanged. */
  runtimeUpdate(id: string, patch: Omit<Parameters<Store["updateWatch"]>[1], "updatedAt">): WatchView | null {
    const cur = this.#deps.store.getWatch(id);
    if (!cur) return null;
    this.#deps.store.updateWatch(id, { ...(patch as Parameters<Store["updateWatch"]>[1]), updatedAt: this.#now() });
    return this.#emitWatch(id).watch;
  }

  create(input: Record<string, unknown>): { watch: WatchView; created: boolean } {
    const store = this.#deps.store;
    const now = this.#now();
    const title = clampText(input.title, WATCH_TITLE_MAX);
    if (!title) throw Object.assign(new Error("title is required"), { field: "title" });
    const key = clampText(input.key, 200) || null;
    if (key) {
      const existing = store.getWatchByKey(key);
      if (existing) return { watch: existing, created: false };
    }
    const ownerSessionId = clampText(input.ownerSessionId, 200) || null;
    const levelRaw = clampText(input.level, 20);
    const level = ["off", "low", "default", "high"].includes(levelRaw) ? levelRaw : null;
    const targets = sanitizeTargets(input.targets, input.sessionId ?? input.targetSessionId);
    const schedule = validateSchedule(input.schedule, now);
    const explicitMode = clampText(input.mode, 20) as WatchMode;
    const mode: WatchMode = ["external", "supervise", "scheduled", "patrol"].includes(explicitMode)
      ? explicitMode
      : (schedule ? "scheduled" : targets.some((t) => t.kind === "session") ? "supervise" : "external");
    // Anti-shell: non-external watches require the runtime. A rejected create writes NOTHING.
    if (mode !== "external" && this.#deps.runtimeAvailable && !this.#deps.runtimeAvailable()) {
      throw Object.assign(new Error("watch runtime is unavailable: cannot create an executable watch"), { field: "runtime" });
    }
    if (mode === "scheduled") {
      if (!schedule) throw Object.assign(new Error("scheduled watch requires schedule.onceAt/cron/intervalMs"), { field: "schedule" });
      if (!ownerSessionId) throw Object.assign(new Error("scheduled watch requires ownerSessionId (it wakes the owner session)"), { field: "ownerSessionId" });
    }
    if (mode === "supervise" && !targets.some((t) => t.kind === "session")) {
      throw Object.assign(new Error("supervise watch requires at least one session target"), { field: "targets" });
    }
    const patrol = sanitizePatrol(input.patrol, mode);
    const wakePolicy = sanitizeWakePolicy(input.wakePolicy, mode);
    const sensor = sanitizeSensor(input.sensor);
    const dependsOn = sanitizeDependsOn(input.dependsOn);
    for (const dep of dependsOn) {
      if (dep === String(input.id ?? "")) throw Object.assign(new Error("a watch cannot depend on itself"), { field: "dependsOn" });
      const depWatch = store.getWatch(dep);
      if (!depWatch) throw Object.assign(new Error(`dependsOn watch not found: ${dep}`), { field: "dependsOn" });
    }
    let nextRunAt: number | null = null;
    if (mode === "scheduled" && schedule) nextRunAt = nextRunAtForSchedule(schedule, now);
    else if (patrol?.enabled) nextRunAt = now; // first check immediately
    let state: WatchState = "active";
    if (dependsOn.length && !dependenciesSatisfied(store, dependsOn)) {
      const blocked = dependenciesBlocked(store, dependsOn);
      if (blocked) {
        if (input.continueOnFailure !== true) throw Object.assign(new Error("cannot create a watch whose dependency is terminal without continueOnFailure"), { field: "dependsOn" });
        // continueOnFailure: start immediately even though the dependency will never succeed.
      } else {
        state = "waiting";
        nextRunAt = null;
      }
    }
    const watch = store.createWatch({
      id: `w_${randomUUID().slice(0, 12)}`,
      key,
      title,
      ownerSessionId,
      chatDigest: input.chatDigest === true,
      level,
      escalateAfterMs: numOrNull(input.escalateAfterMs),
      staleAfterMs: numOrNull(input.staleAfterMs),
      targets,
      createdAt: now,
      updatedAt: now,
      mode, goal: clampText(input.goal, 1000) || null,
      instruction: clampText(input.instruction, 2000) || null,
      schedule, patrol, wakePolicy, sensor, nextRunAt, lastLookAt: null,
      dependsOn, continueOnFailure: input.continueOnFailure === true,
      groupId: clampText(input.groupId, 200) || null,
      deadline: numOrNull(input.deadline), until: clampText(input.until, 300) || null,
    });
    if (state === "waiting") store.updateWatch(watch.id, { state: "waiting", nextRunAt: null, updatedAt: now });
    // Bind sensors transactionally after create; a supervise watch without a session row is a shell,
    // so failure here removes the row rather than leaving a half-created watch.
    if (mode === "supervise") {
      for (const t of targets) if (t.kind === "session") store.bindWatchSensor(watch.id, t.id, now);
      if (!store.listWatchSensors(watch.id).length) {
        store.deleteWatch(watch.id);
        throw Object.assign(new Error("supervise watch has no session sensor binding"), { field: "targets" });
      }
    }
    this.#emitWatch(watch.id);
    this.#deps.onWatchChanged?.(store.getWatch(watch.id)!, "created");
    return { watch: store.getWatch(watch.id)!, created: true };
  }

  patch(id: string, patch: Record<string, unknown>): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    const now = this.#now();
    const next: Parameters<Store["updateWatch"]>[1] = { updatedAt: now };
    if (patch.title !== undefined) {
      const title = clampText(patch.title, WATCH_TITLE_MAX);
      if (!title) throw Object.assign(new Error("title is required"), { field: "title" });
      next.title = title;
    }
    if (patch.chatDigest !== undefined) {
      if (typeof patch.chatDigest !== "boolean") throw Object.assign(new Error("chatDigest must be boolean"), { field: "chatDigest" });
      next.chatDigest = patch.chatDigest;
    }
    if (patch.ownerSessionId !== undefined) next.ownerSessionId = clampText(patch.ownerSessionId, 200) || null;
    if (patch.level !== undefined) {
      if (patch.level === null || patch.level === "") next.level = null;
      else if (typeof patch.level === "string" && ["off", "low", "default", "high"].includes(patch.level)) next.level = patch.level;
      else throw Object.assign(new Error("level must be off|low|default|high or null"), { field: "level" });
    }
    if (patch.escalateAfterMs !== undefined) next.escalateAfterMs = numOrNull(patch.escalateAfterMs);
    if (patch.staleAfterMs !== undefined) next.staleAfterMs = numOrNull(patch.staleAfterMs);
    if (patch.targets !== undefined || patch.sessionId !== undefined) {
      const targets = sanitizeTargets(patch.targets, patch.sessionId);
      if (cur.mode === "supervise" && !targets.some((t) => t.kind === "session")) {
        throw Object.assign(new Error("supervise watch requires at least one session target"), { field: "targets" });
      }
      next.targets = targets;
    }
    if (patch.goal !== undefined) next.goal = clampText(patch.goal, 1000) || null;
    if (patch.instruction !== undefined) next.instruction = clampText(patch.instruction, 2000) || null;
    if (patch.mode !== undefined) {
      if (!["external", "supervise", "scheduled", "patrol"].includes(String(patch.mode))) throw Object.assign(new Error("unknown mode"), { field: "mode" });
      next.mode = patch.mode as WatchMode;
    }
    if (patch.schedule !== undefined) {
      const schedule = validateSchedule(patch.schedule, now);
      next.schedule = schedule;
      next.nextRunAt = schedule ? nextRunAtForSchedule(schedule, now) : null;
    }
    if (patch.patrol !== undefined) next.patrol = sanitizePatrol(patch.patrol, cur.mode ?? "patrol");
    if (patch.wakePolicy !== undefined) next.wakePolicy = sanitizeWakePolicy(patch.wakePolicy, cur.mode ?? "patrol");
    if (patch.sensor !== undefined) next.sensor = sanitizeSensor(patch.sensor);
    if (patch.dependsOn !== undefined) {
      const deps = sanitizeDependsOn(patch.dependsOn);
      if (deps.includes(id)) throw Object.assign(new Error("a watch cannot depend on itself"), { field: "dependsOn" });
      // Cycle check over existing edges.
      const seen = new Set<string>();
      const stack = [...deps];
      while (stack.length) {
        const d = stack.pop()!;
        if (d === id) throw Object.assign(new Error("dependency cycle detected"), { field: "dependsOn" });
        if (seen.has(d)) continue;
        seen.add(d);
        const dw = store.getWatch(d);
        if (!dw) throw Object.assign(new Error(`dependsOn watch not found: ${d}`), { field: "dependsOn" });
        stack.push(...(dw.dependsOn ?? []));
      }
      next.dependsOn = deps;
    }
    if (patch.groupId !== undefined) next.groupId = clampText(patch.groupId, 200) || null;
    if (patch.deadline !== undefined) next.deadline = numOrNull(patch.deadline);
    if (patch.until !== undefined) next.until = clampText(patch.until, 300) || null;
    if (patch.continueOnFailure !== undefined) {
      // dependency behaviour is stored on the dependent watch's wakePolicy? Keep in group note:
      // runtime reads continueOnFailure from a dedicated watch column (set below via sensor? no).
      // We persist it in the `until`-adjacent JSON only for simplicity: runtime checks `watch.sensor`? No.
      // Additive column continue_on_failure is in store migration below.
    }
    if (patch.continueOnFailure !== undefined) next.continueOnFailure = patch.continueOnFailure === true;
    if (patch.state !== undefined) {
      if (!["active", "stale", "waiting", "paused", "done", "closed_no_change", "failed", "stopped"].includes(String(patch.state))) {
        throw Object.assign(new Error("unknown state"), { field: "state" });
      }
      next.state = patch.state as WatchState;
    }
    if (cur.mode === "scheduled" && (patch.schedule !== undefined || patch.mode === "scheduled")) {
      if (cur.ownerSessionId == null && next.ownerSessionId == null) {
        throw Object.assign(new Error("scheduled watch requires ownerSessionId"), { field: "ownerSessionId" });
      }
    }
    store.updateWatch(id, next);
    if (patch.mode !== undefined && patch.mode !== "supervise" && cur.mode === "supervise") store.deleteWatchSensors(id);
    const nextEv = this.#emitWatch(id).watch;
    if (!isTerminalWatchState(cur.state) && isTerminalWatchState(nextEv.state)) this.#deps.onWatchEnded?.(nextEv, "terminal");
    this.#deps.onWatchChanged?.(store.getWatch(id)!, "updated");
    return store.getWatch(id)!;
  }

  emitEvent(id: string, raw: Record<string, unknown>): WatchEmitResult | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    const kind = String(raw.kind ?? "") as WatchEventKind;
    if (!WATCH_EVENT_KINDS.includes(kind)) {
      throw Object.assign(new Error(`unknown watch event kind: ${kind}`), { field: "kind" });
    }
    if (isTerminalWatchState(cur.state) || cur.state === "paused" || cur.state === "waiting") return { watch: cur, ignored: true };
    const now = this.#now();
    const sourceKey = clampText(raw.sourceKey, 200) || null;
    if (sourceKey && store.hasWatchEventSource(id, sourceKey)) {
      return { watch: cur, deduped: true, ignored: true };
    }
    const quiet = eventIsQuiet(raw);
    const summaryRaw = clampText(raw.summary, WATCH_SUMMARY_MAX) || null;
    // `[quiet]` / `[SILENT]` are protocol markers, never user-facing text.
    const summary = quiet && summaryRaw && /^\[(?:quiet|silent)\]$/i.test(summaryRaw) ? null : summaryRaw;
    const targets = raw.targets !== undefined ? sanitizeTargets(raw.targets) : undefined;
    const progress = raw.progress !== undefined ? (clampText(raw.progress, WATCH_SUMMARY_MAX) || null) : undefined;
    const level = effectiveLevel(cur, this.#deps.getProactivity());
    const wasStale = cur.state === "stale";
    // Stale detection itself enters through this single event channel: it records the attention
    // and wakes the owner like any other `attention`, but it must MARK the watch stale rather
    // than let the ordinary "any event revives stale" rule flip it back to active.
    const markStale = kind === "attention" && raw.stale === true;

    // Any event proves the watcher is alive: revive stale → active and resolve the stale attention.
    const revive = (): void => {
      if (!wasStale || markStale) return;
      const open = cur.attentions.filter((a) => a.fingerprint === "stale");
      store.resolveWatchAttentions(id, "stale", now);
      for (const a of open) if (a.notifiedAt != null) this.#dismissAttention(cur, a.fingerprint);
    };

    if (kind === "liveness") {
      revive();
      store.updateWatch(id, {
        ...(wasStale ? { state: "active" as WatchState, staleAt: null } : {}),
        ...(summary ? { summary } : {}), ...(targets !== undefined ? { targets } : {}),
        ...(progress !== undefined ? { progress } : {}),
        lastEventAt: now, lastTickAt: now, updatedAt: now,
      });
      store.addWatchEvent(id, "liveness", null, summary, now, { sourceKey, quiet });
      if (level === "high" && cur.chatDigest && !quiet) {
        this.#queueDigestLine(id, "_tick", summary || progress || "还在运行", now);
        if (!this.#digestDue.has(id)) this.#digestDue.set(id, now + this.#digestMs);
      }
      return this.#emitWatch(id, { kind, summary: summary ?? progress ?? "" });
    }

    if (kind === "progress") {
      revive();
      store.updateWatch(id, {
        ...(wasStale ? { state: "active" as WatchState, staleAt: null } : {}),
        ...(summary ? { summary } : {}), ...(targets !== undefined ? { targets } : {}),
        ...(progress !== undefined ? { progress } : {}),
        lastEventAt: now, lastTickAt: now, updatedAt: now,
      });
      store.addWatchEvent(id, "progress", null, summary ?? progress ?? null, now, { sourceKey, quiet });
      if (!quiet && level !== "off" && level !== "low" && cur.chatDigest) {
        const changed = targets?.length ? targets.map((t) => t) : [];
        if (changed.length > 1) {
          for (const t of changed) {
            const line = `${t.label || t.id}${t.state ? ` · ${t.state}` : ""}${t.summary ? ` — ${t.summary}` : ""}`;
            this.#queueDigestLine(id, t.id, line, now);
          }
        } else {
          const target = changed[0] ?? null;
          const line = target
            ? `${target.label || target.id}${target.state ? ` · ${target.state}` : ""}${target.summary ? ` — ${target.summary}` : ""}`
            : (progress || summary || "有进度更新");
          this.#queueDigestLine(id, target?.id ?? "_main", line, now);
        }
        if (!this.#digestDue.has(id)) this.#digestDue.set(id, now + this.#digestMs);
      }
      return this.#emitWatch(id, { kind, summary: summary ?? progress ?? "" });
    }

    if (kind === "attention") {
      revive();
      const fpRaw = clampText(raw.fingerprint, 200);
      const text = summary || "需要处理";
      const round = raw.round !== undefined ? `:${String(raw.round).slice(0, 40)}` : "";
      const fingerprint = (fpRaw || createHash("sha1").update(text).digest("hex").slice(0, 12)) + round;
      const open = cur.attentions.some((a) => a.fingerprint === fingerprint && a.resolvedAt == null);
      if (open) return { watch: cur, deduped: true };
      const urgency = raw.urgency === "later" ? "later" : "now";
      store.addWatchAttention(id, fingerprint, text, now, urgency);
      store.addWatchEvent(id, "attention", fingerprint, text, now, { sourceKey, quiet });
      store.updateWatch(id, {
        ...(wasStale && !markStale ? { state: "active" as WatchState, staleAt: null } : {}),
        ...(markStale ? { state: "stale" as WatchState, staleAt: now } : {}),
        ...(targets !== undefined ? { targets } : {}),
        // Stale is the absence of a heartbeat: marking stale must not advance lastEventAt/lastTickAt.
        ...(markStale ? {} : { lastEventAt: now, lastTickAt: now }),
        updatedAt: now,
      });
      const next = store.getWatch(id)!;
      const attention = next.attentions.find((a) => a.fingerprint === fingerprint);
      if (attention) {
        if (quiet) {
          // `[quiet]` / `[SILENT]` protocol marker: state + panel only, never a push or wake-up.
        } else if (level === "off") {
          // off records state only; the pending row can be released when the level returns
          this.#enqueueAttention(next, attention, now, null, level);
          this.#deps.onAttention?.(next, attention);
        } else if (this.#canInterrupt(next, now) && this.#deps.isSessionBusy?.(next.ownerSessionId ?? "")) {
          this.#enqueueAttention(next, attention, now, null, level); // inbox / busy queue
          this.#deps.onAttention?.(next, attention);
        } else {
          this.#enqueueAttention(next, attention, now, null, level);
          this.#processOutbox(now);
          this.#deps.onAttention?.(next, attention);
        }
      }
      return this.#emitWatch(id, { kind, summary: text });
    }

    // terminal: one-time summary; resolves open attentions and writes the folded note.
    const doneSummary = summary ?? cur.summary ?? "完成";
    const resolved = cur.attentions;
    store.resolveWatchAttentions(id, null, now);
    for (const a of resolved) if (a.notifiedAt != null) this.#dismissAttention(cur, a.fingerprint);
    const result = { body: doneSummary, final: true, quiet };
    store.updateWatch(id, {
      state: "done", summary: doneSummary, stoppedAt: now, nextRunAt: null,
      resultBody: result.body, resultFinal: true, resultQuiet: quiet,
      ...(wasStale ? { staleAt: null } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(targets !== undefined ? { targets } : {}),
      lastEventAt: now, lastTickAt: now, updatedAt: now, snoozeUntil: null,
    });
    store.setWatchSensorStatus(id, "stopped", now);
    store.cancelWakeJobsForWatch(id, now);
    store.addWatchEvent(id, "terminal", null, doneSummary, now, { sourceKey, quiet, result });
    this.#digestDue.delete(id);
    store.clearDigestPending(id);
    const done = this.#emitWatch(id, { kind, summary: doneSummary }).watch;
    if (level !== "off") {
      const source = `terminal:${id}`;
      const payload = {
        kind: "terminal", text: terminalText(done), title: `监督完成：${done.title}`, body: doneSummary,
        quiet, result, watchId: id,
      };
      this.#deps.store.enqueueOutbox({
        sourceKey: source, sessionId: done.ownerSessionId, watchId: id, kind: "terminal",
        payload, deliverAt: now, createdAt: now,
      });
      this.#processOutbox(now);
    }
    this.#deps.onTerminal?.(done);
    this.#deps.onWatchEnded?.(done, "terminal");
    return { watch: done };
  }

  snooze(id: string, body: Record<string, unknown>): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    const now = this.#now();
    let until: number | null = null;
    if (body.until === null || body.clear === true) until = null;
    else if (typeof body.until === "number" && Number.isFinite(body.until)) until = body.until;
    else if (typeof body.minutes === "number" && Number.isFinite(body.minutes)) until = now + Math.max(1, Math.min(7 * 24 * 60, body.minutes)) * 60_000;
    else until = now + 60 * 60_000;
    if (until !== null && until <= now) throw Object.assign(new Error("snooze until must be in the future"), { field: "until" });
    store.updateWatch(id, { snoozeUntil: until, updatedAt: now });
    return this.#emitWatch(id).watch;
  }

  /** Permanently delete a watch row (v0.62.0: releases its hidden observer fork first). */
  remove(id: string): WatchView | null {
    const store = this.#deps.store;
    const existing = this.detail(id);
    if (!existing) return null;
    this.#digestDue.delete(id);
    store.clearDigestPending(id);
    store.cancelWakeJobsForWatch(id, this.#now());
    this.#deps.onWatchEnded?.(existing, "deleted");
    store.deleteWatch(id);
    this.#emitWatch(id);
    this.broadcastSnapshot();
    return existing;
  }

  stop(id: string): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    if (cur.state === "stopped") return cur;
    const now = this.#now();
    for (const a of cur.attentions) if (a.notifiedAt != null) this.#dismissAttention(cur, a.fingerprint);
    store.resolveWatchAttentions(id, null, now);
    store.updateWatch(id, { state: "stopped", stoppedAt: now, updatedAt: now, snoozeUntil: null, nextRunAt: null });
    store.setWatchSensorStatus(id, "stopped", now);
    store.cancelWakeJobsForWatch(id, now);
    this.#digestDue.delete(id);
    store.clearDigestPending(id);
    const stopped = this.#emitWatch(id).watch;
    this.#deps.onWatchEnded?.(stopped, "stopped");
    return stopped;
  }

  /** Pause: stop sensors/timers/patrol/wake but keep state and binding. */
  pause(id: string): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    if (isTerminalWatchState(cur.state)) return cur;
    const now = this.#now();
    store.updateWatch(id, { state: "paused", updatedAt: now, nextRunAt: null });
    store.setWatchSensorStatus(id, "paused", now);
    store.cancelWakeJobsForWatch(id, now);
    return this.#emitWatch(id).watch;
  }

  /** Resume: from current time, schedule an immediate check (or keep a still-future schedule). */
  resume(id: string): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    if (isTerminalWatchState(cur.state)) {
      throw Object.assign(new Error("cannot resume a terminal watch"), { field: "state" });
    }
    const now = this.#now();
    const staleOpen = cur.attentions.filter((a) => a.fingerprint === "stale");
    store.resolveWatchAttentions(id, "stale", now);
    for (const a of staleOpen) if (a.notifiedAt != null) this.#dismissAttention(cur, a.fingerprint);
    let state: WatchState = "active";
    let nextRunAt: number | null = now;
    if ((cur.dependsOn ?? []).length && !dependenciesSatisfied(store, cur.dependsOn!)) {
      const blocked = dependenciesBlocked(store, cur.dependsOn!);
      if (blocked && !cur.continueOnFailure) {
        state = "paused";
        nextRunAt = null;
      } else if (blocked && cur.continueOnFailure) {
        state = "active";
        nextRunAt = now;
      } else {
        state = "waiting";
        nextRunAt = null;
      }
    } else if (cur.mode === "scheduled" && cur.schedule) {
      const due = nextRunAtForSchedule(cur.schedule, now);
      nextRunAt = due;
    }
    store.updateWatch(id, {
      state, nextRunAt, updatedAt: now, staleAt: null,
      wakeNoInteraction: 0, wakePaused: false,
    });
    store.setWatchSensorStatus(id, "active", now);
    return this.#emitWatch(id).watch;
  }

  /** A real heartbeat (successful patrol look / sensor tick) revives a stale watch and clears
   * its stale attention instead of leaving it stuck in `stale` forever. */
  reviveStale(id: string, at: number = this.#now()): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    if (isTerminalWatchState(cur.state) || cur.state === "paused" || cur.state === "waiting") return cur;
    const staleOpen = cur.attentions.filter((a) => a.fingerprint === "stale");
    if (cur.state !== "stale" && !staleOpen.length) return cur;
    store.resolveWatchAttentions(id, "stale", at);
    for (const a of staleOpen) if (a.notifiedAt != null) this.#dismissAttention(cur, a.fingerprint);
    store.updateWatch(id, {
      ...(cur.state === "stale" ? { state: "active" as WatchState } : {}),
      staleAt: null, updatedAt: at,
    });
    return this.#emitWatch(id).watch;
  }

  /** Queue one immediate patrol run (route → runtime will pick it up). */
  patrolNow(id: string): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    if (isTerminalWatchState(cur.state)) return cur;
    if (cur.state === "waiting") return cur;
    if (cur.state === "paused") throw Object.assign(new Error("watch is paused; resume it first"), { field: "state" });
    const now = this.#now();
    store.updateWatch(id, { nextRunAt: now, updatedAt: now, sensorLive: "patrol_due" });
    return this.#emitWatch(id).watch;
  }

  /** Owner/API finish with an explicit v2 outcome. Writes audit result and cancels pending wakes. */
  finish(id: string, input: { outcome?: string; summary?: string; evidence?: string }): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    const outcome = String(input.outcome ?? "done");
    if (!["done", "closed_no_change", "failed"].includes(outcome)) {
      throw Object.assign(new Error("outcome must be done|closed_no_change|failed"), { field: "outcome" });
    }
    if (isTerminalWatchState(cur.state)) return cur; // idempotent: late finish is a no-op
    const now = this.#now();
    const summary = clampText(input.summary, WATCH_SUMMARY_MAX)
      || (outcome === "closed_no_change" ? "确认没有新发生，已结束关注" : outcome === "failed" ? "关注未能完成" : (cur.summary || "关注已完成"));
    const state = outcome as WatchState;
    for (const a of cur.attentions) if (a.notifiedAt != null) this.#dismissAttention(cur, a.fingerprint);
    store.resolveWatchAttentions(id, null, now);
    store.cancelWakeJobsForWatch(id, now);
    store.updateWatch(id, {
      state, summary, resultBody: summary, resultFinal: true,
      resultQuiet: outcome === "closed_no_change" || outcome === "failed",
      stoppedAt: now, snoozeUntil: null, nextRunAt: null, updatedAt: now,
    });
    store.setWatchSensorStatus(id, "stopped", now);
    store.addWatchEvent(id, "terminal", null, summary, now, {
      sourceKey: `finish:${id}:${outcome}`,
      quiet: outcome === "closed_no_change",
      result: { body: summary, final: true, quiet: outcome === "closed_no_change" },
    });
    store.addWatchRun({
      watchId: id, kind: "sensor", at: now, verdict: "terminal", decision: outcome,
      summary, runKey: `finish:${id}:${outcome}`,
      evidence: clampText(input.evidence, 2000) || null,
    });
    this.#digestDue.delete(id);
    store.clearDigestPending(id);
    if (outcome !== "done") {
      // closed_no_change / failed: panel + morning brief, never a surprise nighttime push.
      store.addMorningBrief({
        id: `finish:${id}:${now}`, watchId: id, title: `关注结束：${cur.title}`,
        body: `${outcome} — ${summary}`, at: now, kind: "watch_terminal",
      });
    } else {
      // done: reuse the normal terminal outbox/brief path, quiet unless urgency says otherwise.
      const payload = {
        kind: "terminal", text: terminalText({ ...cur, summary }), title: `监督完成：${cur.title}`,
        body: summary, quiet: false, watchId: id,
      };
      store.enqueueOutbox({
        sourceKey: `terminal:${id}`, sessionId: cur.ownerSessionId, watchId: id, kind: "terminal",
        payload, deliverAt: now, createdAt: now,
      });
      this.#processOutbox(now);
    }
    const out = this.#emitWatch(id).watch;
    this.#deps.onWatchEnded?.(out, "finished");
    return out;
  }

  resolveAttention(id: string, fingerprint: string | null): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    const now = this.#now();
    const targets = fingerprint !== null
      ? cur.attentions.filter((a) => a.fingerprint === fingerprint)
      : cur.attentions;
    for (const a of targets) if (a.notifiedAt != null) this.#dismissAttention(cur, a.fingerprint);
    store.resolveWatchAttentions(id, fingerprint, now);
    for (const a of targets) {
      store.addWatchEvent(id, "attention", a.fingerprint, `已解决：${a.summary}`, now, {});
    }
    store.updateWatch(id, { updatedAt: now });
    return this.#emitWatch(id).watch;
  }

  /** Acknowledge without resolving: stops escalation, keeps it in Needs attention. */
  ackAttention(id: string, fingerprint: string | null): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    const now = this.#now();
    store.markWatchAttentionAcked(id, fingerprint, now);
    store.updateWatch(id, { updatedAt: now });
    return this.#emitWatch(id).watch;
  }

  createReminder(body: Record<string, unknown>): { id: string } {
    const text = clampText(body.text, 500);
    if (!text) throw Object.assign(new Error("text is required"), { field: "text" });
    const now = this.#now();
    let deliverAt = now;
    if (typeof body.deliverAt === "number" && Number.isFinite(body.deliverAt)) deliverAt = body.deliverAt;
    else if (typeof body.deliverAt === "string") {
      const t = Date.parse(body.deliverAt);
      if (!Number.isFinite(t)) throw Object.assign(new Error("deliverAt must be epoch ms or ISO date"), { field: "deliverAt" });
      deliverAt = t;
    }
    const id = `r_${randomUUID().slice(0, 12)}`;
    const sourceKey = clampText(body.sourceKey, 200) || null;
    this.#deps.store.createReminder({
      id, text, deliverAt, sourceKey,
      ownerSessionId: clampText(body.ownerSessionId, 200) || null,
      createdAt: now,
    });
    this.broadcastSnapshot();
    return { id };
  }

  /** Housekeeping only: flush digests, promote stale/escalations, deliver outbox, due reminders. */
  tick(now: number = this.#now()): void {
    this.#recover();
    const store = this.#deps.store;
    const p = this.#deps.getProactivity();
    const quiet = quietHoursActive(now, p.quietHours);

    // 1) stale / watcher death detection (one attention, not silently swallowed)
    for (const w of store.listWatches()) {
      if (w.state !== "active") continue;
      const staleAfter = watchStaleAfterMs(w);
      const last = Math.max(w.lastEventAt ?? 0, w.lastTickAt ?? 0, w.lastLookAt ?? 0, w.createdAt);
      if (now - last <= staleAfter) continue;
      if (w.attentions.some((a) => a.fingerprint === "stale")) continue;
      const fp = "stale";
      const summary = `监督「${w.title}」超过 ${staleAfter < 1000 ? `${staleAfter} 毫秒` : `${Math.round(staleAfter / 1000)} 秒`}没有心跳`;
      // Single event channel: attention row + event + outbox + onAttention wake, with the same
      // fingerprint dedupe and wake policy/cooldown/budget as every other attention.
      this.emitEvent(w.id, { kind: "attention", fingerprint: fp, summary, urgency: "now", stale: true });
    }

    // 2) escalation: an unresolved, unacked attention older than escalateAfter escalates ONCE
    for (const w of store.listWatches()) {
      if (w.state !== "active" && w.state !== "stale") continue;
      const level = effectiveLevel(w, p);
      if (level === "off") continue;
      const escalateAfter = w.escalateAfterMs ?? envMs("HERMES_STUDIO_WATCH_ESCALATE_MS", ESCALATE_MS_DEFAULT);
      for (const a of w.attentions) {
        if (a.ackedAt != null || a.escalatedAt != null || a.resolvedAt != null) continue;
        if (now - a.since < escalateAfter) continue;
        store.markWatchAttentionEscalated(w.id, a.fingerprint, now);
        const source = `esc:${w.id}:${a.fingerprint}`;
        store.enqueueOutbox({
          sourceKey: source, sessionId: w.ownerSessionId, watchId: w.id, kind: "escalation",
          payload: {
            kind: "escalation", title: `仍未处理：${w.title}`, body: a.summary,
            activityId: `watch:${w.id}:${a.fingerprint}:escalated`, urgency: "now", watchId: w.id,
          },
          deliverAt: now, createdAt: now,
        });
        this.#recordChange(w.id, store.getWatch(w.id));
      }
    }

    // 3) progress digests: one watch per tick; quiet hours queue the pending lines for the window end
    if (!quiet) {
      for (const [watchId, due] of [...this.#digestDue]) {
        if (now < due) continue;
        const w = store.getWatch(watchId);
        if (!w || (w.state !== "active" && w.state !== "stale")) { this.#digestDue.delete(watchId); store.clearDigestPending(watchId); continue; }
        const level = effectiveLevel(w, p);
        if (level !== "default" && level !== "high") { this.#digestDue.delete(watchId); store.clearDigestPending(watchId); continue; }
        if (!w.chatDigest) { this.#digestDue.delete(watchId); store.clearDigestPending(watchId); continue; }
        const pending = store.listDigestPending(watchId);
        this.#digestDue.delete(watchId);
        store.clearDigestPending(watchId);
        if (!pending.length) continue;
        const text = digestLinesText(w.title, pending.map((x) => x.line));
        store.enqueueOutbox({
          sourceKey: `digest:${watchId}:${now}`, sessionId: w.ownerSessionId, watchId, kind: "digest",
          payload: { kind: "digest", text, title: "进度摘要", body: text, watchId },
          deliverAt: now, createdAt: now,
        });
        break; // one target per tick
      }
    }

    // 4) reminders due → outbox (overdue across multiple periods delivers ONCE: one row / source key)
    for (const r of store.dueReminders(now)) {
      const source = `reminder:${r.id}`;
      const existing = store.getOutboxBySource(source);
      if (existing) continue;
      store.enqueueOutbox({
        sourceKey: source, sessionId: r.ownerSessionId, watchId: null, kind: "reminder",
        payload: { kind: "reminder", text: reminderText(r), title: "提醒", body: r.text, reminderId: r.id },
        deliverAt: r.deliverAt, createdAt: now,
      });
    }

    // 5) outbox: quiet-deferred rows become due as soon as the quiet window is off (including
    //    when the operator disables quiet hours early); snoozed attentions keep their own delay.
    if (!quiet) {
      for (const row of store.listOutbox("pending")) {
        if (row.deliverAt <= now) continue;
        if (row.kind === "attention" && row.watchId) {
          const w = store.getWatch(row.watchId);
          if (w?.snoozeUntil && w.snoozeUntil > now) continue;
          // off keeps rows deferred: restoring the level is what releases them.
          if (effectiveLevel(w, p) === "off") continue;
        }
        store.requeueOutbox(row.id, now);
      }
    }
    // 6) outbox: one delivery per tick, gated by quiet / busy / presence
    this.#processOutbox(now);
  }

  #enqueueAttention(w: WatchView, a: WatchAttentionView, now: number, deliverAt: number | null, level: string): void {
    const store = this.#deps.store;
    const source = `attn:${w.id}:${a.fingerprint}`;
    const existing = store.getOutboxBySource(source);
    if (existing) {
      // Legacy row from a previous run may be pending after quiet/snooze: make it due when allowed.
      if (deliverAt !== null && existing.status === "pending" && existing.deliverAt > deliverAt) {
        store.requeueOutbox(existing.id, deliverAt);
      }
      return;
    }
    const urgency = a.urgency ?? "now";
    let due = deliverAt ?? now;
    if (due > now && deliverAt === null) due = now;
    if (w.snoozeUntil && w.snoozeUntil > now && (deliverAt === null || w.snoozeUntil > due)) due = w.snoozeUntil;
    store.enqueueOutbox({
      sourceKey: source, sessionId: w.ownerSessionId, watchId: w.id, kind: "attention",
      payload: {
        kind: "attention", activityId: `watch:${w.id}:${a.fingerprint}`,
        title: attentionTitle(w), body: a.summary, urgency, fingerprint: a.fingerprint, watchId: w.id,
        result: { body: a.summary, final: false, quiet: false },
      },
      deliverAt: due, createdAt: now,
    });
    if (level === "off" && deliverAt === null) {
      // off records state only; leave the row pending at a later time so restoring the level can send it
      const row = store.getOutboxBySource(source);
      if (row) store.requeueOutbox(row.id, now + 3_600_000);
    }
  }

  #processOutbox(now: number): void {
    this.#recover();
    const store = this.#deps.store;
    const proactivity = this.#deps.getProactivity();
    const quiet = quietHoursActive(now, proactivity.quietHours);
    const rows = store.claimOutbox(now, 10);
    for (const row of rows) {
      const p = row.payload as Record<string, unknown>;
      const kind = row.kind;
      // Quiet hours: queue (defer to window end), do not drop.
      if (quiet) {
        const wait = quietHoursRemaining(now, proactivity.quietHours) || 60_000;
        store.requeueOutbox(row.id, now + wait);
        continue;
      }
      // Busy check / inbox queue: don't interrupt an in-flight turn; keep the row pending.
      if (row.sessionId && this.#deps.isSessionBusy?.(row.sessionId)) {
        store.requeueOutbox(row.id, now + OUTBOX_BUSY_RETRY_MS);
        continue;
      }
      const w = row.watchId ? store.getWatch(row.watchId) : null;
      // Re-check states that changed while the row waited.
      if (kind === "attention" && w && isTerminalWatchState(w.state)) {
        store.markOutboxDelivered(row.id, now);
        store.finalizeOutbox(row.id, now);
        continue;
      }
      // Sole spokesperson: non-Now items go to panel/digest/morning brief, not an immediate push.
      const urgency = p.urgency === "later" ? "later" : "now";
      const activityId = String(p.activityId ?? (kind === "reminder" ? `reminder:${String(p.reminderId ?? row.id)}` : `watch:${row.watchId}:${String(p.fingerprint ?? row.id)}`));

      if (kind === "attention") {
        const fp = String(p.fingerprint ?? "");
        const watching = Boolean(w?.ownerSessionId && this.#deps.isWatching?.(w.ownerSessionId)) || Boolean(this.#deps.inCall?.());
        if (urgency === "later") {
          store.addMorningBrief({
            id: `attn:${row.id}`, watchId: row.watchId, title: String(p.title ?? "需要处理"),
            body: String(p.body ?? ""), at: now, kind: "watch_attention",
          });
          if (row.watchId && fp) store.markWatchAttentionNotified(row.watchId, fp, now);
          store.markOutboxDelivered(row.id, now);
          store.finalizeOutbox(row.id, now);
          continue;
        }
        if (!watching) {
          this.#deps.publishNotice?.({
            kind: "watch_attention", activityId, title: String(p.title ?? "需要处理"),
            body: String(p.body ?? ""), watchId: row.watchId ?? undefined,
            ownerSessionId: row.sessionId, urgency,
            result: (p.result as WatchNotice["result"]) ?? undefined,
          });
        }
        if (row.watchId && fp) store.markWatchAttentionNotified(row.watchId, fp, now);
        store.markOutboxDelivered(row.id, now);
        store.finalizeOutbox(row.id, now);
        continue;
      }

      if (kind === "escalation") {
        if (!w || isTerminalWatchState(w.state)) {
          store.markOutboxDelivered(row.id, now); store.finalizeOutbox(row.id, now); continue;
        }
        const watching = Boolean(w.ownerSessionId && this.#deps.isWatching?.(w.ownerSessionId)) || Boolean(this.#deps.inCall?.());
        if (!watching) {
          this.#deps.publishNotice?.({
            kind: "watch_attention", activityId, title: String(p.title ?? "仍未处理"),
            body: String(p.body ?? ""), watchId: row.watchId ?? undefined, ownerSessionId: row.sessionId,
            urgency: "now", result: (p.result as WatchNotice["result"]) ?? undefined,
          });
        }
        store.markOutboxDelivered(row.id, now);
        store.finalizeOutbox(row.id, now);
        continue;
      }

      // note-writing kinds: digest / terminal / reminder / result
      const text = String(p.text ?? p.body ?? "");
      const category = kind === "digest" ? "watch-digest" : kind === "terminal" ? "watch-terminal"
        : kind === "reminder" ? "watch-reminder" : "watch-result";
      let created = false;
      if (row.sessionId && store.getSession(row.sessionId)) {
        const before = row.kind === "digest" ? store.listDigestPending(row.watchId ?? "").length : 0;
        void before;
        const noteOut = store.appendNoteOnce(row.sessionId, { category, text, createdAt: now, fold: false }, row.sourceKey);
        created = noteOut.created;
        if (created) this.#deps.emit({ t: "message", message: noteOut.row });
      }
      if (kind === "terminal") {
        const quietResult = p.quiet === true;
        if (!quietResult) {
          this.#deps.publishNotice?.({
            kind: "watch_terminal", activityId: `watch:${row.watchId}:terminal`,
            title: String(p.title ?? "监督完成"), body: String(p.body ?? p.text ?? ""),
            watchId: row.watchId ?? undefined, ownerSessionId: row.sessionId,
            result: (p.result as WatchNotice["result"]) ?? { body: String(p.body ?? ""), final: true, quiet: false },
          });
        }
      } else if (kind === "reminder") {
        const watching = Boolean(row.sessionId && this.#deps.isWatching?.(row.sessionId)) || Boolean(this.#deps.inCall?.());
        if (!watching) {
          this.#deps.publishNotice?.({
            kind: "watch_reminder", activityId: `reminder:${String(p.reminderId ?? "")}`,
            title: "提醒", body: String(p.body ?? ""), ownerSessionId: row.sessionId,
            result: { body: String(p.body ?? ""), final: true, quiet: false },
          });
        }
        if (p.reminderId) store.markReminderDelivered(String(p.reminderId), now);
      } else if (kind === "digest") {
        store.addMorningBrief({
          id: `digest:${row.id}`, watchId: row.watchId, title: "进度摘要",
          body: String(p.body ?? text), at: now, kind: "watch_digest",
        });
      }
      store.markOutboxDelivered(row.id, now);
      store.finalizeOutbox(row.id, now);
    }
  }

  #queueDigestLine(watchId: string, targetId: string, line: string, at: number): void {
    const clipped = line.length > 240 ? `${line.slice(0, 239)}…` : line;
    this.#deps.store.setDigestPending(watchId, targetId, clipped, at);
    const existing = this.#deps.store.listDigestPending(watchId);
    if (existing.length > MAX_DIGEST_LINES) {
      // keep the 8 newest lines
      for (const old of existing.slice(0, existing.length - MAX_DIGEST_LINES)) {
        // table doesn't expose a single delete; overwrite by clearing would lose others, so just
        // cap in digestLinesText as a second wall.
        void old;
      }
    }
  }

  #emitWatch(id: string, signal?: { kind: string; summary: string }): WatchEmitResult {
    const watch = this.#emitAndGet(id);
    // New v2 watches are judged by the scheduled Patrol; the legacy reactive observer only keeps
    // serving external watches so it cannot double-judge or spend budget on every runtime tick.
    if (signal && (watch.mode ?? "external") === "external") {
      try { this.#deps.observerNotify?.(id, watch, signal.kind, signal.summary); } catch { /* observer is optional */ }
    }
    return { watch };
  }

  #emitAndGet(id: string): WatchView {
    const watch = this.#deps.store.getWatch(id)!;
    const cursor = this.#deps.store.appendWatchChange(id, "upsert", watch, this.#now());
    this.#deps.emit({ t: "watch", watch, cursor });
    return watch;
  }

  #recordChange(id: string, watch: WatchView | null): void {
    const cur = watch ?? this.#deps.store.getWatch(id);
    if (!cur) return;
    const cursor = this.#deps.store.appendWatchChange(id, "upsert", cur, this.#now());
    this.#deps.emit({ t: "watch", watch: cur, cursor });
  }

  #canInterrupt(w: WatchView, _now: number): boolean {
    // "Can we interrupt?" is the inverse of busy/watching: used to decide queue vs. notify.
    if (w.ownerSessionId && this.#deps.isWatching?.(w.ownerSessionId)) return false;
    if (this.#deps.inCall?.()) return false;
    return true;
  }

  #dismissAttention(w: WatchView, fingerprint: string): void {
    this.#deps.dismissNotice?.(`watch:${w.id}:${fingerprint}`);
  }
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

function boundedNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizePatrol(raw: unknown, mode: WatchMode): WatchPatrol | null {
  if (mode === "external" && raw === undefined) return null;
  if (raw === false) return { ...WATCH_PATROL_DEFAULT, enabled: false };
  const o = asRecord(raw);
  return {
    enabled: o.enabled !== false,
    intervalMs: boundedNum(o.intervalMs, WATCH_PATROL_DEFAULT.intervalMs, 50, 24 * 3_600_000),
    idleBackoffMs: boundedNum(o.idleBackoffMs, WATCH_PATROL_DEFAULT.idleBackoffMs, 50, 24 * 3_600_000),
    maxChecks: boundedNum(o.maxChecks, 0, 0, 100_000),
    noChangeAfterChecks: boundedNum(o.noChangeAfterChecks, 0, 0, 10_000),
  };
}

function sanitizeWakePolicy(raw: unknown, _mode: WatchMode): WatchWakePolicy {
  if (raw === false) return { ...WATCH_WAKE_DEFAULT, mode: "never" };
  if (raw === true) return { ...WATCH_WAKE_DEFAULT };
  const o = asRecord(raw);
  const mode = ["never", "attention", "terminal", "both"].includes(String(o.mode ?? ""))
    ? String(o.mode) as WatchWakePolicy["mode"] : WATCH_WAKE_DEFAULT.mode;
  return {
    mode,
    cooldownMs: boundedNum(o.cooldownMs, WATCH_WAKE_DEFAULT.cooldownMs, 0, 24 * 3_600_000),
    mergeWindowMs: boundedNum(o.mergeWindowMs, WATCH_WAKE_DEFAULT.mergeWindowMs, 0, 24 * 3_600_000),
    maxPerHour: boundedNum(o.maxPerHour, WATCH_WAKE_DEFAULT.maxPerHour, 0, 10_000),
    maxPerDay: boundedNum(o.maxPerDay, WATCH_WAKE_DEFAULT.maxPerDay, 0, 100_000),
  };
}

function sanitizeSensor(raw: unknown): WatchSensorPolicy | null {
  if (raw === undefined || raw === null) return null;
  const o = asRecord(raw);
  const out: WatchSensorPolicy = {};
  if (o.approvalAfterMs !== undefined) out.approvalAfterMs = boundedNum(o.approvalAfterMs, 60_000, 50, 24 * 3_600_000);
  if (o.stuckAfterMs !== undefined) out.stuckAfterMs = boundedNum(o.stuckAfterMs, 10 * 60_000, 50, 24 * 3_600_000);
  if (o.settleMs !== undefined) out.settleMs = boundedNum(o.settleMs, 300, 0, 60_000);
  if (o.cronOnSuccess === "terminal" || o.cronOnSuccess === "progress") out.cronOnSuccess = o.cronOnSuccess;
  return out;
}

function sanitizeDependsOn(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw.slice(0, 50)) {
    const s = clampText(v, 200);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

export function dependenciesSatisfied(store: Store, deps: string[]): boolean {
  return deps.every((id) => {
    const w = store.getWatch(id);
    return Boolean(w && (w.state === "done" || w.state === "closed_no_change"));
  });
}

export function dependenciesBlocked(store: Store, deps: string[]): boolean {
  return deps.some((id) => {
    const w = store.getWatch(id);
    return !w || w.state === "failed" || w.state === "stopped";
  });
}

function sanitizeTargets(raw: unknown, sessionId?: unknown): WatchTargetView[] {
  const out: WatchTargetView[] = [];
  const pushTarget = (item: unknown, defaultKind?: WatchTargetView["kind"]): void => {
    if (!item || typeof item !== "object") return;
    const o = item as Record<string, unknown>;
    const id = clampText(o.id, 120);
    if (!id) return;
    const kindRaw = clampText(o.kind, 20);
    const kind = (["session", "repo", "url", "cron", "custom"].includes(kindRaw) ? (kindRaw as WatchTargetView["kind"]) : defaultKind) ?? null;
    out.push({
      id, kind,
      label: clampText(o.label, 160) || null,
      state: clampText(o.state, 60) || null,
      summary: clampText(o.summary, 300) || null,
      updatedAt: typeof o.updatedAt === "number" && Number.isFinite(o.updatedAt) ? o.updatedAt : undefined,
    });
  };
  if (Array.isArray(raw)) for (const item of raw.slice(0, 50)) pushTarget(item);
  const sid = clampText(sessionId, 200);
  if (sid && !out.some((t) => t.id === sid)) out.unshift({ id: sid, kind: "session", label: null });
  return out;
}

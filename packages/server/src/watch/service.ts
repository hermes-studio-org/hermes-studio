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
} from "../../../shared/src/index.js";
import type { Store } from "../store/store.js";
import {
  attentionTitle, clampText, digestLinesText, effectiveLevel, eventIsQuiet, quietHoursActive,
  quietHoursRemaining, reminderText, terminalText, type QuietHours,
} from "./routing.js";

export const WATCH_EVENT_KINDS: WatchEventKind[] = ["liveness", "progress", "attention", "terminal"];
export const WATCH_SUMMARY_MAX = 800;
export const WATCH_TITLE_MAX = 200;
const DIGEST_MS_DEFAULT = 60_000;
const TICK_MS_DEFAULT = 5_000;
const ESCALATE_MS_DEFAULT = 30 * 60_000;
const STALE_MS_DEFAULT = 5 * 60_000;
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
      ...(this.#deps.getObserverView?.() ? { observer: this.#deps.getObserverView!() } : {}),
    };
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
    return { ...w, events: store.listWatchEvents(id, eventLimit) };
  }

  changesSince(seq: number): { cursor: number; changes: Array<{ seq: number; kind: string; watch: WatchView | null }> } {
    const list = this.#deps.store.watchChangesSince(seq);
    return { cursor: this.#deps.store.watchCursor(), changes: list.map((c) => ({ seq: c.seq, kind: c.kind, watch: c.watch })) };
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
    const watch = store.createWatch({
      id: `w_${randomUUID().slice(0, 12)}`,
      key,
      title,
      ownerSessionId,
      chatDigest: input.chatDigest === true,
      level,
      escalateAfterMs: numOrNull(input.escalateAfterMs),
      staleAfterMs: numOrNull(input.staleAfterMs),
      targets: sanitizeTargets(input.targets),
      createdAt: now,
      updatedAt: now,
    });
    this.#emitWatch(watch.id);
    return { watch: store.getWatch(watch.id)!, created: true };
  }

  patch(id: string, patch: Record<string, unknown>): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    const next: Parameters<Store["updateWatch"]>[1] = { updatedAt: this.#now() };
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
    if (patch.targets !== undefined) next.targets = sanitizeTargets(patch.targets);
    store.updateWatch(id, next);
    this.#emitWatch(id);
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
    if (cur.state === "done" || cur.state === "stopped") return { watch: cur, ignored: true };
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

    // Any event proves the watcher is alive: revive stale → active and resolve the stale attention.
    const revive = (): void => {
      if (!wasStale) return;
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
        ...(wasStale ? { state: "active" as WatchState, staleAt: null } : {}),
        ...(targets !== undefined ? { targets } : {}),
        lastEventAt: now, lastTickAt: now, updatedAt: now,
      });
      const next = store.getWatch(id)!;
      const attention = next.attentions.find((a) => a.fingerprint === fingerprint);
      if (attention) {
        if (quiet) {
          // `[quiet]` / `[SILENT]` protocol marker: state + panel only, never a push or wake-up.
        } else if (level === "off") {
          // off records state only; the pending row can be released when the level returns
          this.#enqueueAttention(next, attention, now, null, level);
        } else if (this.#canInterrupt(next, now) && this.#deps.isSessionBusy?.(next.ownerSessionId ?? "")) {
          this.#enqueueAttention(next, attention, now, null, level); // inbox / busy queue
        } else {
          this.#enqueueAttention(next, attention, now, null, level);
          this.#processOutbox(now);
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
      state: "done", summary: doneSummary,
      resultBody: result.body, resultFinal: true, resultQuiet: quiet,
      ...(wasStale ? { staleAt: null } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(targets !== undefined ? { targets } : {}),
      lastEventAt: now, lastTickAt: now, updatedAt: now, snoozeUntil: null,
    });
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

  stop(id: string): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    if (cur.state === "stopped") return cur;
    const now = this.#now();
    for (const a of cur.attentions) if (a.notifiedAt != null) this.#dismissAttention(cur, a.fingerprint);
    store.resolveWatchAttentions(id, null, now);
    store.updateWatch(id, { state: "stopped", stoppedAt: now, updatedAt: now, snoozeUntil: null });
    this.#digestDue.delete(id);
    store.clearDigestPending(id);
    return this.#emitWatch(id).watch;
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
      const staleAfter = w.staleAfterMs ?? envMs("HERMES_STUDIO_WATCH_STALE_MS", STALE_MS_DEFAULT);
      const last = w.lastEventAt ?? w.lastTickAt ?? w.createdAt;
      if (now - last <= staleAfter) continue;
      if (w.attentions.some((a) => a.fingerprint === "stale")) continue;
      const fp = "stale";
      const summary = `监督「${w.title}」超过 ${staleAfter < 1000 ? `${staleAfter} 毫秒` : `${Math.round(staleAfter / 1000)} 秒`}没有心跳`;
      store.updateWatch(w.id, { state: "stale", staleAt: now, updatedAt: now });
      store.addWatchAttention(w.id, fp, summary, now, "now");
      store.addWatchEvent(w.id, "attention", fp, summary, now, {});
      const next = store.getWatch(w.id)!;
      const a = next.attentions.find((x) => x.fingerprint === fp);
      const level = effectiveLevel(next, p);
      if (a && level !== "off") this.#enqueueAttention(next, a, now, null, level);
      this.#recordChange(w.id, next);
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
      if (kind === "attention" && w && (w.state === "done" || w.state === "stopped")) {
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
        if (!w || w.state === "done" || w.state === "stopped") {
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
    if (signal) {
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

function sanitizeTargets(raw: unknown): WatchTargetView[] {
  if (!Array.isArray(raw)) return [];
  const out: WatchTargetView[] = [];
  for (const item of raw.slice(0, 50)) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const id = clampText(o.id, 120);
    if (!id) continue;
    out.push({
      id,
      label: clampText(o.label, 160) || null,
      state: clampText(o.state, 60) || null,
      summary: clampText(o.summary, 300) || null,
      updatedAt: typeof o.updatedAt === "number" && Number.isFinite(o.updatedAt) ? o.updatedAt : undefined,
    });
  }
  return out;
}

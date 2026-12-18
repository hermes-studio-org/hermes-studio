// Watch service (issue #157 P1a): stores supervision objects, routes the four event classes,
// dedupes attentions, folds progress into a server-side chat note, and delivers explicit
// reminders. It owns NO scheduler: watchers/cron emit events over HTTP; this service only has a
// housekeeping tick (digest flush, quiet-hours release, due reminders) — it never wakes an agent.
import { createHash, randomUUID } from "node:crypto";
import type { ServerEvent, ProactivitySettings, WatchAttentionView, WatchEventKind, WatchTargetView, WatchView } from "../../../shared/src/index.js";
import type { Store } from "../store/store.js";
import {
  attentionTitle, clampText, digestText, quietHoursActive, reminderText, terminalText,
} from "./routing.js";

export const WATCH_EVENT_KINDS: WatchEventKind[] = ["liveness", "progress", "attention", "terminal"];
export const WATCH_SUMMARY_MAX = 800;
export const WATCH_TITLE_MAX = 200;
const DIGEST_MS_DEFAULT = 60_000;
const TICK_MS_DEFAULT = 5_000;

export interface WatchNotice {
  kind: "watch_attention" | "watch_reminder";
  activityId: string;
  title: string;
  body: string;
  watchId?: string;
  ownerSessionId?: string | null;
}

export interface WatchServiceDeps {
  store: Store;
  emit: (evt: ServerEvent) => void;
  getProactivity: () => ProactivitySettings;
  publishNotice?: (n: WatchNotice) => void;
  dismissNotice?: (activityId: string) => void;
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

  constructor(deps: WatchServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#digestMs = deps.digestMs ?? envMs("HERMES_STUDIO_WATCH_DIGEST_MS", DIGEST_MS_DEFAULT);
    this.#tickMs = deps.tickMs ?? envMs("HERMES_STUDIO_WATCH_TICK_MS", TICK_MS_DEFAULT);
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.tick(), this.#tickMs);
    this.#timer.unref?.();
  }

  close(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  snapshotEvent(): ServerEvent {
    const store = this.#deps.store;
    return { t: "watch-snapshot", watches: store.listWatches(), reminders: store.listReminders(30) };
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
    const watch = store.createWatch({
      id: `w_${randomUUID().slice(0, 12)}`,
      key,
      title,
      ownerSessionId,
      chatDigest: input.chatDigest === true,
      targets: sanitizeTargets(input.targets),
      createdAt: now,
      updatedAt: now,
    });
    this.#deps.emit({ t: "watch", watch });
    return { watch, created: true };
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
    if (patch.ownerSessionId !== undefined) {
      next.ownerSessionId = clampText(patch.ownerSessionId, 200) || null;
    }
    store.updateWatch(id, next);
    const watch = store.getWatch(id)!;
    this.#deps.emit({ t: "watch", watch });
    return watch;
  }

  emitEvent(id: string, raw: Record<string, unknown>): WatchEmitResult | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    const kind = String(raw.kind ?? "") as WatchEventKind;
    if (!WATCH_EVENT_KINDS.includes(kind)) {
      throw Object.assign(new Error(`unknown watch event kind: ${kind}`), { field: "kind" });
    }
    if (cur.state !== "active") return { watch: cur, ignored: true };
    const now = this.#now();
    const summary = clampText(raw.summary, WATCH_SUMMARY_MAX) || null;
    const targets = raw.targets !== undefined ? sanitizeTargets(raw.targets) : undefined;
    const progress = raw.progress !== undefined ? (clampText(raw.progress, WATCH_SUMMARY_MAX) || null) : undefined;

    if (kind === "liveness") {
      store.updateWatch(id, {
        ...(summary ? { summary } : {}), ...(targets !== undefined ? { targets } : {}),
        ...(progress !== undefined ? { progress } : {}),
        lastEventAt: now, updatedAt: now,
      });
      store.addWatchEvent(id, "liveness", null, summary, now);
      return this.#emitWatch(id);
    }

    if (kind === "progress") {
      store.updateWatch(id, {
        ...(summary ? { summary } : {}), ...(targets !== undefined ? { targets } : {}),
        ...(progress !== undefined ? { progress } : {}),
        lastEventAt: now, updatedAt: now,
      });
      store.addWatchEvent(id, "progress", null, summary ?? progress ?? null, now);
      const p = this.#deps.getProactivity();
      if (p.enabled && cur.chatDigest && !quietHoursActive(now, p.quietHours)) {
        if (!this.#digestDue.has(id)) this.#digestDue.set(id, now + this.#digestMs);
      } else if (quietHoursActive(now, p.quietHours)) {
        // Quiet hours drop progress digests; the next window carries the latest state.
        this.#digestDue.delete(id);
      }
      return this.#emitWatch(id);
    }

    if (kind === "attention") {
      const fpRaw = clampText(raw.fingerprint, 200);
      const text = summary || "需要处理";
      const fingerprint = fpRaw || createHash("sha1").update(text).digest("hex").slice(0, 12);
      const open = cur.attentions.some((a) => a.fingerprint === fingerprint && a.resolvedAt == null);
      if (open) return { watch: cur, deduped: true };
      store.addWatchAttention(id, fingerprint, text, now);
      store.addWatchEvent(id, "attention", fingerprint, text, now);
      store.updateWatch(id, {
        ...(targets !== undefined ? { targets } : {}),
        lastEventAt: now, updatedAt: now,
      });
      const next = store.getWatch(id)!;
      const attention = next.attentions.find((a) => a.fingerprint === fingerprint);
      if (attention) this.#maybeNotifyAttention(next, attention, now);
      return this.#emitWatch(id);
    }

    // terminal: one-time summary; resolves open attentions and writes the folded note.
    const doneSummary = summary ?? cur.summary ?? "完成";
    const resolved = cur.attentions;
    store.resolveWatchAttentions(id, null, now);
    for (const a of resolved) if (a.notifiedAt != null) this.#dismissAttention(cur, a.fingerprint);
    store.updateWatch(id, {
      state: "done", summary: doneSummary,
      ...(progress !== undefined ? { progress } : {}),
      ...(targets !== undefined ? { targets } : {}),
      lastEventAt: now, updatedAt: now, snoozeUntil: null,
    });
    store.addWatchEvent(id, "terminal", null, doneSummary, now);
    this.#digestDue.delete(id);
    const done = this.#emitWatch(id).watch;
    if (this.#deps.getProactivity().enabled) this.#writeNote(done.ownerSessionId, "watch-terminal", terminalText(done), now);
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
    return this.#emitWatch(id).watch;
  }

  resolveAttention(id: string, fingerprint: string | null): WatchView | null {
    const store = this.#deps.store;
    const cur = store.getWatch(id);
    if (!cur) return null;
    const now = this.#now();
    for (const a of cur.attentions) {
      if (fingerprint !== null && a.fingerprint !== fingerprint) continue;
      if (a.notifiedAt != null) this.#dismissAttention(cur, a.fingerprint);
    }
    store.resolveWatchAttentions(id, fingerprint, now);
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
    this.#deps.store.createReminder({
      id, text, deliverAt,
      ownerSessionId: clampText(body.ownerSessionId, 200) || null,
      createdAt: now,
    });
    this.broadcastSnapshot();
    return { id };
  }

  /** Housekeeping only: flush digests, release held attention/reminder deliveries. Never wakes
   *  an agent and never triggers a watcher. */
  tick(now: number = this.#now()): void {
    const store = this.#deps.store;
    const p = this.#deps.getProactivity();
    const quiet = quietHoursActive(now, p.quietHours);

    // 1) progress digests
    for (const [watchId, due] of [...this.#digestDue]) {
      if (!p.enabled || quiet) { this.#digestDue.delete(watchId); continue; }
      if (now < due) continue;
      this.#digestDue.delete(watchId);
      const w = store.getWatch(watchId);
      if (!w || w.state !== "active") continue;
      this.#writeNote(w.ownerSessionId, "watch-digest", digestText(w), now);
    }

    // 2) attention notifications held by quiet hours or snooze
    if (p.enabled && !quiet) {
      for (const w of store.listWatches()) {
        if (w.state !== "active" || !w.attentions.length) continue;
        if (w.snoozeUntil && w.snoozeUntil > now) continue;
        for (const a of w.attentions) {
          if (a.notifiedAt != null) continue;
          if (this.#notifyAttention(w, a, now)) {
            store.markWatchAttentionNotified(w.id, a.fingerprint, now);
          }
        }
      }
    }

    // 3) explicit reminders: never gated by proactivity.enabled; quiet hours defer, once.
    if (!quiet) {
      for (const r of store.dueReminders(now)) {
        if (r.ownerSessionId) this.#writeNote(r.ownerSessionId, "watch-reminder", reminderText(r), now);
        this.#deps.publishNotice?.({
          kind: "watch_reminder", activityId: `reminder:${r.id}`, title: "提醒", body: r.text,
          ownerSessionId: r.ownerSessionId,
        });
        store.markReminderDelivered(r.id, now);
        this.broadcastSnapshot();
      }
    }
  }

  #emitWatch(id: string): WatchEmitResult {
    const watch = this.#deps.store.getWatch(id)!;
    this.#deps.emit({ t: "watch", watch });
    return { watch };
  }

  #writeNote(sessionId: string | null | undefined, category: string, text: string, at: number): void {
    if (!sessionId) return;
    const store = this.#deps.store;
    if (!store.getSession(sessionId)) return;
    const row = store.appendNote(sessionId, { category, text, createdAt: at });
    this.#deps.emit({ t: "message", message: row });
  }

  #maybeNotifyAttention(w: WatchView, a: WatchAttentionView, now: number): void {
    const p = this.#deps.getProactivity();
    if (!p.enabled) return;
    if (quietHoursActive(now, p.quietHours)) return;
    if (w.snoozeUntil && w.snoozeUntil > now) return;
    if (w.state !== "active") return;
    if (this.#notifyAttention(w, a, now)) {
      this.#deps.store.markWatchAttentionNotified(w.id, a.fingerprint, now);
    }
  }

  #notifyAttention(w: WatchView, a: WatchAttentionView, _now: number): boolean {
    if (!this.#deps.publishNotice) return false;
    this.#deps.publishNotice({
      kind: "watch_attention",
      activityId: `watch:${w.id}:${a.fingerprint}`,
      title: attentionTitle(w),
      body: a.summary,
      watchId: w.id,
      ownerSessionId: w.ownerSessionId,
    });
    return true;
  }

  #dismissAttention(w: WatchView, fingerprint: string): void {
    this.#deps.dismissNotice?.(`watch:${w.id}:${fingerprint}`);
  }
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

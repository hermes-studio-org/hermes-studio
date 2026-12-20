// v0.62.0 Fork Patrol: one warm, hidden, read-only observer fork per watch.
//
// The first session-kind patrol forks the watched session through SessionManager (ACP
// `session/fork`) and persists the mapping (watchId ↔ observer session, forkedFrom, source seq/time)
// plus any read-only mode applied. Later patrols reuse that same warm session by sending another
// prompt, so the agent keeps the watched conversation (and its prefix cache) instead of starting a
// fresh scratch observer every look. If the target changes, the target/observer disappears, or the
// fork cannot be restored, the binding is released and re-forked. Backends that do not implement
// fork (or a mid-turn target that refuses it) transparently fall back to the v0.61 fresh scratch
// observer path, so patrol never breaks on a non-fork backend.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { BackendId, SessionInfo } from "../../../shared/src/index.js";
import type { Store } from "../store/store.js";
import type { ObserverInput, ObserverRunner } from "./observer.js";
import { buildObserverPrompt } from "./observer-prompt.js";

const READONLY_MODE = /read[-_ ]?only|readonly|plan/i;

export interface PatrolObserverManager {
  hasSession(id: string): boolean;
  resume(id: string, opts?: unknown): Promise<unknown>;
  awaitReady(id: string, timeoutMs?: number): Promise<unknown>;
  prompt(id: string, text: string, attachments: unknown[], opts?: unknown): Promise<unknown>;
  fork(id: string, opts?: { system?: boolean; title?: string }): Promise<Pick<SessionInfo, "id"> & { backend?: string }>;
  create(backend: BackendId, cwd: string, title?: string, opts?: { system?: boolean }): Promise<Pick<SessionInfo, "id">>;
  closeSession(id: string): Promise<void>;
  discardSession?(id: string): Promise<void>;
  isBusy(id: string): boolean;
  modesOf(id: string): { currentModeId?: string | null; availableModes?: Array<{ id: string; name?: string }> } | null;
  setMode(id: string, modeId: string): Promise<void>;
}

export interface PatrolObserverDeps {
  store: Store;
  sessions: PatrolObserverManager;
  observerBackend: () => BackendId;
  /** Root directory for fresh (non-fork) scratch observer sessions. */
  scratchRoot: () => string;
  readApiHint: () => string;
  log?: (line: string) => void;
  now?: () => number;
  modeWaitMs?: number;
  pollMs?: number;
}

interface Binding {
  sid: string;
  reused: boolean;
}

export class PatrolObserverSessions {
  #deps: PatrolObserverDeps;
  #now: () => number;
  #forkUnsupported = new Set<string>();

  constructor(deps: PatrolObserverDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
  }

  /** ObserverRunner entry point: fork/reuse for session-kind patrols, fresh fallback otherwise. */
  async run(input: ObserverInput, opts: { timeoutMs: number; signal: AbortSignal }): Promise<unknown> {
    const prompt = buildObserverPrompt(input, this.#deps.readApiHint());
    if (input.mode === "patrol") {
      const targetId = input.targetSessionId ?? this.#targetOf(input);
      if (targetId) {
        const out = await this.#tryForkLook(input, targetId, prompt, opts);
        if (out.done) return out.value;
      }
    }
    return this.#freshLook(input, prompt, opts);
  }

  /** Release a watch's observer fork (terminal/stopped/finished): close + purge it and drop metadata.
   *  Pause deliberately does not call this — a paused watch keeps its observer warm. */
  async release(watchId: string): Promise<void> {
    const store = this.#deps.store;
    const m = store.getWatchObserver(watchId);
    store.deleteWatchObserver(watchId);
    if (typeof store.deletePatrolCursors === "function") store.deletePatrolCursors(watchId);
    if (typeof store.deleteObserverNotes === "function") store.deleteObserverNotes(watchId);
    if (!m) return;
    this.#deps.log?.(`[watch-observer] releasing fork ${m.observerSessionId} for watch ${watchId}`);
    await this.#discardSession(m.observerSessionId, watchId);
  }

  #targetOf(input: ObserverInput): string | null {
    const targets = input.brief?.targets;
    if (!Array.isArray(targets)) return null;
    const hit = (targets as Array<{ id?: unknown; kind?: unknown }>).find(
      (t) => t && (t.kind === "session" || t.kind == null) && typeof t.id === "string",
    );
    return hit ? String(hit.id) : null;
  }

  /** A patrol look is cold when it must fork a target or resume a non-live observer session
   *  (first look, target change, mapping/session lost, or after a server restart). Those looks
   *  pay the backend's process-spawn cost before the prompt can run, so the caller gives them a
   *  larger allowance than the normal per-look budget; live warm looks keep the normal timeout. */
  needsColdStart(input: ObserverInput): boolean {
    if (input.mode !== "patrol") return false;
    const targetId = input.targetSessionId ?? this.#targetOf(input);
    // No session target means run() goes straight to #freshLook, which creates a brand new
    // observer session on every look. That spawn is just as cold as a first fork/resume, so it
    // needs the cold-start allowance too (otherwise the first look always hits the warm timeout).
    if (!targetId) return true;
    const store = this.#deps.store;
    const existing = store.getWatchObserver(input.watchId);
    if (!existing) return true;
    if (existing.forkedFrom !== targetId) return true;
    if (!store.getSession(existing.observerSessionId)) return true;
    try {
      if (!this.#deps.sessions.hasSession(existing.observerSessionId)) return true;
    } catch {
      return true;
    }
    return false;
  }

  async #tryForkLook(
    input: ObserverInput, targetId: string, prompt: string,
    opts: { timeoutMs: number; signal: AbortSignal },
  ): Promise<{ done: true; value: unknown } | { done: false }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const binding = await this.#ensureFork(input, targetId, opts);
      if (!binding) return { done: false };
      try {
        const value = await this.#promptAndRead(binding.sid, prompt, opts);
        this.#deps.store.updateWatchObserver(input.watchId, {
          lastUsedAt: this.#now(), updatedAt: this.#now(), lastError: null,
        });
        this.#deps.log?.(`[watch-observer] ${binding.reused ? "reused" : "forked"} warm observer ${binding.sid} for watch ${input.watchId}`);
        return { done: true, value };
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        // A dead/closed fork is recoverable: drop its binding and re-fork once. A timeout keeps
        // the warm fork (it is slow, not dead) and is reported as an observer error instead.
        const dead = /no such session|session not found|not ready|closed|torn|exited|disconnect|connection|EPIPE/i.test(msg);
        if (dead && attempt === 0) {
          this.#deps.log?.(`[watch-observer] observer ${binding.sid} looks dead (${msg}); re-forking`);
          await this.#releaseBinding(input.watchId, binding.sid, "dead");
          continue;
        }
        if (dead) {
          await this.#releaseBinding(input.watchId, binding.sid, "dead");
          return { done: false };
        }
        throw e;
      }
    }
    return { done: false };
  }

  async #ensureFork(
    input: ObserverInput, targetId: string, opts: { timeoutMs: number; signal: AbortSignal },
  ): Promise<Binding | null> {
    const store = this.#deps.store;
    const watchId = input.watchId;
    const now = this.#now();
    const existing = store.getWatchObserver(watchId);
    if (existing) {
      if (existing.forkedFrom !== targetId) {
        this.#deps.log?.(`[watch-observer] target changed for watch ${watchId} (${existing.forkedFrom} → ${targetId}); re-forking`);
        await this.#releaseBinding(watchId, existing.observerSessionId, "target-changed");
      } else {
        const row = store.getSession(existing.observerSessionId);
        if (!row) {
          store.deleteWatchObserver(watchId);
        } else {
          try {
            if (!this.#deps.sessions.hasSession(existing.observerSessionId)) {
              await this.#deps.sessions.resume(existing.observerSessionId);
            }
            await this.#deps.sessions.awaitReady(existing.observerSessionId, Math.min(opts.timeoutMs, 5000));
            const backend = ((row.backend as BackendId | undefined) ?? (existing.backend as BackendId | null) ?? this.#deps.observerBackend());
            const mode = await this.#applyReadOnly(existing.observerSessionId, backend);
            store.updateWatchObserver(watchId, {
              lastUsedAt: now, updatedAt: now, mode: mode ?? existing.mode, lastError: null,
            });
            return { sid: existing.observerSessionId, reused: true };
          } catch (e) {
            const msg = String((e as Error)?.message ?? e);
            this.#deps.log?.(`[watch-observer] warm observer ${existing.observerSessionId} could not be restored (${msg}); re-forking`);
            store.updateWatchObserver(watchId, { lastError: msg.slice(0, 300), updatedAt: now });
            await this.#releaseBinding(watchId, existing.observerSessionId, "restore-failed");
          }
        }
      }
    }
    const targetRow = store.getSession(targetId);
    if (!targetRow) {
      this.#deps.log?.(`[watch-observer] target ${targetId} does not exist; using fresh observer for watch ${watchId}`);
      return null;
    }
    const backend = String(targetRow.backend ?? "") as BackendId;
    if (this.#forkUnsupported.has(backend)) return null;
    const sourceSeq = store.maxSeq(targetId);
    let sourceAt: number | null = null;
    try {
      sourceAt = typeof store.lastActivityAt === "function" ? (store.lastActivityAt().get(targetId) ?? null) : null;
    } catch { sourceAt = null; }
    try {
      const info = await this.#deps.sessions.fork(targetId, {
        system: true,
        title: `Watch Observer · ${String(input.brief.title ?? "watch").slice(0, 120)}`,
      });
      const sid = String(info.id);
      const mode = await this.#applyReadOnly(sid, backend);
      store.upsertWatchObserver({
        watchId, observerSessionId: sid, forkedFrom: targetId,
        sourceSeq, sourceAt, createdAt: now, updatedAt: now, lastUsedAt: now,
        mode, backend, lastError: null,
      });
      this.#deps.log?.(`[watch-observer] forked target ${targetId} -> hidden readonly observer ${sid} (seq=${sourceSeq}${mode ? `, mode=${mode}` : ""})`);
      return { sid, reused: false };
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (/method not found|not supported|unsupported|does(n't| not) support|fork.*(not|un)available/i.test(msg)) {
        this.#forkUnsupported.add(backend);
        this.#deps.log?.(`[watch-observer] backend ${backend} has no fork support (${msg}); using fresh observer`);
      } else {
        this.#deps.log?.(`[watch-observer] fork of ${targetId} failed (${msg}); falling back to fresh observer`);
      }
      return null;
    }
  }

  /** Best-effort read-only/plan mode. If the agent advertises one, switch to it and verify the
   *  mode landed; otherwise keep the prompt-level read-only contract + the API's read-only token. */
  async #applyReadOnly(sid: string, backend: BackendId): Promise<string | null> {
    const sessions = this.#deps.sessions;
    const pick = (m: ReturnType<PatrolObserverManager["modesOf"]>) => {
      const modes = m?.availableModes ?? [];
      return modes.find((x) => READONLY_MODE.test(String(x.id)) || /只读|规划/.test(String(x.name ?? "")));
    };
    let modes = sessions.modesOf(sid);
    let wanted = pick(modes);
    const waitMs = this.#deps.modeWaitMs ?? 5000;
    // Hermes announces modes asynchronously during the handshake; once any mode list is present,
    // a missing read-only mode is a capability fact, not "still loading". Waiting 5 s there per
    // look just pushed a real observer turn past its 15 s budget. The mock advertises at once too.
    if (!wanted && backend !== "mock" && waitMs > 0 && !(modes?.availableModes?.length)) {
      const started = Date.now();
      while (Date.now() - started < waitMs) {
        await new Promise((r) => setTimeout(r, 200));
        modes = sessions.modesOf(sid);
        wanted = pick(modes);
        if (wanted) break;
      }
    }
    if (!wanted) {
      const cur = modes?.currentModeId ?? null;
      if (cur && READONLY_MODE.test(cur)) return cur;
      // No read-only/plan mode exists (Hermes advertises default/accept_edits/dont_ask). If the
      // fork inherited an auto-approving mode, step back to the ask-before-edits mode so the
      // observer cannot silently modify workspace files; prompt-level read-only + the readonly
      // API token remain the other lines of defence.
      const askFirst = (modes?.availableModes ?? []).find((m) => m.id === "default");
      if (askFirst && cur && /^(dont_ask|accept_edits|yolo|bypass)/i.test(cur)) {
        try {
          await sessions.setMode(sid, askFirst.id);
          this.#deps.log?.(`[watch-observer] ${sid} has no readonly mode; switched ${cur} -> ${askFirst.id} (ask before edits)`);
          return askFirst.id;
        } catch (e) {
          this.#deps.log?.(`[watch-observer] could not switch ${sid} from ${cur} to default: ${String((e as Error)?.message ?? e)}`);
        }
      }
      return null;
    }
    if (modes?.currentModeId === wanted.id) return wanted.id;
    try {
      await sessions.setMode(sid, wanted.id);
      return wanted.id;
    } catch (e) {
      this.#deps.log?.(`[watch-observer] could not switch ${sid} to mode ${wanted.id}: ${String((e as Error)?.message ?? e)}`);
      return modes?.currentModeId && READONLY_MODE.test(modes.currentModeId) ? modes.currentModeId : null;
    }
  }

  async #freshLook(
    input: ObserverInput, prompt: string, opts: { timeoutMs: number; signal: AbortSignal },
  ): Promise<unknown> {
    const backend = this.#deps.observerBackend();
    const scratch = path.join(this.#deps.scratchRoot(), `obs-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(scratch, { recursive: true });
    const created = await this.#deps.sessions.create(backend, scratch, "Watch Observer", { system: true });
    const sid = String(created.id);
    try {
      await this.#applyReadOnly(sid, backend);
      await this.#deps.sessions.awaitReady(sid, Math.min(opts.timeoutMs, 5000));
      return await this.#promptAndRead(sid, prompt, opts);
    } finally {
      void this.#deps.sessions.closeSession(sid).catch(() => undefined);
    }
  }

  async #promptAndRead(
    sid: string, prompt: string, opts: { timeoutMs: number; signal: AbortSignal },
  ): Promise<unknown> {
    const store = this.#deps.store;
    const before = store.messagesAfter(sid, 0, 500).reduce((m, r) => Math.max(m, r.seq), 0);
    await this.#deps.sessions.prompt(sid, prompt, []);
    const deadline = Date.now() + opts.timeoutMs;
    const pollMs = this.#deps.pollMs ?? 120;
    while (Date.now() < deadline && !opts.signal.aborted) {
      const rows = store.messagesAfter(sid, before, 200).filter((r) => r.kind === "agent");
      const last = rows.at(-1);
      if (last) {
        const payload = last.payload as { text?: unknown; content?: { text?: unknown } };
        const txt = typeof payload.text === "string"
          ? payload.text
          : typeof payload.content?.text === "string" ? payload.content.text : "";
        const m = txt.match(/\{[\s\S]*\}/);
        if (m) return m[0];
        // A non-JSON reply is a real (invalid) observer answer, not a timeout.
        if (!this.#deps.sessions.isBusy(sid)) return txt;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new Error(opts.signal.aborted ? "observer timeout" : "observer timeout");
  }

  async #releaseBinding(watchId: string, sid: string, why: string): Promise<void> {
    const m = this.#deps.store.getWatchObserver(watchId);
    this.#deps.store.deleteWatchObserver(watchId);
    if (!m || m.observerSessionId !== sid) {
      // Mapping moved on; still make sure the stale hidden fork is gone.
      await this.#discardSession(sid, watchId);
      return;
    }
    this.#deps.log?.(`[watch-observer] releasing fork ${sid} (${why}) for watch ${watchId}`);
    await this.#discardSession(sid, watchId);
  }

  async #discardSession(sid: string, watchId: string): Promise<void> {
    try {
      if (typeof this.#deps.sessions.discardSession === "function") {
        await this.#deps.sessions.discardSession(sid);
      } else if (this.#deps.sessions.hasSession(sid)) {
        await this.#deps.sessions.closeSession(sid);
      }
    } catch (e) {
      this.#deps.log?.(`[watch-observer] failed to release observer ${sid} for ${watchId}: ${String((e as Error)?.message ?? e)}`);
    }
  }
}

export const patrolObserverRunner = (pool: PatrolObserverSessions): ObserverRunner =>
  (input, opts) => pool.run(input, opts);

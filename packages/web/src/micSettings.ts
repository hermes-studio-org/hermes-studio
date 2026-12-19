// Unified microphone capture settings: the store half.
//
// Same persistence shape as theme.ts / callSettings.ts: the SERVER is the source of truth
// (shared across devices and tabs), mirrored into localStorage so the first frame has real
// values before /api/settings answers. Every voice entry reads getMicSettings() when it opens
// the microphone, so a change here applies to the next hold-to-talk / call utterance without
// rebuilding anything.
import { useSyncExternalStore } from "react";
import { MIC_DEFAULT, MIC_RANGE, normalizeMic, type MicSettings } from "./micCalibration";

const KEY = "hermes-studio.mic";

function loadLocal(): MicSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...MIC_DEFAULT };
    return normalizeMic(JSON.parse(raw));
  } catch {
    return { ...MIC_DEFAULT };
  }
}

let current: MicSettings = loadLocal();
const listeners = new Set<() => void>();

function setCurrent(next: MicSettings): void {
  current = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* private mode: the setting just does not survive a reload */
  }
  for (const fn of listeners) fn();
}

export function getMicSettings(): MicSettings {
  return current;
}

export function subscribeMicSettings(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Serialised writes: concurrent edits land in order, only the last one matters. */
let writeChain: Promise<void> = Promise.resolve();
let writeSeq = 0;

/** Apply now, persist to the server, report failure as a string (never throw). */
export async function patchMicSettings(patch: Partial<MicSettings>): Promise<string> {
  const seq = ++writeSeq;
  const next = normalizeMic({ ...current, ...patch });
  setCurrent(next);
  const previous = writeChain;
  let release!: () => void;
  writeChain = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    if (seq !== writeSeq) return "";
    const res = await fetch("/api/settings", {
      method: "PUT",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mic: next }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return data.error ?? `save failed (${res.status})`;
    }
    if (seq === writeSeq) adoptServerMic(((await res.json()) as { mic?: unknown }).mic);
    return "";
  } catch (e) {
    return String((e as Error)?.message ?? e);
  } finally {
    release();
  }
}

/** Adopt what the server says without pushing it back (used at boot / after login). */
export function adoptServerMic(raw: unknown): void {
  const next = normalizeMic(raw);
  if ((Object.keys(MIC_DEFAULT) as (keyof MicSettings)[]).every((k) => next[k] === current[k])) return;
  setCurrent(next);
}

/** Ask the server for the saved settings and adopt them. */
export async function loadServerMicSettings(): Promise<void> {
  try {
    const res = await fetch("/api/settings", { credentials: "same-origin" });
    if (!res.ok) return;
    const payload = (await res.json()) as { mic?: unknown };
    adoptServerMic(payload.mic);
  } catch {
    /* offline / not logged in: the cached values stand */
  }
}

export function useMicSettings(): [MicSettings, (patch: Partial<MicSettings>) => void] {
  const value = useSyncExternalStore(subscribeMicSettings, () => current);
  return [value, (patch) => void patchMicSettings(patch)];
}

export { MIC_DEFAULT, MIC_RANGE };
export type { MicSettings };

// The call's settings, as operator settings.
//
// Storage: the SERVER is the source of truth (shared with the settings page and across
// devices), mirrored into localStorage so the first frame of a call has real values
// instead of the defaults — the same dance theme.ts does.
//
// 2026-12-15: the call was reduced to two engines:
//   - `button` — 按键打断 (the chained ASR → agent → TTS call; the default);
//   - `live`   — 实时通话 (Qwen realtime end-to-end voice; click to connect).
// Retired: 关键词打断 + 唤醒词 and the 非字幕舞台视图 + 语音打断. Old stored rows carrying
// `voice` / `keyword` normalize to `button`; `wakePhrase` / `caption` keys are dropped.
import { useSyncExternalStore } from "react";

export type InterruptMode = "button" | "live";

export interface CallSettings {
  /** Which call engine the operator gets. A SWITCH ON THE CALL, one tap away. */
  interruptMode: InterruptMode;
  /** Legacy knobs kept in the stored shape for server compatibility; not shown in the panel. */
  bargeSensitivity: number;
  bargeMs: number;
  silenceMs: number;
  minChars: number;
  /** 字幕区里的小表情（默认开）：画面上方水平居中，跟字幕键同尺寸，是字幕视图里唯一持续活着的"它在回应"信号。 */
  captionFace: boolean;
  /** 字幕视图左上角的表情中文名，默认关。 */
  captionMoodLabel: boolean;
  /** 小表情相对字幕键的百分比。100 = 跟字幕键同大（最小）。 */
  captionFaceScale: number;
}

export const CALL_DEFAULT: CallSettings = {
  interruptMode: "button", bargeSensitivity: 60, bargeMs: 300, silenceMs: 1500, minChars: 3,
  captionFace: true,
  captionMoodLabel: false,
  captionFaceScale: 100,
};

/** The switch's ends, in the operator's words, LEFT → RIGHT. */
export const INTERRUPT_MODES: { id: InterruptMode; label: string; hint: string }[] = [
  { id: "button", label: "按键打断", hint: "级联通话：只认按钮，它说话的时候麦克风关着，不识别、不抢话——外放串音、环境吵的时候用它" },
  { id: "live", label: "实时通话", hint: "千问端到端实时语音：开口就说、随时打断，点一下直接接通，由它替你调度会话里的 agent" },
];

/** The NUMERIC knobs (slider ends live here). */
export type CallKnobKey = Exclude<keyof CallSettings, "interruptMode" | "captionFace" | "captionMoodLabel">;

/** The slider ends. The server validates against the same ranges (settings.ts CALL_RANGE). */
export const CALL_RANGE: Record<CallKnobKey, [number, number]> = {
  bargeSensitivity: [0, 100],
  bargeMs: [100, 1000],
  silenceMs: [400, 4000],
  minChars: [1, 20],
  captionFaceScale: [100, 500],
};

/** Legacy sensitivity → mic RMS floor (kept for the old barge unit checks). */
export function bargeFloorRms(sensitivity: number): number {
  const s = Math.min(100, Math.max(0, Number(sensitivity)));
  return 0.008 + 0.075 * Math.pow(1 - s / 100, 1.2);
}

export const ECHO = { aec: 0.55, raw: 1.4 } as const;
export const ECHO_RISE = 1.6;

export function isBargeEvidence(
  micRms: number,
  playRms: number,
  baseRms: number,
  sensitivity: number,
  aecOn: boolean,
): boolean {
  if (!(micRms > bargeFloorRms(sensitivity))) return false;
  if (!(playRms > 0.002)) return true;
  if (baseRms > 0.002) return micRms > baseRms * ECHO_RISE;
  return micRms > playRms * (aecOn ? ECHO.aec : ECHO.raw);
}

export const BARGE_GRACE_MS = 600;
export const BARGE_COOLDOWN_MS = 900;

const KEY = "hermes-studio.call";
const NUMERIC = Object.keys(CALL_RANGE) as CallKnobKey[];

function clamp(key: CallKnobKey, v: unknown): number {
  const [lo, hi] = CALL_RANGE[key];
  const n = Number(v);
  if (!Number.isFinite(n)) return CALL_DEFAULT[key];
  return Math.min(hi, Math.max(lo, n));
}

/** A settings object we can trust: unknown keys dropped, numbers clamped into range. */
export function normalizeCall(raw: unknown): CallSettings {
  const out = { ...CALL_DEFAULT };
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  const mode = r.interruptMode;
  if (mode === "button" || mode === "live") out.interruptMode = mode;
  // 语音打断 / 关键词打断 retired: old rows normalize to the default button call.
  for (const k of NUMERIC) if (k in r) out[k] = clamp(k, r[k]);
  if (typeof r.captionFace === "boolean") out.captionFace = r.captionFace;
  if (typeof r.captionMoodLabel === "boolean") out.captionMoodLabel = r.captionMoodLabel;
  return out;
}

function loadLocal(): CallSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Record<string, unknown> | null;
    return normalizeCall(raw);
  } catch {
    return { ...CALL_DEFAULT };
  }
}

let current: CallSettings = loadLocal();
const listeners = new Set<() => void>();

function setCurrent(next: CallSettings): void {
  current = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* private mode: the choice just does not survive a reload */
  }
  for (const fn of listeners) fn();
}

export function getCallSettings(): CallSettings {
  return current;
}

/** 串行化持久化写：并发编辑时只有最后一次真正落到服务端。 */
let writeChain: Promise<void> = Promise.resolve();
let writeSeq = 0;

/** Apply now, persist to the server, report a failure as a string (never throw). */
export async function patchCallSettings(patch: Partial<CallSettings>): Promise<string> {
  const seq = ++writeSeq;
  const next = normalizeCall({ ...current, ...patch });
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
      body: JSON.stringify({ call: next }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return data.error ?? `save failed (${res.status})`;
    }
    if (seq === writeSeq) adoptServerCall(((await res.json()) as { call?: unknown }).call);
    return "";
  } catch (e) {
    return String((e as Error)?.message ?? e);
  } finally {
    release();
  }
}

/** Adopt what the server says without pushing it back (used at boot / after login). */
export function adoptServerCall(raw: unknown): void {
  const next = normalizeCall(raw);
  if (Object.keys(CALL_DEFAULT).every((k) => next[k as keyof CallSettings] === current[k as keyof CallSettings])) return;
  setCurrent(next);
}

/** Ask the server for the saved settings and adopt them. */
export async function loadServerCallSettings(): Promise<void> {
  try {
    const res = await fetch("/api/settings", { credentials: "same-origin" });
    if (!res.ok) return;
    const payload = (await res.json()) as { call?: Record<string, unknown> };
    adoptServerCall(payload.call);
  } catch {
    /* offline / not logged in: the cached values stand */
  }
}

export function useCallSettings(): [CallSettings, (patch: Partial<CallSettings>) => void] {
  const value = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => current,
  );
  return [value, (patch) => void patchCallSettings(patch)];
}

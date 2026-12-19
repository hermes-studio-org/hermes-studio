// Unified microphone capture: device opening, runtime status and the shared processed stream.
//
// Every voice entry (dictation / hold-to-talk, the Button call, the Live call, the settings
// test recording) opens its microphone through `openMicStream`, so the unified settings and
// the fallback story live in one place. The runtime snapshot below is what the settings panel
// reads to show what ACTUALLY took effect (track.getSettings()), not just what was requested.
import { useSyncExternalStore } from "react";
import { dbfs, micAudioConstraints, micFallbackConstraints, pcmRms, type MicSettings } from "./micCalibration";

export interface MicActual {
  echoCancellation: boolean | null;
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
  deviceId: string;
  label: string;
  sampleRate: number | null;
  channelCount: number | null;
}

export interface MicRequested {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  deviceId: string;
  gain: number;
  gateDb: number;
  autoApplied: boolean;
}

export type MicFallback = "none" | "no-device" | "raw" | "bare";

export interface MicCaptureEntry {
  path: string;
  at: number;
  ok: boolean;
  error?: string;
  constraints: MediaTrackConstraints | null;
  requested: MicRequested;
  actual: MicActual | null;
  degraded: boolean;
  fallback: MicFallback;
  source: "web" | "native" | "browser-recognition";
  unsupported: string[];
}

const HISTORY_MAX = 30;
const history: MicCaptureEntry[] = [];
let current: MicCaptureEntry | null = null;
const listeners = new Set<() => void>();

function emit(next: MicCaptureEntry): void {
  current = next;
  history.push(next);
  if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);
  for (const fn of listeners) fn();
}

export function micRuntime(): MicCaptureEntry | null {
  return current;
}
export function micCaptureHistory(): MicCaptureEntry[] {
  return history.slice();
}
export function subscribeMicRuntime(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function useMicRuntime(): MicCaptureEntry | null {
  return useSyncExternalStore(subscribeMicRuntime, micRuntime, () => null);
}

/** Record a capture path that cannot honour the custom settings (browser SpeechRecognition
 *  opens its own microphone; the Android native recorder has no hardware toggles). Honest
 *  status instead of pretending the toggles did something there. */
export function notePassiveCapture(
  path: string,
  source: "native" | "browser-recognition",
  unsupported: string[],
  requested: MicRequested,
  actual: MicActual | null = null,
): void {
  emit({
    path,
    at: Date.now(),
    ok: true,
    constraints: null,
    requested,
    actual,
    degraded: source === "native",
    fallback: "none",
    source,
    unsupported,
  });
}

export function requestedOf(s: MicSettings, gain: number, gateDb: number, autoApplied: boolean): MicRequested {
  return {
    echoCancellation: s.echoCancellation,
    noiseSuppression: s.noiseSuppression,
    autoGainControl: s.autoGainControl,
    deviceId: s.deviceId,
    gain,
    gateDb,
    autoApplied,
  };
}

function actualOf(stream: MediaStream, degraded: boolean): MicActual {
  const track = stream.getAudioTracks()[0];
  const s = typeof track?.getSettings === "function" ? track.getSettings() : undefined;
  const bool = (k: "echoCancellation" | "noiseSuppression" | "autoGainControl"): boolean | null => {
    const v = (s as Record<string, unknown> | undefined)?.[k];
    if (typeof v === "boolean") return v;
    // A raw fallback attempt explicitly asked for all three off; if the platform does not
    // report them, saying "off" is the truthful reading of what we asked it to open.
    return degraded ? false : null;
  };
  return {
    echoCancellation: bool("echoCancellation"),
    noiseSuppression: bool("noiseSuppression"),
    autoGainControl: bool("autoGainControl"),
    deviceId: String((s as Record<string, unknown> | undefined)?.deviceId ?? ""),
    label: String(track?.label ?? ""),
    sampleRate: typeof s?.sampleRate === "number" ? s.sampleRate : null,
    channelCount: typeof s?.channelCount === "number" ? s.channelCount : null,
  };
}

export interface OpenedMic {
  stream: MediaStream;
  entry: MicCaptureEntry;
}

/** Open the microphone with the unified settings, degrading only when the platform refuses
 *  the preferred constraints (the Android WebView NotReadableError case). A refusal is never
 *  retried — that would only re-prompt. */
export async function openMicStream(
  settings: MicSettings,
  path: string,
  requested: MicRequested,
): Promise<OpenedMic> {
  if (typeof navigator.mediaDevices?.getUserMedia !== "function") {
    const entry: MicCaptureEntry = {
      path, at: Date.now(), ok: false, error: "getUserMedia 不可用（非安全源或浏览器不支持）",
      constraints: micAudioConstraints(settings), requested, actual: null, degraded: false,
      fallback: "none", source: "web", unsupported: [],
    };
    emit(entry);
    throw new Error("这个页面拿不到麦克风（需要 https 或 localhost）");
  }
  const preferred = micAudioConstraints(settings);
  const attempts: { constraints: MediaTrackConstraints; degraded: boolean; fallback: MicFallback }[] = [
    { constraints: preferred, degraded: false, fallback: "none" },
  ];
  if (settings.deviceId.trim()) {
    attempts.push({ constraints: micFallbackConstraints(settings, "no-device"), degraded: false, fallback: "no-device" });
  }
  attempts.push({ constraints: micFallbackConstraints(settings, "raw"), degraded: true, fallback: "raw" });
  attempts.push({ constraints: {}, degraded: true, fallback: "bare" });
  let last: unknown = null;
  for (let i = 0; i < attempts.length; i++) {
    const { constraints, degraded, fallback } = attempts[i];
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
      const actual = actualOf(stream, degraded);
      const entry: MicCaptureEntry = {
        path, at: Date.now(), ok: true, constraints, requested, actual,
        degraded, fallback, source: "web", unsupported: [],
      };
      if (i > 0) console.warn("[mic] opened with fallback constraints", constraints);
      emit(entry);
      return { stream, entry };
    } catch (e) {
      last = e;
      const name = (e as Error)?.name ?? "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        emit({
          path, at: Date.now(), ok: false, error: `${name}: ${(e as Error)?.message ?? ""}`.trim(),
          constraints, requested, actual: null, degraded: false, fallback: "none", source: "web", unsupported: [],
        });
        throw e;
      }
      if (name !== "OverconstrainedError") await new Promise((r) => setTimeout(r, 250));
    }
  }
  const msg = String((last as Error)?.message ?? last ?? "无法打开麦克风");
  emit({
    path, at: Date.now(), ok: false, error: msg, constraints: preferred, requested,
    actual: null, degraded: false, fallback: "none", source: "web", unsupported: [],
  });
  throw last instanceof Error ? last : new Error(msg);
}

export interface ProcessedStream {
  stream: MediaStream;
  ctx: AudioContext;
  close: () => void;
}

/** Build a MediaStream carrying the PROCESSED capture (gain + software gate), for paths
 *  that hand a stream to MediaRecorder (the batch/upload dictation path). The graph is
 *  source -> ScriptProcessor(process) -> MediaStreamDestination; a muted leg to
 *  ctx.destination keeps the processor pulled on browsers that require a sink. */
export function processedMediaStream(raw: MediaStream, processor: { process(input: Float32Array): Float32Array }): ProcessedStream {
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) throw new Error("this browser cannot process audio");
  const ctx = new Ctor();
  if (ctx.state === "suspended") void ctx.resume().catch(() => {});
  const src = ctx.createMediaStreamSource(raw);
  const proc = ctx.createScriptProcessor(2048, 1, 1);
  const dest = ctx.createMediaStreamDestination();
  const sink = ctx.createGain();
  sink.gain.value = 0;
  proc.onaudioprocess = (ev) => {
    const input = ev.inputBuffer.getChannelData(0);
    const out = processor.process(input);
    ev.outputBuffer.getChannelData(0).set(out);
  };
  src.connect(proc);
  proc.connect(dest);
  proc.connect(sink);
  sink.connect(ctx.destination);
  const close = (): void => {
    proc.onaudioprocess = null;
    try { proc.disconnect(); } catch { /* ignore */ }
    try { src.disconnect(); } catch { /* ignore */ }
    try { sink.disconnect(); } catch { /* ignore */ }
    try { dest.disconnect(); } catch { /* ignore */ }
    void ctx.close().catch(() => {});
  };
  return { stream: dest.stream, ctx, close };
}

/** One-line live level helpers for the test recorder (also unit-testable). */
export function frameLevel(input: Float32Array): { rms: number; db: number } {
  const rms = pcmRms(input);
  return { rms, db: dbfs(rms) };
}

// QA seam (matches window.__asDictation / __asFeed style): the browser sweep reads the capture
// history to prove which constraints each voice entry applied and what the device reported.
if (typeof window !== "undefined") {
  (window as unknown as {
    __micCapture?: {
      history: () => MicCaptureEntry[];
      status: () => MicCaptureEntry | null;
    };
  }).__micCapture = {
    history: micCaptureHistory,
    status: micRuntime,
  };
}

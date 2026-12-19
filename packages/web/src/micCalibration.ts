// Unified microphone capture settings: the pure half.
//
// One set of values (gain, browser processing toggles, device, software gate) is shared by
// every voice entry in Studio — hold-to-talk / dictation, the chained Button call and the
// realtime Live call. This file holds the math and the validation only (no DOM, no store),
// so the gate / calibration decisions can be unit-tested without an audio device.
//
// Design references (issue #158): Discord's "Automatically determine input sensitivity"
// (measure the room, put the threshold between noise and speech, let the operator override
// it) and WebRTC AGC2 (adaptive digital gain bounded by the noise floor, VAD-gated). The
// gate here is deliberately a simple energy gate with hysteresis + hold: it can reject
// background that is QUIETER than the speaker; it cannot separate a second voice at the
// same loudness (that needs noise suppression / voiceprint / a close mic).

export type MicToggle = "noiseSuppression" | "echoCancellation" | "autoGainControl";

export interface MicSettings {
  /** Software input gain applied to captured frames (1 = unchanged). */
  gain: number;
  noiseSuppression: boolean;
  echoCancellation: boolean;
  autoGainControl: boolean;
  /** "" = system default microphone. */
  deviceId: string;
  /** Optional adaptive gain / input threshold, calibrated from a test recording. */
  autoLevel: boolean;
  /** Manual input gate threshold in dBFS; -70 means effectively off. */
  gateDb: number;
  /** Calibration measurements (dBFS), persisted so every device uses the same result. */
  noiseFloorDb: number | null;
  speechDb: number | null;
  autoGateDb: number | null;
  autoGain: number | null;
}

export const MIC_GATE_OFF_DB = -70;
export const MIC_TARGET_SPEECH_DB = -18;

export const MIC_DEFAULT: MicSettings = {
  gain: 1,
  noiseSuppression: true,
  echoCancellation: true,
  autoGainControl: true,
  deviceId: "",
  autoLevel: false,
  gateDb: MIC_GATE_OFF_DB,
  noiseFloorDb: null,
  speechDb: null,
  autoGateDb: null,
  autoGain: null,
};

export const MIC_RANGE: { gain: [number, number]; gateDb: [number, number] } = {
  gain: [0.25, 3],
  gateDb: [MIC_GATE_OFF_DB, -20],
};

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const finite = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** A stored/remote payload is never trusted: unknown keys dropped, numbers clamped. */
export function normalizeMic(raw: unknown): MicSettings {
  const out: MicSettings = { ...MIC_DEFAULT };
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  const gain = finite(r.gain);
  if (gain !== null) out.gain = Math.round(clamp(gain, MIC_RANGE.gain[0], MIC_RANGE.gain[1]) * 100) / 100;
  const gate = finite(r.gateDb);
  if (gate !== null) out.gateDb = Math.round(clamp(gate, MIC_RANGE.gateDb[0], MIC_RANGE.gateDb[1]));
  for (const k of ["noiseSuppression", "echoCancellation", "autoGainControl", "autoLevel"] as const) {
    if (typeof r[k] === "boolean") out[k] = r[k] as boolean;
  }
  if (typeof r.deviceId === "string" && r.deviceId.length <= 200) out.deviceId = r.deviceId;
  const nullable = (v: unknown, lo: number, hi: number): number | null => {
    const n = finite(v);
    return n === null ? null : Math.round(clamp(n, lo, hi) * 10) / 10;
  };
  out.noiseFloorDb = nullable(r.noiseFloorDb, -100, 0);
  out.speechDb = nullable(r.speechDb, -100, 0);
  const ag = finite(r.autoGateDb);
  out.autoGateDb = ag === null ? null : Math.round(clamp(ag, MIC_RANGE.gateDb[0], MIC_RANGE.gateDb[1]));
  const again = finite(r.autoGain);
  out.autoGain = again === null ? null : Math.round(clamp(again, MIC_RANGE.gain[0], MIC_RANGE.gain[1]) * 100) / 100;
  return out;
}

export interface EffectiveMic {
  gain: number;
  gateDb: number;
  /** true when the adaptive calibration is switched on AND has values to use. */
  autoApplied: boolean;
  autoReady: boolean;
}

/** What the capture pipeline will ACTUALLY apply right now. */
export function effectiveMic(s: MicSettings): EffectiveMic {
  const autoReady = s.autoGateDb !== null && s.autoGain !== null;
  const autoApplied = s.autoLevel && autoReady;
  return {
    gain: autoApplied ? (s.autoGain as number) : s.gain,
    gateDb: autoApplied ? (s.autoGateDb as number) : s.gateDb,
    autoApplied,
    autoReady,
  };
}

/** Constraints handed to getUserMedia. The browser is allowed to ignore any of these; the
 *  caller reads track.getSettings() afterwards and reports what actually took effect. */
export function micAudioConstraints(s: MicSettings): MediaTrackConstraints {
  const c: MediaTrackConstraints = {
    channelCount: 1,
    echoCancellation: s.echoCancellation,
    noiseSuppression: s.noiseSuppression,
    autoGainControl: s.autoGainControl,
  };
  const id = s.deviceId.trim();
  if (id) c.deviceId = { exact: id };
  return c;
}

/** Deeper fallback used only when the preferred constraints fail to open the device at all. */
export function micFallbackConstraints(s: MicSettings, step: "no-device" | "raw"): MediaTrackConstraints {
  if (step === "no-device") {
    return micAudioConstraints({ ...s, deviceId: "" });
  }
  return { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false };
}

export function pcmRms(input: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
  return Math.sqrt(sum / Math.max(1, input.length));
}

export function dbfs(rms: number): number {
  return Math.max(-120, Math.min(0, 20 * Math.log10(Math.max(1e-6, rms))));
}

export function percentile(values: number[], p: number): number | null {
  const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!clean.length) return null;
  const idx = clamp((clean.length - 1) * p, 0, clean.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return clean[lo] + (clean[hi] - clean[lo]) * (idx - lo);
}

export interface MicCalibration {
  noiseFloorDb: number;
  speechDb: number;
  gateDb: number;
  gain: number;
  separationDb: number;
  reliable: boolean;
  note: string;
}

/** Put the gate between the measured room noise and the measured speech level, and nudge the
 *  digital gain so normal speech lands near MIC_TARGET_SPEECH_DB. If the two are too close the
 *  calibration says so instead of pretending a threshold can separate them. */
export function computeMicCalibration(noiseFloorDb: number, speechDb: number): MicCalibration {
  const noise = clamp(noiseFloorDb, -100, -1);
  const speech = clamp(Math.max(speechDb, noise + 0.5), -100, 0);
  const separation = speech - noise;
  const reliable = separation >= 10;
  let gate = noise + separation * 0.35;
  gate = Math.max(gate, noise + Math.min(2, separation * 0.2));
  gate = Math.min(gate, speech - Math.min(6, separation * 0.4));
  const gateDb = Math.round(clamp(gate, MIC_RANGE.gateDb[0], MIC_RANGE.gateDb[1]));
  const rawGain = Math.pow(10, (MIC_TARGET_SPEECH_DB - speech) / 20);
  const gain = Math.round(clamp(rawGain, MIC_RANGE.gain[0], MIC_RANGE.gain[1]) * 20) / 20;
  const note = !reliable
    ? `底噪与说话声只差 ${separation.toFixed(1)} dB，门限分不开；请靠近麦克风、降低环境噪音后重测`
    : "";
  return {
    noiseFloorDb: Math.round(noise * 10) / 10,
    speechDb: Math.round(speech * 10) / 10,
    gateDb,
    gain,
    separationDb: Math.round(separation * 10) / 10,
    reliable,
    note,
  };
}

/** Turn per-frame dBFS samples into a calibration decision. Quiet frames come from the
 *  opening window (the UI tells the operator to stay silent); speech frames are everything
 *  after it. */
export function calibrateFromDbFrames(noiseFrames: number[], speechFrames: number[]): MicCalibration | null {
  const noise = percentile(noiseFrames, 0.3);
  const speech = percentile(speechFrames, 0.85);
  if (noise === null || speech === null) return null;
  if (speech <= noise + 1) {
    // No speech above the room: report a failed calibration rather than a gate that eats everything.
    return {
      noiseFloorDb: Math.round(noise * 10) / 10,
      speechDb: Math.round(speech * 10) / 10,
      gateDb: MIC_DEFAULT.gateDb,
      gain: MIC_DEFAULT.gain,
      separationDb: Math.round((speech - noise) * 10) / 10,
      reliable: false,
      note: "没有检测到明显高于底噪的说话声；请正常说几句再重测",
    };
  }
  return computeMicCalibration(noise, speech);
}

export interface MicProcessorState {
  rawDb: number;
  outDb: number;
  gateOpen: boolean;
  gateActive: boolean;
  gain: number;
  gateDb: number;
  autoApplied: boolean;
}

/** Frame-by-frame software gain + energy gate. Samples are processed in place into
 *  `output` (allocated once) so the hot audio callback does not allocate. */
export class MicProcessor {
  private gain: number;
  private gateDb: number;
  private autoApplied: boolean;
  private gateOpen = true;
  private env = 1;
  private samples = 0;
  private lastOpenSample = -Infinity;
  private rawDb = -120;
  private outDb = -120;
  private out: Float32Array = new Float32Array(0);
  private readonly holdSamples: number;
  private readonly closeHysteresisDb = 4;
  private static readonly ATTACK = 0.6;
  private static readonly RELEASE = 0.25;

  constructor(settings: MicSettings, private readonly sampleRate = 48000) {
    const e = effectiveMic(settings);
    this.gain = e.gain;
    this.gateDb = e.gateDb;
    this.autoApplied = e.autoApplied;
    // 220 ms hold keeps word tails from being chopped when a syllable dips under the gate.
    this.holdSamples = Math.round(this.sampleRate * 0.22);
  }

  state(): MicProcessorState {
    return {
      rawDb: this.rawDb,
      outDb: this.outDb,
      gateOpen: this.gateOpen,
      gateActive: this.gateDb > MIC_GATE_OFF_DB + 0.5,
      gain: this.gain,
      gateDb: this.gateDb,
      autoApplied: this.autoApplied,
    };
  }

  /** Soft-knee safety limiter: transparent below 0.9, asymptotic to 0.98 above it. A loud
   *  source with gain 300% (or browser AGC already near full scale) must never hard-clip. */
  private static limit(v: number): number {
    const a = Math.abs(v);
    if (a <= 0.9) return v;
    const shaped = 0.9 + 0.08 * Math.tanh((a - 0.9) / 0.08);
    return v < 0 ? -shaped : shaped;
  }

  process(input: Float32Array): Float32Array {
    const n = input.length;
    if (this.out.length !== n) this.out = new Float32Array(n);
    const rawDb = dbfs(pcmRms(input));
    this.rawDb = rawDb;
    const gateActive = this.gateDb > MIC_GATE_OFF_DB + 0.5;
    if (!gateActive) {
      this.gateOpen = true;
    } else if (rawDb >= this.gateDb) {
      this.gateOpen = true;
      this.lastOpenSample = this.samples;
    } else if (rawDb < this.gateDb - this.closeHysteresisDb
      && this.samples - this.lastOpenSample > this.holdSamples) {
      this.gateOpen = false;
    }
    const target = gateActive && !this.gateOpen ? 0 : 1;
    const k = target > this.env ? MicProcessor.ATTACK : MicProcessor.RELEASE;
    this.env += (target - this.env) * k;
    if (target === 0 && this.env < 0.0005) this.env = 0;
    const mul = this.gain * this.env;
    for (let i = 0; i < n; i++) {
      this.out[i] = MicProcessor.limit(input[i] * mul);
    }
    this.samples += n;
    this.outDb = dbfs(pcmRms(this.out));
    return this.out;
  }
}

/** Format a dBFS number for the settings panel. */
export function fmtDb(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${Math.round(v)} dBFS`;
}

// Settings-page microphone test recording ("试录回听").
//
// Opens the microphone through the SAME unified path every voice entry uses, runs the frames
// through the same MicProcessor (gain + gate), records the processed 16 kHz mono PCM into a
// WAV so playback is exactly "what would be sent to recognition under the current settings",
// and measures the input level so the panel can show room noise vs speech and calibrate the
// adaptive threshold. No recording leaves the page.
import {
  MicProcessor, calibrateFromDbFrames, dbfs, effectiveMic, pcmRms,
  type MicCalibration, type MicSettings,
} from "./micCalibration";
import { openMicStream, requestedOf, type MicCaptureEntry } from "./micCapture";

export interface MicTestProgress {
  elapsedMs: number;
  totalMs: number;
  phase: "noise" | "speech";
  rawDb: number;
  outDb: number;
  gateOpen: boolean;
}

export interface MicTestResult {
  url: string;
  blob: Blob;
  durationMs: number;
  sampleRate: number;
  calibration: MicCalibration | null;
  peakDb: number;
  processedPeakDb: number;
  entry: MicCaptureEntry;
}

export interface MicTestOptions {
  totalMs?: number;
  noiseMs?: number;
  onProgress?: (p: MicTestProgress) => void;
  signal?: AbortSignal;
}

function encodeWavPcm16(chunks: Float32Array[], sampleRate: number): Blob {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const data = new ArrayBuffer(total * 2);
  const view = new DataView(data);
  let off = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const v = Math.max(-1, Math.min(1, chunk[i]));
      view.setInt16(off, Math.round(v * 32767), true);
      off += 2;
    }
  }
  const head = new ArrayBuffer(44);
  const v = new DataView(head);
  const writeStr = (o: number, s: string): void => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  writeStr(0, "RIFF"); v.setUint32(4, 36 + data.byteLength, true); writeStr(8, "WAVE");
  writeStr(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  writeStr(36, "data"); v.setUint32(40, data.byteLength, true);
  return new Blob([head, data], { type: "audio/wav" });
}

export async function runMicTest(settings: MicSettings, opts: MicTestOptions = {}): Promise<MicTestResult> {
  const totalMs = Math.max(1500, opts.totalMs ?? 5000);
  const noiseMs = Math.min(totalMs - 500, Math.max(300, opts.noiseMs ?? 1200));
  const eff = effectiveMic(settings);
  const opened = await openMicStream(settings, "mic-test", requestedOf(settings, eff.gain, eff.gateDb, eff.autoApplied));
  const stream = opened.stream;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error("这个浏览器没有 WebAudio，无法试录");
  }
  let ctx: AudioContext;
  try {
    ctx = new Ctor({ sampleRate: 16000 });
  } catch {
    ctx = new Ctor();
  }
  if (ctx.state === "suspended") {
    try { await ctx.resume(); } catch { /* checked below */ }
  }
  if (ctx.state !== "running") {
    stream.getTracks().forEach((t) => t.stop());
    void ctx.close().catch(() => {});
    throw new Error(`音频上下文没有启动（${ctx.state}）；点一下页面再试`);
  }
  const processor = new MicProcessor(settings, ctx.sampleRate);
  const src = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(2048, 1, 1);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  src.connect(proc);
  proc.connect(sink);
  sink.connect(ctx.destination);

  const chunks: Float32Array[] = [];
  const noiseFrames: number[] = [];
  const speechFrames: number[] = [];
  let rawPeak = -120;
  let outPeak = -120;
  let lastProgressAt = 0;

  const stop = await new Promise<() => void>((resolve, reject) => {
    let done = false;
    const startedAt = performance.now();
    const finish = (): void => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(() => {});
    };
    const onAbort = (): void => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      reject(new Error("已取消试录"));
    };
    opts.signal?.addEventListener("abort", onAbort);
    const timer = window.setTimeout(finish, totalMs);
    proc.onaudioprocess = (ev) => {
      if (done) return;
      const input = ev.inputBuffer.getChannelData(0);
      const elapsed = performance.now() - startedAt;
      const rawDb = dbfs(pcmRms(input));
      const processed = processor.process(input);
      chunks.push(new Float32Array(processed));
      if (ev.outputBuffer.numberOfChannels > 0) ev.outputBuffer.getChannelData(0).fill(0);
      if (rawDb > rawPeak) rawPeak = rawDb;
      const outDb = processor.state().outDb;
      if (outDb > outPeak) outPeak = outDb;
      if (elapsed < noiseMs) noiseFrames.push(rawDb);
      else speechFrames.push(rawDb);
      if (elapsed - lastProgressAt >= 60) {
        lastProgressAt = elapsed;
        const st = processor.state();
        opts.onProgress?.({
          elapsedMs: elapsed,
          totalMs,
          phase: elapsed < noiseMs ? "noise" : "speech",
          rawDb,
          outDb: st.outDb,
          gateOpen: st.gateOpen,
        });
      }
    };
  });
  void stop;
  proc.onaudioprocess = null;
  try { proc.disconnect(); } catch { /* ignore */ }
  try { src.disconnect(); } catch { /* ignore */ }
  try { sink.disconnect(); } catch { /* ignore */ }
  stream.getTracks().forEach((t) => t.stop());
  const sampleRate = ctx.sampleRate;
  void ctx.close().catch(() => {});

  const blob = encodeWavPcm16(chunks, sampleRate);
  const calibration = calibrateFromDbFrames(noiseFrames, speechFrames);
  return {
    url: URL.createObjectURL(blob),
    blob,
    durationMs: totalMs,
    sampleRate,
    calibration,
    peakDb: Math.round(rawPeak * 10) / 10,
    processedPeakDb: Math.round(outPeak * 10) / 10,
    entry: opened.entry,
  };
}

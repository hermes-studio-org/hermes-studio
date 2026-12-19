// Unit checks for the unified microphone settings math (issue #158).
// Pure logic only: constraints, effective values, software gate, calibration.
//   npx tsx scripts/qa/mic-calibration.mts
import {
  MIC_DEFAULT, MIC_GATE_OFF_DB, MicProcessor, calibrateFromDbFrames, computeMicCalibration,
  dbfs, effectiveMic, micAudioConstraints, normalizeMic, pcmRms, percentile,
} from "../../packages/web/src/micCalibration.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};
const near = (a: number, b: number, eps = 0.02) => Math.abs(a - b) <= eps;

// ---- normalize + defaults -------------------------------------------------
const d = normalizeMic(null);
check("defaults: gain 1, toggles on, manual gate off", d.gain === 1 && d.noiseSuppression && d.echoCancellation
  && d.autoGainControl && d.autoLevel === false && d.gateDb === MIC_GATE_OFF_DB);
const clamped = normalizeMic({ gain: 99, gateDb: -999, deviceId: "abc", autoGain: 0.01, bogus: 1 });
check("normalize clamps gain/gate/autoGain", clamped.gain === 3 && clamped.gateDb === MIC_GATE_OFF_DB
  && clamped.autoGain === 0.25 && clamped.deviceId === "abc" && !("bogus" in clamped));
const bad = normalizeMic({ gain: "nope", gateDb: null, noiseSuppression: "yes" });
check("normalize rejects wrong types and falls back", bad.gain === MIC_DEFAULT.gain
  && bad.gateDb === MIC_DEFAULT.gateDb && bad.noiseSuppression === true);

// ---- effective values -----------------------------------------------------
const manualEff = effectiveMic({ ...MIC_DEFAULT, gain: 1.5, gateDb: -45 });
check("manual effective uses manual gain/gate", manualEff.gain === 1.5 && manualEff.gateDb === -45 && !manualEff.autoApplied);
const uncalibrated = effectiveMic({ ...MIC_DEFAULT, autoLevel: true, gain: 1.5, gateDb: -45 });
check("auto on but uncalibrated falls back to manual", uncalibrated.gain === 1.5 && uncalibrated.gateDb === -45
  && !uncalibrated.autoApplied && !uncalibrated.autoReady);
const autoEff = effectiveMic({ ...MIC_DEFAULT, autoLevel: true, gain: 1.5, gateDb: -45, autoGain: 1.25, autoGateDb: -40 });
check("auto on with calibration overrides manual", autoEff.gain === 1.25 && autoEff.gateDb === -40 && autoEff.autoApplied);

// ---- constraints ----------------------------------------------------------
const c = micAudioConstraints({ ...MIC_DEFAULT, echoCancellation: false, noiseSuppression: false, autoGainControl: true, deviceId: "mic-42" });
check("constraints carry toggles + deviceId exact", c.echoCancellation === false && c.noiseSuppression === false
  && c.autoGainControl === true && (c.deviceId as { exact?: string })?.exact === "mic-42" && c.channelCount === 1);
const cDef = micAudioConstraints(MIC_DEFAULT);
check("default constraints omit deviceId", !("deviceId" in cDef));

// ---- dbfs / percentile ----------------------------------------------------
check("dbfs: 1.0 → 0 dB, 0.1 → -20 dB", near(dbfs(1), 0, 0.01) && near(dbfs(0.1), -20, 0.01));
check("dbfs clamps silence to -120", dbfs(0) === -120);
check("percentile interpolates", percentile([10, 20, 30, 40], 0.5) === 25 && percentile([], 0.5) === null);

// ---- software gain + gate -------------------------------------------------
const sine = (amp: number, n = 2048, freq = 300, rate = 48000) => {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return a;
};
const gainProc = new MicProcessor({ ...MIC_DEFAULT, gain: 2, gateDb: MIC_GATE_OFF_DB }, 48000);
const inGain = sine(0.1);
const outGain = gainProc.process(inGain);
check("gain 2x doubles amplitude", near(pcmRms(outGain), pcmRms(inGain) * 2, 0.005), `in=${pcmRms(inGain).toFixed(3)} out=${pcmRms(outGain).toFixed(3)}`);
check("processor reports raw/out dB and gate inactive", gainProc.state().gateActive === false
  && near(gainProc.state().rawDb, dbfs(pcmRms(inGain)), 0.1));

const gateProc = new MicProcessor({ ...MIC_DEFAULT, gain: 1, gateDb: -32 }, 48000);
const quiet = sine(0.002); // ~ -54 dBFS
for (let i = 0; i < 12; i++) gateProc.process(quiet);
check("quiet frames fall below gate after hold", gateProc.state().gateOpen === false && gateProc.state().gateActive === true);
const quietOut = gateProc.process(quiet);
check("gated quiet output is effectively silent", pcmRms(quietOut) < 0.0002, `out=${pcmRms(quietOut).toExponential(2)}`);
const loud = sine(0.2); // ~ -14 dBFS
const loudOut = gateProc.process(loud);
check("speech above gate opens immediately", gateProc.state().gateOpen === true && pcmRms(loudOut) > 0.05, `out=${pcmRms(loudOut).toFixed(3)}`);
const below = sine(0.02); // ~ -34 dBFS: below open threshold but inside hysteresis + hold
const holdOut = gateProc.process(below);
check("hysteresis/hold keeps open below threshold briefly", gateProc.state().gateOpen === true && pcmRms(holdOut) > 0.005);

const hotProc = new MicProcessor({ ...MIC_DEFAULT, gain: 3, gateDb: MIC_GATE_OFF_DB }, 48000);
const hotOut = hotProc.process(sine(0.8));
const hotPeak = hotOut.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
check("soft limiter prevents hard clipping at 300% gain", hotPeak > 0.94 && hotPeak < 0.99, hotPeak.toFixed(4));
const cleanProc = new MicProcessor({ ...MIC_DEFAULT, gain: 1, gateDb: MIC_GATE_OFF_DB }, 48000);
const cleanIn = sine(0.5);
const cleanOut = cleanProc.process(cleanIn);
check("soft limiter is transparent below 0.9", cleanOut.every((v, i) => Math.abs(v - cleanIn[i]) < 1e-6));

// ---- calibration ----------------------------------------------------------
const cal = computeMicCalibration(-58, -20);
check("calibration puts gate between noise and speech", cal.gateDb > -58 && cal.gateDb < -20 && cal.reliable === true);
check("calibration sets gain toward target -18 dBFS", near(cal.gain, 1.25, 0.06), `gain=${cal.gain}`);
const calLoud = computeMicCalibration(-50, -5);
check("loud speech gets gain reduced (bounded)", calLoud.gain < 1 && calLoud.gain >= 0.25, `gain=${calLoud.gain}`);
const calQuiet = computeMicCalibration(-70, -55);
check("quiet speech gets gain boosted (bounded ≤ 3)", calQuiet.gain > 1 && calQuiet.gain <= 3, `gain=${calQuiet.gain}`);
const calClose = computeMicCalibration(-40, -33);
check("close noise/speech flagged unreliable with a note", calClose.reliable === false && calClose.note.length > 0);
check("gate always sits above noise and below speech", calClose.gateDb >= -40 && calClose.gateDb <= -33);

const framesCal = calibrateFromDbFrames(Array(20).fill(-55), Array(20).fill(-18));
check("calibrateFromDbFrames produces a usable calibration", Boolean(framesCal) && framesCal!.reliable === true
  && framesCal!.gateDb > -55 && framesCal!.gateDb < -18);
const noSpeech = calibrateFromDbFrames(Array(20).fill(-55), Array(20).fill(-54));
check("calibrateFromDbFrames refuses when no speech above room", Boolean(noSpeech) && noSpeech!.reliable === false);
check("calibrateFromDbFrames empty speech frames → null", calibrateFromDbFrames([-50, -51], []) === null);

console.log(`\nmic-calibration: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

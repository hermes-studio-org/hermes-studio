// Unified「麦克风 / 收音」settings card (issue #158).
//
// One set of capture values shared by every voice entry — hold-to-talk / dictation, the
// Button call and the realtime Live call. Changing anything here saves immediately to the
// server (shared across devices) and applies to the next capture; the test recording runs
// through the exact same open + processing chain so what you hear back is what recognition
// would receive.
import { useCallback, useEffect, useRef, useState } from "react";
import { IconMic, IconRefresh, IconStop, IconVolume } from "./Icons";
import {
  MIC_GATE_OFF_DB, effectiveMic, fmtDb, type MicCalibration, type MicSettings,
} from "./micCalibration";
import { patchMicSettings, useMicSettings } from "./micSettings";
import { useMicRuntime } from "./micCapture";
import { runMicTest, type MicTestProgress } from "./micTest";

const PATH_LABEL: Record<string, string> = {
  "mic-test": "试录回听",
  dictation: "输入框听写",
  "cascade-call": "按键通话",
  "live-call": "实时通话",
};

function pathLabel(path: string): string {
  const [base, kind] = path.split(":");
  const name = PATH_LABEL[base] ?? base;
  if (!kind) return name;
  if (kind === "browser-recognition") return `${name}（浏览器原生识别）`;
  if (kind === "native") return `${name}（手机原生录音）`;
  return `${name}（${kind === "stream" ? "流式" : "批量上传"}）`;
}

function capLabel(value: boolean | null, requested: boolean, source: string): string {
  if (source === "browser-recognition") return "不生效（浏览器直接开麦）";
  if (source === "native") return "硬件不支持（无此开关）";
  if (value === null) return `设备未报告（已请求${requested ? "开启" : "关闭"}）`;
  if (value === requested) return requested ? "已生效" : "已关闭（生效）";
  return requested ? "未生效：设备回落为关" : "未生效：设备仍开启";
}

const pct = (db: number): number => Math.max(0, Math.min(100, ((db + 80) / 80) * 100));

export function MicSettingsCard() {
  const [mic] = useMicSettings();
  const runtime = useMicRuntime();
  const eff = effectiveMic(mic);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceMsg, setDeviceMsg] = useState("");
  const [err, setErr] = useState("");
  const [statusMsg, setStatusMsg] = useState("");
  const [busy, setBusy] = useState<"" | "test">("");
  const [progress, setProgress] = useState<MicTestProgress | null>(null);
  const [result, setResult] = useState<{
    url: string; peakDb: number; processedPeakDb: number; calibration: MicCalibration | null;
    sampleRate: number; durationMs: number;
  } | null>(null);
  const [playing, setPlaying] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const noticeTimer = useRef<number | null>(null);

  const flash = (msg: string): void => {
    setStatusMsg(msg);
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setStatusMsg(""), 2600);
  };

  const save = useCallback(async (p: Partial<MicSettings>, msg = "已保存"): Promise<void> => {
    setErr("");
    const e = await patchMicSettings(p);
    if (e) setErr(`保存失败：${e}`);
    else flash(msg);
  }, []);

  const refreshDevices = useCallback(async (announce = false): Promise<void> => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setDeviceMsg("此浏览器不支持枚举麦克风设备");
      return;
    }
    try {
      const list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
      setDevices(list);
      if (announce) flash(`已刷新：发现 ${list.length} 个麦克风`);
    } catch (e) {
      setDeviceMsg(`枚举设备失败：${String((e as Error)?.message ?? e)}`);
    }
  }, []);

  useEffect(() => {
    void refreshDevices();
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    const onChange = (): void => {
      void refreshDevices();
      setDeviceMsg("检测到麦克风设备变化（已插拔或系统默认设备改变），列表已刷新");
    };
    md.addEventListener("devicechange", onChange);
    return () => md.removeEventListener("devicechange", onChange);
  }, [refreshDevices]);

  useEffect(() => () => {
    abortRef.current?.abort();
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    audioRef.current?.pause();
    if (result?.url) URL.revokeObjectURL(result.url);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedMissing = Boolean(
    mic.deviceId && devices.length > 0 && !devices.some((d) => d.deviceId === mic.deviceId)
  );

  const playUrl = async (url: string): Promise<void> => {
    const a = audioRef.current ?? new Audio();
    audioRef.current = a;
    a.src = url;
    a.onplay = () => setPlaying(true);
    a.onended = () => setPlaying(false);
    a.onpause = () => setPlaying(false);
    try {
      await a.play();
    } catch {
      setPlaying(false);
      flash("浏览器阻止了自动回放，点「回放」试听");
    }
  };

  const startTest = async (): Promise<void> => {
    if (busy) return;
    setErr("");
    setStatusMsg("");
    setProgress(null);
    audioRef.current?.pause();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy("test");
    try {
      const res = await runMicTest(mic, {
        totalMs: 5000,
        noiseMs: 1200,
        onProgress: setProgress,
        signal: ctrl.signal,
      });
      if (result?.url) URL.revokeObjectURL(result.url);
      setResult({
        url: res.url,
        peakDb: res.peakDb,
        processedPeakDb: res.processedPeakDb,
        calibration: res.calibration,
        sampleRate: res.sampleRate,
        durationMs: res.durationMs,
      });
      setProgress({
        elapsedMs: res.durationMs, totalMs: res.durationMs, phase: "speech",
        rawDb: res.peakDb, outDb: res.processedPeakDb, gateOpen: true,
      });
      if (res.calibration?.reliable) {
        const saved = await patchMicSettings({
          noiseFloorDb: res.calibration.noiseFloorDb,
          speechDb: res.calibration.speechDb,
          autoGateDb: res.calibration.gateDb,
          autoGain: res.calibration.gain,
        });
        if (saved) setErr(`校准值保存失败：${saved}`);
      } else if (res.calibration?.note) {
        flash(`校准未生效：${res.calibration.note}`);
      }
      void refreshDevices();
      void playUrl(res.url);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (!/已取消/.test(msg)) setErr(`试录失败：${msg}`);
    } finally {
      abortRef.current = null;
      setBusy("");
    }
  };

  const cancelTest = (): void => {
    abortRef.current?.abort();
  };

  const clearCalibration = async (): Promise<void> => {
    await save({
      noiseFloorDb: null, speechDb: null, autoGateDb: null, autoGain: null,
    }, "已清除校准值");
  };

  const actual = runtime?.actual ?? null;
  const source = runtime?.source ?? "web";
  const activeCalibration = result?.calibration ?? null;
  const noiseDb = mic.noiseFloorDb ?? activeCalibration?.noiseFloorDb ?? null;
  const speechDb = mic.speechDb ?? activeCalibration?.speechDb ?? null;
  const liveDb = progress?.rawDb ?? null;
  const liveOutDb = progress?.outDb ?? null;
  const gateActive = eff.gateDb > MIC_GATE_OFF_DB + 0.5;
  const phaseHint = busy === "test"
    ? progress
      ? progress.phase === "noise"
        ? `第 1 段：保持安静，测环境底噪… ${(progress.elapsedMs / 1000).toFixed(1)} / 1.2 s`
        : `第 2 段：正常说几句话… ${(progress.elapsedMs / 1000).toFixed(1)} / 5.0 s`
      : "正在打开麦克风…"
    : "";

  return (
    <section className="set-card" id="set-mic" data-setgroup="voice">
      <h3>麦克风 / 收音（所有语音入口共用）</h3>
      <p className="set-hint">
        按住说话 / 输入框听写、按键通话、实时通话都走这一套设置；改动立即保存到服务端，手机和电脑共用，下一次开麦或录音时应用。
      </p>

      <div className="set-row">
        <label>麦克风设备</label>
        <div className="set-pair">
          <select
            className="set-select"
            data-mic="device"
            value={mic.deviceId}
            onChange={(e) => void save({ deviceId: e.target.value }, "已切换麦克风")}
          >
            <option value="">系统默认麦克风</option>
            {devices.map((d, i) => (
              <option key={d.deviceId || `dev-${i}`} value={d.deviceId}>
                {d.label || `麦克风 ${i + 1}`}
              </option>
            ))}
            {selectedMissing ? <option value={mic.deviceId}>已选择的设备（当前不可用）</option> : null}
          </select>
          <button
            type="button"
            className="set-mini"
            data-mic="refresh-devices"
            onClick={() => void refreshDevices(true)}
          >
            <IconRefresh size={11} /> 刷新设备
          </button>
        </div>
      </div>
      <p className="set-hint" data-mic="device-hint">
        {selectedMissing
          ? "已选择的麦克风不在当前设备列表（可能已断开）；收音会临时改用系统默认设备。"
          : devices.length > 0 && devices.every((d) => !d.label)
            ? "浏览器在授权前不显示设备名称；点下面「试录回听」并允许麦克风后即可看到名称。"
            : devices.length === 0
              ? "未发现麦克风设备（或尚未授权）；点「试录回听」会请求麦克风权限。"
              : `发现 ${devices.length} 个麦克风。`}
        {deviceMsg ? ` ${deviceMsg}` : ""}
      </p>
      {selectedMissing ? (
        <p className="set-hint" data-mic="device-notice" style={{ color: "var(--warn, #e0a44a)" }}>
          提示：选回可用设备或切到「系统默认麦克风」后，提示消失并恢复你选择的设备。
        </p>
      ) : null}

      <div className="set-row">
        <label>输入增益</label>
        <input
          type="range"
          data-mic="gain"
          min={25}
          max={300}
          step={5}
          value={Math.round((eff.autoApplied ? eff.gain : mic.gain) * 100)}
          disabled={eff.autoApplied}
          onChange={(e) => void save({ gain: Number(e.target.value) / 100 }, "已保存增益")}
        />
        <span className="set-hint" data-mic="gain-value">
          {Math.round((eff.autoApplied ? eff.gain : mic.gain) * 100)}%{eff.autoApplied ? "（自动校准）" : ""}
        </span>
      </div>

      <div className="set-row">
        <label>设备处理开关</label>
        <div className="set-mic-toggles">
          <label className="set-check">
            <input
              type="checkbox"
              data-mic="toggle-noise"
              checked={mic.noiseSuppression}
              onChange={(e) => void save({ noiseSuppression: e.target.checked })}
            />
            降噪
            <span className="set-hint" data-mic="actual-noise">
              {runtime ? capLabel(actual?.noiseSuppression ?? null, mic.noiseSuppression, source) : "尚未实测"}
            </span>
          </label>
          <label className="set-check">
            <input
              type="checkbox"
              data-mic="toggle-echo"
              checked={mic.echoCancellation}
              onChange={(e) => void save({ echoCancellation: e.target.checked })}
            />
            回声消除
            <span className="set-hint" data-mic="actual-echo">
              {runtime ? capLabel(actual?.echoCancellation ?? null, mic.echoCancellation, source) : "尚未实测"}
            </span>
          </label>
          <label className="set-check">
            <input
              type="checkbox"
              data-mic="toggle-agc"
              checked={mic.autoGainControl}
              onChange={(e) => void save({ autoGainControl: e.target.checked })}
            />
            自动增益（浏览器）
            <span className="set-hint" data-mic="actual-agc">
              {runtime ? capLabel(actual?.autoGainControl ?? null, mic.autoGainControl, source) : "尚未实测"}
            </span>
          </label>
        </div>
      </div>
      <p className="set-hint" data-mic="actual-summary">
        {runtime
          ? `最近一次收音（${pathLabel(runtime.path)}）：${
            runtime.fallback === "no-device"
              ? "所选麦克风不可用，已改用系统默认设备（处理开关仍按设置请求）"
              : runtime.degraded
                ? "已降级为原始麦克风（设备拒绝或忽略处理管线）"
                : "正常"
          }${actual?.label ? ` · 设备 ${actual.label}` : ""}${actual?.sampleRate ? ` · ${actual.sampleRate} Hz` : ""}`
          : "设备实际生效状态会在第一次开麦（试录或任一语音入口）后显示在这里 —— 以设备回报为准，不拿请求值冒充。"}
      </p>
      {runtime?.unsupported?.length ? (
        <p className="set-hint" data-mic="unsupported" style={{ color: "var(--warn, #e0a44a)" }}>
          {runtime.unsupported.join("；")}
        </p>
      ) : null}
      <p className="set-hint">
        以上开关请求浏览器的 WebRTC 前处理；如果设备不支持或忽略了请求，上面的「实际」一栏会如实写出，而不是显示已生效。
      </p>

      <div className="set-row">
        <label>自适应校准</label>
        <div className="set-pair">
          <label className="set-check">
            <input
              type="checkbox"
              data-mic="toggle-auto"
              checked={mic.autoLevel}
              onChange={(e) => void save({ autoLevel: e.target.checked }, e.target.checked ? "已开启自适应（先做一次试录校准）" : "已关闭自适应")}
            />
            自动校准（采样底噪 + 开头几句说话音量，自动定门限/增益）
          </label>
        </div>
      </div>
      <p className="set-hint" data-mic="auto-status">
        {mic.autoGateDb !== null && mic.autoGain !== null
          ? mic.autoLevel
            ? `自适应生效中：门限 ${fmtDb(mic.autoGateDb)} · 增益 ${Math.round(mic.autoGain * 100)}%`
            : `已校准但未启用：门限 ${fmtDb(mic.autoGateDb)} · 增益 ${Math.round(mic.autoGain * 100)}%（勾选上面的开关启用）`
          : mic.autoLevel
            ? "自动校准已开启但还没有校准值：先做一次试录回听（前 1.2 秒保持安静，之后正常说几句话）。"
            : "未开启：使用下面手动输入增益与门限。"}
        {eff.autoApplied ? (
          <>
            {" "}
            <button
              type="button"
              className="set-mini"
              data-mic="manual-override"
              onClick={() => void save({ gain: eff.gain, gateDb: eff.gateDb, autoLevel: false }, "已手动覆盖自动校准值")}
            >
              手动覆盖
            </button>
          </>
        ) : null}
      </p>

      <div className="set-row">
        <label>输入门限</label>
        <input
          type="range"
          data-mic="gate"
          min={-70}
          max={-20}
          step={1}
          value={eff.autoApplied ? eff.gateDb : mic.gateDb}
          disabled={eff.autoApplied}
          onChange={(e) => void save({ gateDb: Number(e.target.value) }, "已保存门限")}
        />
        <span className="set-hint" data-mic="gate-value">
          {eff.gateDb <= MIC_GATE_OFF_DB + 0.5 ? "关（-70 dBFS）" : fmtDb(eff.gateDb)}
          {eff.autoApplied ? "（自动校准）" : ""}
        </span>
      </div>
      <p className="set-hint">
        门限是软件输入门：低于门限的帧被静音，高于门限的帧正常送给识别。手动可随时拖动滑块改回；门限拉到最左（-70 dBFS）等于关闭。
      </p>

      <div className="set-row">
        <label>试录回听</label>
        <div className="set-pair">
          <button
            type="button"
            className="set-mini"
            data-mic="test"
            onClick={() => void startTest()}
            disabled={busy === "test"}
          >
            <IconMic size={12} /> {busy === "test" ? "试录中…" : "试录 5 秒（前 1.2 秒安静）"}
          </button>
          {busy === "test" ? (
            <button type="button" className="set-mini" data-mic="cancel-test" onClick={cancelTest}>
              <IconStop size={11} /> 取消
            </button>
          ) : null}
          <button
            type="button"
            className="set-mini"
            data-mic="play"
            disabled={!result || busy === "test"}
            onClick={() => { if (result) void playUrl(result.url); }}
          >
            <IconVolume size={12} /> {playing ? "回放中…" : "回放"}
          </button>
          <button
            type="button"
            className="set-mini"
            data-mic="clear-calibration"
            disabled={mic.noiseFloorDb === null && mic.speechDb === null && mic.autoGateDb === null && mic.autoGain === null}
            onClick={() => void clearCalibration()}
          >
            清除校准
          </button>
        </div>
      </div>
      <p className="set-hint" data-mic="test-status">
        {busy === "test"
          ? phaseHint || "试录中…"
          : result
            ? `上次试录：${(result.durationMs / 1000).toFixed(1)} 秒 · ${result.sampleRate} Hz 单声道 · 原始峰值 ${fmtDb(result.peakDb)} · 处理后峰值 ${fmtDb(result.processedPeakDb)}`
            : "点「试录 5 秒」：前 1.2 秒保持安静（测环境底噪），之后正常说几句话；结束后按当前处理链路回放，并自动保存校准值。"}
      </p>
      <p className="set-hint">
        回放的是「当前设置下实际送去识别的声音」：同样的设备约束、软件增益与门限，16 kHz 单声道 PCM，不是原始麦克风干声。
      </p>

      <div className="mic-meter" id="mic-meter" data-mic="meter">
        <div className="mic-meter-track">
          <div
            className="mic-meter-live"
            data-mic="live-level"
            style={{ width: `${liveDb === null ? 0 : pct(liveDb)}%` }}
          />
          {noiseDb !== null ? (
            <span
              className="mic-meter-mark noise"
              data-marker="noise"
              style={{ left: `${pct(noiseDb)}%` }}
              title={`底噪 ${fmtDb(noiseDb)}`}
            />
          ) : null}
          {gateActive ? (
            <span
              className="mic-meter-mark gate"
              data-marker="gate"
              style={{ left: `${pct(eff.gateDb)}%` }}
              title={`门限 ${fmtDb(eff.gateDb)}`}
            />
          ) : null}
          {speechDb !== null ? (
            <span
              className="mic-meter-mark speech"
              data-marker="speech"
              style={{ left: `${pct(speechDb)}%` }}
              title={`说话 ${fmtDb(speechDb)}`}
            />
          ) : null}
        </div>
        <div className="mic-meter-scale" aria-hidden="true">
          <span>-80</span><span>-60</span><span>-40</span><span>-20</span><span>0 dBFS</span>
        </div>
        <p className="set-hint" data-mic="readout">
          实时输入：{fmtDb(liveDb)}
          {liveOutDb !== null ? ` · 处理后：${fmtDb(liveOutDb)}${progress?.gateOpen === false ? "（门限已关）" : ""}` : ""}
          {" · "}底噪：{fmtDb(noiseDb)}
          {" · "}说话：{fmtDb(speechDb)}
          {" · "}门限：{gateActive ? fmtDb(eff.gateDb) : "关"}
        </p>
      </div>

      {activeCalibration ? (
        <p className="set-hint" data-mic="calibration-result">
          校准结果：底噪 {fmtDb(activeCalibration.noiseFloorDb)} · 说话 {fmtDb(activeCalibration.speechDb)} · 分离 {activeCalibration.separationDb.toFixed(1)} dB
          {" → "}门限 {fmtDb(activeCalibration.gateDb)} · 增益 {Math.round(activeCalibration.gain * 100)}%
          {activeCalibration.note ? `。${activeCalibration.note}` : ""}
        </p>
      ) : null}

      <p className="set-hint" data-mic="boundary">
        <b>诚实边界：</b>增益与门限只能挡住比说话者更安静的背景声（空调、风扇、远处人声）。与说话者同等音量的旁人说话、电视或外放，
        靠降噪 / 声纹 / 近讲麦克风或硬件处理，这个面板不承诺全部解决；多人同处一室时请靠近麦克风说话，或改用按住说话 / 按键通话（它说话时麦克风关闭）。
      </p>

      {err ? <p className="set-hint" data-mic="error" style={{ color: "var(--err, #e5534b)" }}>{err}</p> : null}
      {statusMsg ? <p className="set-hint" data-mic="status">{statusMsg}</p> : null}
    </section>
  );
}

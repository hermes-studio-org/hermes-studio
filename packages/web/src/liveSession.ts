// 千问 realtime 语音通话的前端传输层（浏览器直连厂商 WS，与 Hermes 官方 Desktop 的 WS live 引擎同构）。
//
// server (`POST /api/call/live/session`) 只负责铸临时 key + 拼 session.update；这里负责：
//   · 拿 grant → 连 `wss://.../api-ws/v1/realtime?model=…&api_key=…` → 发 session.update；
//   · 采麦（16 kHz PCM16 base64 → input_audio_buffer.append）与播报（24 kHz PCM16 → WebAudio 队列）；
//   · 事件解析（用户转写 / 模型转写 / 语音 delta / function call 结算 / 打断 flush）；
//   · 把 Studio 会话的回复包成 `<system>…</system>` 消息让前台模型逐字念出来（ElevenLabs 同款套路）。
import { resampleToPcm16 } from "./voice";
import type { TusMood } from "./tusMood";
import { effectiveMic, MicProcessor } from "./micCalibration";
import { getMicSettings } from "./micSettings";
import { openMicStream, requestedOf } from "./micCapture";

export type LivePhase = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";

export interface LiveGrant {
  url: string;
  token: string;
  model: string;
  voice: string;
  session: Record<string, unknown>;
}

export interface LiveHandlers {
  onPhase(phase: LivePhase): void;
  /** 用户这一句的现场转写（delta/final） */
  onUserText(text: string, final: boolean, info?: { item?: string }): void;
  /** 模型当前这一轮说出来的文字（delta/final）；relayed = 这轮是在念 Hermes 给的结果（不是它自己的话） */
  onAssistantText(text: string, final: boolean, info?: { item?: string; relayed?: boolean }): void;
  /** 语音被打断：item 这一行用户只听到了 heard 这些字 */
  onAssistantCut?(item: string, heard: string): void;
  /** 开始念一段 Hermes 的回答：这一段的句首标记声明了哪个表情（#147）。
   *  在 response.created 时触发 —— 音频紧跟着就开始播，和「这一句开播即换脸」对齐。 */
  onMood?(mood: TusMood | null): void;
  /** 一轮完成的 function call（只在 response.done completed 后结算一次） */
  onToolCall(callId: string, name: string, args: string): void;
  onError(message: string): void;
  onClosed(reason: string): void;
}

interface PendingSpeech { kind: "say" | "create" | "wrap"; text?: string; mood?: TusMood | null; }

const INPUT_RATE = 16000;
const OUTPUT_RATE = 24000;

function b64encode(bytes: Uint8Array): string {
  let s = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    s += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
  }
  return btoa(s);
}

function b64decode(str: string): Uint8Array {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class LiveSession {
  private ws: WebSocket | null = null;
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private proc: ScriptProcessorNode | null = null;
  private srcNode: MediaStreamAudioSourceNode | null = null;
  private sinkGain: GainNode | null = null;
  private micProc: MicProcessor | null = null;
  private closed = false;
  private ready = false;
  private muted = false;
  private responding = false;
  private delegateBusy = false;
  private phase: LivePhase = "connecting";
  private speechQueue: PendingSpeech[] = [];
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextAt = 0;
  private micRms = 0;
  private playRms = 0;
  private lastAudioAt = 0;
  private sawAudio = false;
  private sawAudioTranscript = false;
  private curAssistant = "";
  private curItem = "";
  private curRelayed = false;
  private nextRelayed = false;
  /** 下一段 say 的逐句表情（#147）：随队列项一起排队，response.created 时交给 onMood。 */
  private nextMood: TusMood | null = null;
  private cutHeard = new Map<string, string>();
  private userTexts = new Map<string, string>();
  private userText = "";
  private ranCalls = new Set<string>();

  constructor(private readonly sessionId: string, private readonly h: LiveHandlers) {}

  async start(): Promise<void> {
    const res = await fetch("/api/call/live/session", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: this.sessionId }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error || `接通失败 (${res.status})`);
    }
    const grant = (await res.json()) as LiveGrant;
    if (this.closed) return;

    // 音频上下文必须在用户手势的调用栈里创建/恢复（从通话按钮切换过来时正好在栈里）。
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) throw new Error("这台设备不支持 WebAudio");
    const ctx = new Ctx();
    this.ctx = ctx;
    void ctx.resume().catch(() => {});

    // 麦克风：先申请（失败不致命 —— 仍可以听它说，只是不能开口）。
    // Unified capture settings (issue #158) travel through the same openMicStream path as
    // dictation/cascade so gain, processing toggles and device selection apply here too.
    try {
      const settings = getMicSettings();
      const eff = effectiveMic(settings);
      const opened = await openMicStream(settings, "live-call", requestedOf(settings, eff.gain, eff.gateDb, eff.autoApplied));
      const stream = opened.stream;
      if (this.closed) { stream.getTracks().forEach((t) => t.stop()); return; }
      this.stream = stream;
      const src = ctx.createMediaStreamSource(stream);
      this.srcNode = src;
      this.micProc = new MicProcessor(settings, ctx.sampleRate);
      // ScriptProcessor is deprecated but universally available in the WebView Chromium builds.
      const proc = ctx.createScriptProcessor(2048, 1, 1);
      this.proc = proc;
      proc.onaudioprocess = (ev) => this.onMicFrame(ev.inputBuffer.getChannelData(0));
      const sink = ctx.createGain();
      sink.gain.value = 0;
      this.sinkGain = sink;
      src.connect(proc);
      proc.connect(sink);
      sink.connect(ctx.destination);
    } catch (e) {
      this.h.onError(`麦克风没打开：${String((e as Error)?.message ?? e)}（仍可听，但说不了话）`);
    }

    const ws = new WebSocket(`${grant.url}&api_key=${encodeURIComponent(grant.token)}`);
    this.ws = ws;
    ws.onopen = () => {
      if (this.closed) return;
      // 先按文档形状把 session 配置发过去（voice/modalities/turn_detection/tools/instructions/hotwords）。
      ws.send(JSON.stringify({ type: "session.update", session: grant.session }));
    };
    ws.onmessage = (ev) => {
      if (this.closed) return;
      let data: Record<string, unknown>;
      try { data = JSON.parse(String(ev.data)) as Record<string, unknown>; } catch { return; }
      try { this.onEvent(data); } catch (e) { this.h.onError(String((e as Error)?.message ?? e)); }
    };
    ws.onerror = () => {
      if (!this.closed) this.h.onError("实时语音连接出错");
    };
    ws.onclose = (ev) => {
      if (this.closed) return;
      this.closed = true;
      this.teardown();
      this.h.onClosed(ev.reason || "连接已断开");
    };
  }

  private setPhase(next: LivePhase): void {
    if (this.phase === next) return;
    this.phase = next;
    this.h.onPhase(next);
  }

  /** Recompute the coarse phase from transport flags + delegation state. */
  private syncPhase(): void {
    if (this.closed) return;
    if (!this.ready) { this.setPhase("connecting"); return; }
    if (this.responding) {
      const audible = this.sawAudio || this.sawAudioTranscript || Date.now() - this.lastAudioAt < 300;
      this.setPhase(audible ? "speaking" : "thinking");
      return;
    }
    this.setPhase(this.delegateBusy ? "thinking" : "listening");
  }

  /** Component tells us a delegated agent turn is in progress (so the phase chip says 思考中). */
  setDelegateBusy(busy: boolean): void {
    this.delegateBusy = busy;
    this.syncPhase();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  /** 是否还在出声（这一轮 response 还没结束，或队列里还有没播完的音频）。
   *  用 AudioContext 时钟判断剩余音频，而不是只数 activeSources：端上没有真正出声
   *  （标签页静音 / AudioContext 被挂起）时 onended 可能很久不来，字幕会一直等它安静。 */
  isSpeaking(): boolean {
    if (this.responding) return true;
    if (!this.activeSources.size) return false;
    const ctx = this.ctx;
    if (!ctx || ctx.state !== "running") return false;
    return this.nextAt - ctx.currentTime > 0.05;
  }

  getLevel(): number {
    const now = Date.now();
    const level = now - this.lastAudioAt < 250 && this.activeSources.size > 0 ? this.playRms : this.micRms;
    return Math.max(0, Math.min(1, level * 8));
  }

  private onMicFrame(input: Float32Array): void {
    const processed = this.micProc ? this.micProc.process(input) : input;
    let sum = 0;
    for (let i = 0; i < processed.length; i++) sum += processed[i] * processed[i];
    this.micRms = Math.sqrt(sum / processed.length);
    if (this.muted || this.closed || !this.ready) return;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const pcm = resampleToPcm16(processed, this.ctx?.sampleRate ?? 48000, INPUT_RATE);
    const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: b64encode(bytes) }));
  }

  private onEvent(ev: Record<string, unknown>): void {
    const type = String(ev.type ?? "");
    switch (type) {
      case "session.updated": {
        this.ready = true;
        this.syncPhase();
        return;
      }
      case "input_audio_buffer.speech_started": {
        // 用户开口：server 会取消当前 response 并进入新一轮；本地先掐掉还在播的队列。
        // 被掐断的这一轮，字幕只保留打断前已经转写出来的部分（用户真正听到的字）。
        if (this.responding && this.curItem) {
          this.cutHeard.set(this.curItem, this.curAssistant);
          this.h.onAssistantCut?.(this.curItem, this.curAssistant);
        }
        this.flushPlayback();
        this.speechQueue = [];
        this.setPhase(this.responding ? "thinking" : "listening");
        return;
      }
      case "conversation.item.input_audio_transcription.delta": {
        // 阿里云文档：delta 带 `text`（已确定的转写）+ `stash`（尚未确定的暂存），不是 `delta`。
        const id = String(ev.item_id ?? "");
        const prev = this.userTexts.get(id) ?? "";
        const next = (typeof ev.text === "string" || typeof ev.stash === "string")
          ? String(ev.text ?? "") + String(ev.stash ?? "")
          : prev + String(ev.delta ?? "");
        this.userTexts.set(id, next);
        this.userText = next;
        this.h.onUserText(next, false, { item: id });
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const id = String(ev.item_id ?? "");
        const text = String(ev.transcript ?? this.userTexts.get(id) ?? "");
        this.userTexts.set(id, text);
        this.userText = text;
        this.h.onUserText(text, true, { item: id });
        return;
      }
      case "response.created": {
        this.responding = true;
        this.sawAudio = false;
        this.sawAudioTranscript = false;
        this.curAssistant = "";
        const resp = (ev.response ?? {}) as { id?: string };
        this.curItem = String(resp.id ?? ev.response_id ?? `resp-${Date.now()}`);
        this.curRelayed = this.nextRelayed;
        this.nextRelayed = false;
        const mood = this.nextMood;
        this.nextMood = null;
        // 这一段的句首标记 → 脸随「这一句开播」切换；没有标记时交给文本启发式（LiveCall）。
        if (this.curRelayed && mood) this.h.onMood?.(mood);
        this.h.onAssistantText("", false, { item: this.curItem, relayed: this.curRelayed });
        this.syncPhase();
        return;
      }
      case "response.audio_transcript.delta": {
        this.sawAudioTranscript = true;
        if (!this.curItem && ev.item_id) this.curItem = String(ev.item_id);
        this.curAssistant += String(ev.delta ?? "");
        this.h.onAssistantText(this.curAssistant, false, { item: this.curItem, relayed: this.curRelayed });
        this.syncPhase();
        return;
      }
      case "response.audio_transcript.done": {
        this.sawAudioTranscript = true;
        if (!this.curItem && ev.item_id) this.curItem = String(ev.item_id);
        let full = String(ev.transcript ?? this.curAssistant);
        const cut = this.cutHeard.get(this.curItem);
        if (cut !== undefined) {
          full = cut;
          this.cutHeard.delete(this.curItem);
        }
        this.curAssistant = full;
        this.h.onAssistantText(full, true, { item: this.curItem, relayed: this.curRelayed });
        return;
      }
      case "response.output_text.delta": {
        if (this.sawAudioTranscript) return;
        if (!this.curItem && ev.item_id) this.curItem = String(ev.item_id);
        this.curAssistant += String(ev.delta ?? "");
        this.h.onAssistantText(this.curAssistant, false, { item: this.curItem, relayed: this.curRelayed });
        return;
      }
      case "response.output_text.done": {
        if (this.sawAudioTranscript) return;
        if (!this.curItem && ev.item_id) this.curItem = String(ev.item_id);
        let full = String(ev.text ?? this.curAssistant);
        const cut = this.cutHeard.get(this.curItem);
        if (cut !== undefined) {
          full = cut;
          this.cutHeard.delete(this.curItem);
        }
        this.curAssistant = full;
        this.h.onAssistantText(full, true, { item: this.curItem, relayed: this.curRelayed });
        return;
      }
      case "response.audio.delta": {
        this.sawAudio = true;
        this.lastAudioAt = Date.now();
        if (typeof ev.delta === "string") this.playAudio(ev.delta);
        this.syncPhase();
        return;
      }
      case "response.done": {
        this.responding = false;
        const resp = (ev.response ?? {}) as { status?: string; output?: unknown[] };
        const status = String(resp.status ?? "completed");
        if (status === "completed" && Array.isArray(resp.output)) {
          for (const raw of resp.output) {
            const item = raw as { type?: string; name?: string; call_id?: string; arguments?: string; status?: string };
            if (item.type !== "function_call" || !item.call_id || !item.name) continue;
            if (item.status === "cancelled" || item.status === "incomplete" || item.status === "failed") continue;
            if (this.ranCalls.has(item.call_id)) continue;
            this.ranCalls.add(item.call_id);
            this.h.onToolCall(item.call_id, item.name, String(item.arguments ?? ""));
          }
        }
        // 队列里的下一句（结果播报 / 工具回执的 ack）现在可以发 response.create 了。
        this.pump();
        if (!this.responding) this.syncPhase();
        return;
      }
      case "error": {
        const err = (ev.error ?? ev) as { message?: string; code?: string };
        this.h.onError(err.message || err.code || "实时语音错误");
        return;
      }
      default:
        return;
    }
  }

  private playAudio(b64: string): void {
    const ctx = this.ctx;
    if (!ctx || this.closed) return;
    const bytes = b64decode(b64);
    if (bytes.byteLength < 2) return;
    const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
    const f32 = new Float32Array(pcm.length);
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) {
      const v = pcm[i] / 32768;
      f32[i] = v;
      sum += v * v;
    }
    this.playRms = Math.sqrt(sum / pcm.length);
    this.lastAudioAt = Date.now();
    const buf = ctx.createBuffer(1, f32.length, OUTPUT_RATE);
    buf.copyToChannel(f32, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime + 0.03, this.nextAt);
    src.start(startAt);
    this.nextAt = startAt + buf.duration;
    this.activeSources.add(src);
    src.onended = () => { this.activeSources.delete(src); };
  }

  private flushPlayback(): void {
    for (const s of this.activeSources) {
      try { s.stop(); } catch { /* already stopped */ }
    }
    this.activeSources.clear();
    this.nextAt = 0;
    this.playRms = 0;
  }

  private wsSend(ev: Record<string, unknown>): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(ev));
    return true;
  }

  /** Queue the text to be said word-for-word by the voice model (system note + response.create). */
  say(text: string, mood: TusMood | null = null): void {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return;
    this.speechQueue.push({ kind: "say", text: clean, mood });
    this.pump();
  }

  /** QA seam (window.__liveCall): inject a text user turn as if it had been spoken. */
  sendText(text: string): void {
    this.wsSend({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
    this.wsSend({ type: "response.create" });
  }

  /** Long-answer wrap-up: a system note asking the voice model to summarize the rest in <=2
   *  short spoken sentences (answer is marked relayed like a verbatim result). */
  wrapUp(instruction: string): void {
    const clean = instruction.trim();
    if (!clean) return;
    this.speechQueue.push({ kind: "wrap", text: clean });
    this.pump();
  }

  /** Quiet internal note (visible to the model, not spoken, no response). */
  note(text: string): void {
    if (!text.trim()) return;
    this.wsSend({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text: `<system>${text}</system>` }] },
    });
  }

  /** Answer a function call: send its output; optionally trigger an immediate spoken acknowledgement. */
  sendToolOutput(callId: string, output: unknown, opts: { respond?: boolean } = {}): void {
    this.wsSend({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: callId, output: JSON.stringify(output) },
    });
    if (opts.respond !== false) {
      this.speechQueue.push({ kind: "create" });
      this.pump();
    }
  }

  /** Push the next queued speak/create when no response is in flight. */
  private pump(): void {
    if (this.closed || !this.ready || this.responding) return;
    const next = this.speechQueue.shift();
    if (!next) return;
    this.nextRelayed = next.kind === "say" || next.kind === "wrap";
    this.nextMood = next.kind === "say" ? (next.mood ?? null) : null;
    if (next.kind === "say") {
      const text = `<system>Say this to the user now, word for word, then stop: ${next.text}</system>`;
      this.wsSend({
        type: "conversation.item.create",
        item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      });
    } else if (next.kind === "wrap") {
      const text = `<system>${next.text}</system>`;
      this.wsSend({
        type: "conversation.item.create",
        item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      });
    }
    if (!this.wsSend({ type: "response.create" })) return;
    this.responding = true;
    this.sawAudio = false;
    this.sawAudioTranscript = false;
    this.curAssistant = "";
    this.syncPhase();
  }

  /** Local barge / tap interrupt: drop playback and cancel the in-flight response. */
  interrupt(): void {
    if (this.responding && this.curItem) {
      this.cutHeard.set(this.curItem, this.curAssistant);
      this.h.onAssistantCut?.(this.curItem, this.curAssistant);
    }
    this.flushPlayback();
    this.speechQueue = [];
    if (this.responding) this.wsSend({ type: "response.cancel" });
    this.delegateBusy = false;
    this.nextRelayed = false;
    this.nextMood = null;
    if (this.ready) this.setPhase("listening");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.teardown();
  }

  private teardown(): void {
    try { this.proc?.disconnect(); } catch { /* ignore */ }
    try { this.srcNode?.disconnect(); } catch { /* ignore */ }
    try { this.sinkGain?.disconnect(); } catch { /* ignore */ }
    this.proc = null;
    this.srcNode = null;
    this.sinkGain = null;
    this.micProc = null;
    if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; }
    this.flushPlayback();
    if (this.ctx) { void this.ctx.close().catch(() => {}); this.ctx = null; }
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try { ws.close(); } catch { /* ignore */ }
    }
  }
}

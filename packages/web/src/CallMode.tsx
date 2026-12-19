// Voice call mode — the cascade (ASR → agent → TTS) call, 按键打断 only.
//
// 2026-12-15 改版：通话只剩两档——「按键打断」（本文件，级联链路）与「实时通话」（LiveCall.tsx，
// 千问端到端 realtime）。删掉了：关键词打断 + 唤醒词、语音打断、非字幕舞台视图/字幕开关、Tus 长按皮肤。
// 通话页永远显示字幕视图（聊天记录 + 小脸 + 光晕）。
//
// 按键打断的契约：接通时不开麦（#51：录音灯不许从接听一直亮着）；左键点一下开始说、再点一下发出去；
// 右键按住说话松开发送（或收音中改成「改一改再发」）；回答期间点「打断」立刻停播并取消在跑的回合。
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { busyNow, cockpit, type MsgView } from "./state";
import { flushTail, freshTailCursor, tailFrame, type TailCursor } from "./call-tail";
import { dictation, micInfo, playbackLevel, playbackRms, playbackWave, setCallActive, speaker, useSpeaker, useVoicePrefs } from "./voice";
import { hotkeyAllowed, hotkeyOf, HOT_KEY_HOLD_MS, isHotkeyDown, isHotkeyUp } from "./voiceHotkey";
import { bedAvailable, loadSfx, playCut as playCutSound, setBed, setWork, ready as sfxReadyBufs, sfxStatus, unlockAudio } from "./sfx";
import { BriefPlanner, type Cue } from "./call-brief";
import { TusFace } from "./TusFace";
import { activityOf, deriveEmotion, moodGate, flushMoodGate, readEmoTags, splitEmoSentences, stripEmoTags, substateOf, toolIsTerminal, initialMoodGate, TUS_MOOD_LABELS, type MoodGateState, type TusMood, type ToolSubstate } from "./tusMood";
import { IconClose, IconKeyboard, IconMic, IconMicOff, IconPhoneDown, IconSend, IconSettings, IconStop } from "./Icons";
import { CALL_DEFAULT, CALL_RANGE, INTERRUPT_MODES, patchCallSettings, useCallSettings, type CallSettings } from "./callSettings";

export type CallPhase = "connecting" | "idle" | "listening" | "thinking" | "speaking" | "error";

/** QA-only observability stubs (kept so the old sweeps' window hooks never read undefined). */
const bargeQA = { active: false, verdict: "", candidates: 0, confirms: 0, revives: 0 };
const eotQA = { probability: null as number | null, delayMs: 0, override: null as number | null, ready: false };
if (typeof window !== "undefined") {
  (window as unknown as { __barge: typeof bargeQA }).__barge = bargeQA;
  (window as unknown as { __eot: typeof eotQA }).__eot = eotQA;
}

const PALETTE: Record<CallPhase, { core: [number, number, number]; glow: string }> = {
  connecting: { core: [125, 145, 200], glow: "rgba(125,145,200,0.30)" },
  idle: { core: [130, 150, 175], glow: "rgba(130,150,175,0.24)" },
  listening: { core: [56, 189, 248], glow: "rgba(56,189,248,0.34)" },
  thinking: { core: [167, 139, 250], glow: "rgba(167,139,250,0.30)" },
  speaking: { core: [251, 191, 36], glow: "rgba(251,191,36,0.32)" },
  error: { core: [248, 113, 113], glow: "rgba(248,113,113,0.30)" },
};

const PHASE_LABEL: Record<CallPhase, string> = {
  connecting: "正在接通…",
  idle: "空闲",
  listening: "在听你说",
  thinking: "思考中…",
  speaking: "正在回答",
  error: "出错了",
};

const NON_ANSWER_RE = /^(?:Stopped waiting for another Hermes process on this session\. Your message was not processed\.|⏳? ?Another Hermes process kept this session busy too long[\s\S]*not processed[\s\S]*)$/;

function charCount(text: string): number {
  return [...text].length;
}

const PREFETCH_SENTENCES = 1;
const STARVE_MS = 4000;
const MUTE_MS = 15000;
const STUCK_MS = 45000;
const BOOT_GRACE_MS = 3000;
const TAIL_SILENCE_MS = 300;
const BRIEF_KEY = "hermes-studio.call.brief";

/** The full-screen cascade call. Mount it and it takes over; unmounting (hang up) ends the call. */
export function CallMode({ sessionId, onClose, onKeyboard, renderTranscript, pending = 0 }: {
  sessionId: string;
  onClose: () => void;
  onKeyboard: () => void;
  pending?: number;
  renderTranscript?: (p: { msgs: MsgView[]; sid: string; backend: string; busy: boolean; base: string; speaking?: boolean }) => JSX.Element | null;
}): JSX.Element {
  const [prefs] = useVoicePrefs();
  const spoken = useSpeaker();
  const [phase, setPhase] = useState<CallPhase>("connecting");
  const [muted, setMuted] = useState(false);
  const [err, setErr] = useState("");
  const [heard, setHeard] = useState("");
  const [held, setHeld] = useState("");
  const [holding, setHolding] = useState(false);
  const [reply, setReply] = useState("");
  const [cfg] = useCallSettings();
  const [showCfg, setShowCfg] = useState(false);
  const [ccAtBottom, setCcAtBottom] = useState(true);
  const ccRef = useRef<HTMLDivElement | null>(null);
  const [cfgErr, setCfgErr] = useState("");
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  const applyCfg = (patch: Partial<CallSettings>): void => {
    void patchCallSettings(patch).then(setCfgErr);
  };
  const [briefOn, setBriefOn] = useState<boolean>(() => {
    try { return localStorage.getItem(BRIEF_KEY) !== "0"; } catch { return true; }
  });
  const briefOnRef = useRef(briefOn);
  briefOnRef.current = briefOn;
  const toggleBrief = (): void => {
    const next = !briefOn;
    setBriefOn(next);
    try { localStorage.setItem(BRIEF_KEY, next ? "1" : "0"); } catch { /* private mode */ }
    if (!next) briefRef.current.turnEnded();
  };

  const rootRef = useRef<HTMLDivElement | null>(null);
  const waveRef = useRef<HTMLCanvasElement | null>(null);
  const phaseRef = useRef<CallPhase>("connecting");
  phaseRef.current = phase;
  const levelRef = useRef(0);
  const audibleRef = useRef(0);
  const spokenTextRef = useRef("");
  const abandonRef = useRef<null | (() => void)>(null);
  const playRmsRef = useRef(-1);
  const pttRef = useRef(false);
  const manualRef = useRef(false);
  const [manual, setManual] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const editingRef = useRef(false);
  const sentRef = useRef(false);
  const queueRef = useRef<string[]>([]);
  const queueMoodRef = useRef<Array<TusMood | null>>([]);
  const moodGateRef = useRef<MoodGateState>(initialMoodGate());
  const [spokenMood, setSpokenMood] = useState<TusMood | null>(null);
  const [spokenMoodSet, setSpokenMoodSet] = useState(false);
  const heldTailMoodRef = useRef<TusMood | null>(null);
  const queueRunRef = useRef(false);
  const [playing, setPlayingState] = useState(false);
  const playingRef = useRef(false);
  const setPlaying = (v: boolean): void => { playingRef.current = v; setPlayingState(v); };
  const queuedRef = useRef(0);
  const replyKeyRef = useRef("");
  const heldTailRef = useRef("");
  const heldTailKeyRef = useRef("");
  const tailQueuedRef = useRef(false);
  const tailCursorRef = useRef<TailCursor>(freshTailCursor());
  const briefRef = useRef<BriefPlanner>(new BriefPlanner());
  const briefSeenRef = useRef<Set<string>>(new Set());
  const [cueLine, setCueLine] = useState("");
  const speechLockRef = useRef<Promise<void>>(Promise.resolve());
  const withSpeechLock = async (fn: () => Promise<void>): Promise<void> => {
    const prev = speechLockRef.current;
    let release: () => void = () => {};
    speechLockRef.current = new Promise<void>((r) => { release = r; });
    await prev;
    try { await fn(); } finally { release(); }
  };
  const cutKeyRef = useRef("");
  const cutAtRef = useRef(0);
  const baselineKeyRef = useRef("");
  const bootLockedRef = useRef(false);
  const joinedRef = useRef(false);
  const bootAtRef = useRef(Date.now());
  const rawAgentKeyRef = useRef("");
  const aliveRef = useRef(true);
  const mutedRef = useRef(false);
  mutedRef.current = muted;
  const clipAtRef = useRef(0);

  const view = useSyncExternalStore(cockpit.subscribe, cockpit.getSnapshot);
  const reduced = useMemo(
    () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
    [],
  );

  // ---- connect -------------------------------------------------------------------------
  useEffect(() => {
    let dead = false;
    setCallActive(true);
    const reportCall = (active: boolean): void => {
      void fetch("/api/notify/presence", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: active ? sessionId : null, visible: active, call: active }),
      }).catch(() => { /* presence is a hint, never a requirement */ });
    };
    reportCall(true);
    const boot = async (): Promise<void> => {
      try {
        const snap = cockpit.getSnapshot();
        const live = snap.active?.info.id === sessionId ? snap.active : undefined;
        dictation.cancel();
        if (busyNow(live)) {
          if (dead) return;
          sentRef.current = true;
          joinedRef.current = true;
          replyKeyRef.current = "";
          setPhase("thinking");
          return;
        }
        const lastAgent = [...(live?.msgs ?? [])].reverse().find((m) => m.kind === "agent");
        baselineKeyRef.current = (lastAgent as { key?: string } | undefined)?.key ?? "";
        // 按键模式：接了电话也不开麦（#51）——等他按「开始说话」/按住圆球才有麦克风。
        setPhase("idle");
      } catch (e) {
        if (dead) return;
        setErr(String((e as Error)?.message ?? e));
        setPhase("error");
      }
    };
    void boot();
    return () => {
      dead = true;
      aliveRef.current = false;
      speaker.stop();
      dictation.cancel();
      setCallActive(false);
      reportCall(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- heard text sync while dictating ---------------------------------------------------
  useEffect(() => {
    if (phase !== "listening") return;
    const sync = (): void => {
      const st = dictation.getSnapshot();
      if (st.error) {
        setErr(st.error);
        setPhase("error");
        return;
      }
      if (!editingRef.current) setHeard([st.text, st.interim].filter(Boolean).join("").trim());
    };
    sync();
    const iv = window.setInterval(sync, 120);
    return () => window.clearInterval(iv);
  }, [phase]);

  // ---- what the agent is saying ----------------------------------------------------------
  const active = view.active?.info.id === sessionId ? view.active : undefined;
  const unsent = (active?.queue ?? []).filter((q) => q.unsure || !q.inflight);
  const msgs = active?.msgs ?? [];
  const kinds = msgs.map((m) => m.kind);
  const lastUserIdx = kinds.lastIndexOf("user");
  const lastAgentIdx = kinds.lastIndexOf("agent");
  rawAgentKeyRef.current = lastAgentIdx >= 0 ? (msgs[lastAgentIdx] as { key?: string }).key ?? "" : "";
  const replyMsg = lastAgentIdx > lastUserIdx ? msgs[lastAgentIdx] : undefined;
  const agentText = replyMsg?.kind === "agent" ? replyMsg.text : "";
  const agentAt = replyMsg ? (replyMsg as { at?: number }).at ?? 0 : 0;
  const agentKey = replyMsg?.key ?? "";
  const lastMetaIdx = kinds.lastIndexOf("meta");
  const failureText = lastMetaIdx > lastUserIdx && msgs[lastMetaIdx]?.kind === "meta"
    ? (msgs[lastMetaIdx] as { text: string }).text
    : "";
  const runningNow = busyNow(active);

  // ---- the face -----------------------------------------------------------------------------
  const toolTicks = msgs.reduce((n, m) => n + (m.kind === "tool" ? 1 : 0), 0);
  const newest = msgs.length ? msgs[msgs.length - 1] : undefined;
  const lastTool = ((): Extract<MsgView, { kind: "tool" }> | undefined => {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.kind === "tool") return m;
    }
    return undefined;
  })();
  const faceActivity = activityOf({
    busy: runningNow || phase === "thinking",
    pending,
    newestKind: newest?.kind,
  });
  const newestTool = newest?.kind === "tool" ? newest : undefined;
  const faceSubstate: ToolSubstate = substateOf({
    busy: runningNow || phase === "thinking",
    pending,
    newestKind: newest?.kind,
    newestToolStatus: newestTool?.status,
    newestToolTitle: newestTool?.title,
    newestToolKind: newestTool?.kind2,
  });
  const [faceMood, setFaceMood] = useState<TusMood | null>(null);
  const faceEmotion: TusMood | null = (() => {
    if (phase === "speaking" && spokenMoodSet) return spokenMood;
    const tagged = readEmoTags(agentText);
    if (tagged.length) return tagged[tagged.length - 1];
    return deriveEmotion(stripEmoTags(agentText));
  })();
  const captionMood: TusMood = faceMood ?? faceEmotion ?? "idle";
  const faceLevel = (): number => {
    const v = phaseRef.current === "speaking" ? playbackLevel() : dictation.level();
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
  };

  const warmQueue = (): void => {
    for (const s of queueRef.current.slice(0, PREFETCH_SENTENCES)) speaker.prefetch(s, prefs);
  };

  const speakTailDelta = (delta: string): void => {
    if (!delta || !aliveRef.current) return;
    queueRef.current.push(delta);
    queueMoodRef.current.push(heldTailMoodRef.current);
    tailQueuedRef.current = true;
    setPlaying(true);
    setReply((r) => `${r}${r ? " " : ""}${delta}`);
    if (phaseRef.current !== "speaking") setPhase("speaking");
    warmQueue();
  };

  useEffect(() => {
    const p = phaseRef.current;
    if (p === "connecting" || p === "error") return;
    if (!agentKey || agentKey === baselineKeyRef.current) return;
    if (agentKey && agentKey === cutKeyRef.current) return;
    if (cutAtRef.current && agentAt && agentAt <= cutAtRef.current) return;
    if (!bootLockedRef.current) {
      bootLockedRef.current = true;
      if (!baselineKeyRef.current && !joinedRef.current && !sentRef.current
        && agentKey && Date.now() - bootAtRef.current < BOOT_GRACE_MS) {
        baselineKeyRef.current = agentKey;
        return;
      }
    }
    if (NON_ANSWER_RE.test(agentText.trim())) {
      setErr("刚才那句没被处理（这个会话正被另一个 Hermes 进程占用），再说一次即可。");
      void backToIdle(false);
      return;
    }
    if (agentText.trim()) {
      briefRef.current.answerStarted();
      setCueLine("");
    }
    if (agentKey !== replyKeyRef.current) {
      const replacedKey = replyKeyRef.current;
      replyKeyRef.current = agentKey;
      queueRef.current = [];
      queueMoodRef.current = [];
      if (heldTailRef.current && !tailQueuedRef.current && heldTailKeyRef.current === replacedKey) {
        queueRef.current.push(heldTailRef.current);
        queueMoodRef.current.push(heldTailMoodRef.current);
        tailQueuedRef.current = true;
        setPlaying(true);
        warmQueue();
      }
      queuedRef.current = 0;
    }
    const { done: emoDone, tail: emoTail } = splitEmoSentences(agentText);
    const done = emoDone.map((u) => u.text);
    const doneMoods = emoDone.map((u) => u.mood);
    const tail = emoTail?.text ?? "";
    heldTailRef.current = tail;
    heldTailMoodRef.current = emoTail?.mood ?? null;
    if (tail) heldTailKeyRef.current = agentKey;
    const decision = tailFrame(tailCursorRef.current, { key: agentKey, tail, runningNow });
    tailCursorRef.current = decision.cursor;
    tailQueuedRef.current = Boolean(tail) && decision.cursor.key === agentKey && decision.cursor.spoken === tail;
    const fresh = done.slice(queuedRef.current);
    const freshMoods = doneMoods.slice(queuedRef.current);
    if (fresh.length) {
      queuedRef.current = done.length;
      queueRef.current.push(...fresh);
      queueMoodRef.current.push(...freshMoods);
      setPlaying(true);
      setReply((r) => `${r}${r ? " " : ""}${fresh.join(" ")}`);
      if (phaseRef.current !== "speaking") setPhase("speaking");
      warmQueue();
    }
    if (decision.flushed && decision.delta) {
      queuedRef.current = done.length + 1;
      speakTailDelta(decision.delta);
    }
    if (!runningNow && phaseRef.current === "thinking" && !queueRef.current.length && done.length === 0 && !tail) {
      if (failureText) setErr(failureText);
      void backToIdle(false);
    }
    let tailTimer: ReturnType<typeof setTimeout> | null = null;
    if (tail && !decision.flushed && tailCursorRef.current.spoken !== tail) {
      tailTimer = setTimeout(() => {
        if (!aliveRef.current) return;
        if (busyNow(cockpit.byId.get(sessionId))) return;
        const cur = tailCursorRef.current;
        if (cur.key !== agentKey || heldTailKeyRef.current !== agentKey) return;
        const d = flushTail(cur, agentKey, heldTailRef.current);
        tailCursorRef.current = d.cursor;
        tailQueuedRef.current = true;
        if (d.delta) speakTailDelta(d.delta);
      }, TAIL_SILENCE_MS);
    }
    return () => { if (tailTimer) clearTimeout(tailTimer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentText, agentKey, runningNow, failureText]);

  const toolFlushRef = useRef<string | null>(null);
  useEffect(() => {
    const id = lastTool?.toolCallId;
    if (!id || toolFlushRef.current === id) return;
    if (!aliveRef.current || !heldTailRef.current || tailQueuedRef.current) return;
    if (heldTailKeyRef.current && heldTailKeyRef.current !== replyKeyRef.current) return;
    toolFlushRef.current = id;
    const frag = heldTailRef.current;
    const key = heldTailKeyRef.current || replyKeyRef.current;
    const d = flushTail(tailCursorRef.current, key, frag);
    tailCursorRef.current = d.cursor;
    tailQueuedRef.current = true;
    if (d.delta) {
      queueRef.current.push(d.delta);
      queueMoodRef.current.push(heldTailMoodRef.current);
    }
    setPlaying(true);
    if (d.delta) setReply((r) => `${r}${r ? " " : ""}${d.delta}`);
    if (phaseRef.current !== "speaking") setPhase("speaking");
    warmQueue();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastTool?.toolCallId]);

  // ---- approval / brief cues ------------------------------------------------------------------
  const [approvalLine, setApprovalLine] = useState("");
  const approvalAtRef = useRef(0);
  const approvalDoneRef = useRef(0);

  const [sfxReady, setSfxReady] = useState(false);
  const chime = (tones: number[] = [880, 1180]): void => {
    try {
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      tones.forEach((f, i) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = "sine";
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, ctx.currentTime + i * 0.16);
        g.gain.exponentialRampToValueAtTime(0.16, ctx.currentTime + i * 0.16 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.16 + 0.15);
        o.connect(g).connect(ctx.destination);
        o.start(ctx.currentTime + i * 0.16);
        o.stop(ctx.currentTime + i * 0.16 + 0.18);
      });
      window.setTimeout(() => void ctx.close().catch(() => {}), 800);
    } catch { /* no audio device: the line on screen still says it */ }
  };

  useEffect(() => {
    const unlock = (): void => {
      unlockAudio();
      const st = sfxStatus();
      if (st.ctxState === "running" || st.ctxState === "unavailable") detach();
    };
    const events = ["pointerdown", "touchstart", "keydown", "click"] as const;
    const detach = (): void => {
      for (const e of events) window.removeEventListener(e, unlock, true);
    };
    for (const e of events) window.addEventListener(e, unlock, { capture: true });
    unlock();
    return detach;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let alive = true;
    void loadSfx().then(() => { if (alive) setSfxReady(true); });
    return () => { alive = false; };
  }, []);

  const toolStatus = lastTool?.status ?? "";
  const toolRunning = Boolean(lastTool) && !toolIsTerminal(toolStatus);
  useEffect(() => {
    const soundState = playing ? "playing" : ((runningNow || phase === "thinking") && sfxReady) ? "working" : "idle";
    const bedOn = soundState === "working" && bedAvailable();
    const workOn = soundState === "working" && toolRunning;
    setBed(bedOn);
    setWork(workOn);
    (window as unknown as { __callBed?: { playing: boolean; level: number } }).__callBed =
      bedOn ? { playing: true, level: 0.1 } : { playing: false, level: 0 };
    (window as unknown as { __callSound?: { state: string; bed: boolean; work: boolean } }).__callSound =
      { state: soundState, bed: bedOn, work: workOn };
  }, [playing, runningNow, phase, sfxReady, toolStatus]);

  useEffect(() => () => { setBed(false, 0); setWork(false, 0); }, []);

  const prevPendingRef = useRef(pending);
  useEffect(() => {
    const grew = pending > prevPendingRef.current;
    const cleared = pending === 0;
    prevPendingRef.current = pending;
    if (grew) {
      approvalAtRef.current = Date.now();
      approvalDoneRef.current = 0;
      setApprovalLine(pending === 1 ? "有个操作等你批准" : `有 ${pending} 个操作等你批准`);
      chime();
      void speakCue({ text: pending === 1 ? "有个操作等你批准" : `有 ${pending} 个操作等你批准`, kind: "approval" });
      return;
    }
    if (cleared) {
      approvalAtRef.current = 0;
      approvalDoneRef.current = 0;
      setApprovalLine("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);

  useEffect(() => {
    if (pending <= 0 || !approvalAtRef.current) return;
    const marks = (window as unknown as { __approveRemindMs?: number[] }).__approveRemindMs ?? [60_000, 300_000];
    const t = window.setInterval(() => {
      const waited = Date.now() - approvalAtRef.current;
      while (approvalDoneRef.current < marks.length && waited >= marks[approvalDoneRef.current]) {
        approvalDoneRef.current += 1;
        const ms = marks[approvalDoneRef.current - 1];
        const waitedLabel = ms < 60_000 ? `${Math.round(ms / 1000)} 秒`
          : ms >= 300_000 ? "已经五分钟" : `${Math.round(ms / 60_000)} 分钟`;
        const line = `审批还挂着，${waitedLabel}了`;
        setApprovalLine(line);
        chime();
        void speakCue({ text: line, kind: "approval" });
      }
    }, 1000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);

  const speakCue = async (cue: Cue): Promise<void> => {
    if (!aliveRef.current) return;
    if (cue.kind !== "approval" && !briefOnRef.current) return;
    const phaseNow = phaseRef.current;
    if (phaseNow !== "thinking" && phaseNow !== "listening" && phaseNow !== "idle") return;
    if (manualRef.current || pttRef.current || heard) return;
    if (spokenTextRef.current || queueRunRef.current) return;
    setCueLine(cue.text);
    await withSpeechLock(async () => {
      await speaker.speak(cue.text, "call", prefs).catch(() => { /* a cue that fails is not an error */ });
    });
  };

  const prevBusyRef = useRef(false);
  useEffect(() => {
    const now = Date.now();
    if (runningNow && !prevBusyRef.current) {
      briefRef.current = new BriefPlanner();
      briefSeenRef.current = new Set();
      briefRef.current.turnStarted(now);
      setCueLine("");
    } else if (!runningNow && prevBusyRef.current) {
      briefRef.current.turnEnded();
      setCueLine("");
    }
    prevBusyRef.current = runningNow;
  }, [runningNow]);

  useEffect(() => {
    if (!runningNow || !briefOnRef.current) return;
    const last = msgs[msgs.length - 1];
    if (!last) return;
    if (briefSeenRef.current.has(last.key)) return;
    const now = Date.now();
    const planner = briefRef.current;
    let cue: Cue | null = null;
    if (last.kind === "tool") {
      briefSeenRef.current.add(last.key);
      cue = planner.tool(now, last.title || last.kind2 || "工具");
    } else if (last.kind === "plan") {
      briefSeenRef.current.add(last.key);
      const done = last.items.filter((i) => i.status === "completed").length;
      cue = planner.plan(now, done, last.items.length);
    }
    if (cue) void speakCue(cue);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [msgs, runningNow, briefOn]);

  useEffect(() => {
    if (!runningNow || !briefOn) return;
    const t = window.setInterval(() => {
      const now = Date.now();
      const cue = briefRef.current.thinking(now) ?? briefRef.current.tick(now);
      if (cue) void speakCue(cue);
    }, 500);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningNow, briefOn]);

  // ---- speaker queue --------------------------------------------------------------------------
  useEffect(() => {
    if (phaseRef.current !== "speaking" || queueRunRef.current) return;
    queueRunRef.current = true;
    void (async () => {
      try {
        while (aliveRef.current && queueRef.current.length && phaseRef.current !== "error") {
          const flushed = flushMoodGate(moodGateRef.current, Date.now());
          if (flushed !== moodGateRef.current) {
            moodGateRef.current = flushed;
            setSpokenMood(flushed.mood);
          }
          const sentence = queueRef.current.shift() as string;
          const sentenceMood = queueMoodRef.current.shift() ?? null;
          const gated = moodGate(moodGateRef.current, sentenceMood, Date.now());
          moodGateRef.current = gated;
          setSpokenMood(gated.mood);
          setSpokenMoodSet(true);
          warmQueue();
          clipAtRef.current = Date.now();
          spokenTextRef.current = sentence;
          try {
            await withSpeechLock(() => new Promise<void>((resolve, reject) => {
              abandonRef.current = () => reject(new Error("clip abandoned"));
              void speaker.speak(sentence, "call", prefs).then(resolve, reject);
            }));
          } catch {
            /* this clip failed or was abandoned; the sentences behind it still get their turn */
          } finally {
            abandonRef.current = null;
            spokenTextRef.current = "";
          }
          if (!aliveRef.current || phaseRef.current !== "speaking") break;
        }
      } catch {
        /* speak() reports its own failures; a throw here must not kill the loop's lock */
      } finally {
        queueRunRef.current = false;
        if (aliveRef.current && phaseRef.current === "speaking") {
          const tailFlush = flushMoodGate(moodGateRef.current, Date.now());
          if (tailFlush !== moodGateRef.current) {
            moodGateRef.current = tailFlush;
            setSpokenMood(tailFlush.mood);
          }
        }
        if (aliveRef.current && phaseRef.current === "speaking" && !queueRef.current.length) {
          setPlaying(false);
        }
        if (aliveRef.current && phaseRef.current === "speaking" && !queueRef.current.length && !runningNow) {
          void backToIdle(false);
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, reply, runningNow]);

  // ---- watchdog -------------------------------------------------------------------------------
  const busyRef = useRef(false);
  busyRef.current = runningNow;
  const spokenRef = useRef(spoken);
  spokenRef.current = spoken;
  const starveRef = useRef(0);
  useEffect(() => {
    const iv = window.setInterval(() => {
      const p = phaseRef.current;
      if (p !== "speaking" && p !== "thinking") { starveRef.current = 0; return; }
      if (phaseRef.current === "speaking" && spokenRef.current.speaking) {
        const metered = playRmsRef.current >= 0;
        const silentFor = Date.now() - Math.max(audibleRef.current, clipAtRef.current);
        const stuck = metered ? silentFor > MUTE_MS : silentFor > STUCK_MS;
        if (stuck) {
          starveRef.current = 0;
          setErr(spokenRef.current.error
            || (metered ? "这一句卡住了（合成或播放没有响应），已跳过它继续往下念。" : "这一句卡住了，已跳过它继续往下念。"));
          abandonRef.current?.();
          speaker.stop();
          return;
        }
      }
      const idle = !queueRunRef.current && !queueRef.current.length
        && !spokenRef.current.speaking && !busyRef.current;
      if (!idle) { starveRef.current = 0; return; }
      if (!starveRef.current) { starveRef.current = Date.now(); return; }
      if (Date.now() - starveRef.current < STARVE_MS) return;
      starveRef.current = 0;
      if (spokenRef.current.error) setErr(spokenRef.current.error);
      void backToIdle(false);
    }, 1000);
    return () => window.clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  /** 抢过话筒（停播、取消在跑的回合、清掉没念的队列）——打断 / 按住说话 / 点按收音共用。 */
  const takeFloor = (): void => {
    cutKeyRef.current = rawAgentKeyRef.current || replyKeyRef.current;
    cutAtRef.current = Date.now();
    speaker.stop();
    const running = busyNow(cockpit.byId.get(sessionId));
    if (running) cockpit.send({ t: "cancel", sessionId });
    const phaseNow = phaseRef.current;
    const wasBusy = running || queueRunRef.current || phaseNow === "speaking" || phaseNow === "thinking";
    if (wasBusy) playCutSound();
    queueRef.current = [];
    queueMoodRef.current = [];
    moodGateRef.current = initialMoodGate();
    setSpokenMood(null);
    setSpokenMoodSet(false);
    heldTailMoodRef.current = null;
    setPlaying(false);
    queuedRef.current = 0;
    queueRunRef.current = false;
    sentRef.current = false;
    heldTailRef.current = "";
    heldTailKeyRef.current = "";
    tailQueuedRef.current = true;
    audibleRef.current = Date.now();
    dictation.resetText();
  };

  const backToIdle = async (interrupted: boolean): Promise<void> => {
    if (!aliveRef.current) return;
    if (interrupted) speaker.stop();
    manualRef.current = false;
    setManual(false);
    queueRef.current = [];
    queueMoodRef.current = [];
    moodGateRef.current = initialMoodGate();
    setSpokenMood(null);
    setSpokenMoodSet(false);
    heldTailMoodRef.current = null;
    setPlaying(false);
    queuedRef.current = 0;
    queueRunRef.current = false;
    sentRef.current = false;
    heldTailRef.current = "";
    heldTailKeyRef.current = "";
    tailQueuedRef.current = true;
    audibleRef.current = Date.now();
    setPhase("idle");
    setReply("");
    setHeard("");
    setHeld("");
    dictation.resetText();
  };

  const hangUp = (): void => {
    aliveRef.current = false;
    setPlaying(false);
    speaker.stop();
    dictation.cancel();
    onClose();
  };

  const toggleMute = async (): Promise<void> => {
    if (muted) {
      setMuted(false);
      return;
    }
    const words = heardText().trim();
    if (words) setHeld((prev) => (prev ? `${prev}${words}` : words));
    setMuted(true);
    // 正在收音时静音 = 立刻停麦并丢弃这一句（回到待命）。
    if (manualRef.current || pttRef.current) {
      pttRef.current = false;
      setHolding(false);
      manualRef.current = false;
      setManual(false);
      dictation.cancel();
      void backToIdle(false);
    }
  };

  const heardText = (): string => {
    const st = dictation.getSnapshot();
    return [st.text, st.interim].filter(Boolean).join("").trim();
  };

  const sendHeard = (): void => {
    const text = heardText();
    if (!text) return;
    sentRef.current = true;
    setPhase("thinking");
    setHeard(text);
    setErr("");
    manualRef.current = false;
    setManual(false);
    baselineKeyRef.current = rawAgentKeyRef.current;
    dictation.cancel();
    cockpit.sendPrompt(sessionId, text, [], true, true);
    dictation.resetText();
  };

  const manualStart = async (): Promise<void> => {
    if (editingRef.current || !aliveRef.current) return;
    if (mutedRef.current) { setErr("麦克风已静音，先点左下角打开麦克风"); return; }
    pttRef.current = false;
    setHolding(false);
    takeFloor();
    manualRef.current = true;
    setManual(true);
    setPhase("listening");
    setReply("");
    setHeard("");
    setErr("");
    try {
      dictation.cancel();
      const ok = await dictation.start(prefs, sessionId, "cascade-call");
      if (!ok) throw new Error(dictation.getSnapshot().error || "无法打开麦克风");
      dictation.setRelay(true);
    } catch (e) {
      manualRef.current = false;
      setManual(false);
      setErr(String((e as Error)?.message ?? e));
      setPhase("error");
    }
  };

  const manualStop = (): void => {
    manualRef.current = false;
    setManual(false);
    const text = heardText();
    if (!text) {
      dictation.cancel();
      void backToIdle(false);
      return;
    }
    sendHeard();
  };

  const pttStart = async (): Promise<void> => {
    if (editingRef.current || pttRef.current || !aliveRef.current) return;
    if (mutedRef.current) { setErr("麦克风已静音，先点左下角打开麦克风"); return; }
    pttRef.current = true;
    setHolding(true);
    manualRef.current = false;
    setManual(false);
    takeFloor();
    setPhase("listening");
    setReply("");
    setHeard("");
    try {
      const st = dictation.getSnapshot();
      if (st.status === "idle" || st.status === "error" || st.status === "transcribing") {
        await dictation.start(prefs, sessionId, "cascade-call");
      } else {
        dictation.resetText();
      }
      dictation.setRelay(true);
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
      setPhase("error");
    }
  };

  const pttEnd = (): void => {
    if (!pttRef.current) return;
    pttRef.current = false;
    setHolding(false);
    const text = heardText();
    if (!text) {
      dictation.resetText();
      dictation.cancel();
      void backToIdle(false);
      return;
    }
    sendHeard();
  };

  const openEdit = (): void => {
    if (!manualRef.current || holding) return;
    const text = heardText();
    if (!text) return;
    manualRef.current = false;
    setManual(false);
    dictation.cancel();
    dictation.resetText();
    setEditText(text);
    editingRef.current = true;
    setEditing(true);
    setHeard(text);
    setErr("");
  };

  const sendEdit = (): void => {
    if (!editingRef.current) return;
    const text = editText.trim();
    editingRef.current = false;
    setEditing(false);
    if (!text) { void backToIdle(false); return; }
    sentRef.current = true;
    setPhase("thinking");
    setHeard(text);
    setErr("");
    baselineKeyRef.current = rawAgentKeyRef.current;
    dictation.cancel();
    cockpit.sendPrompt(sessionId, text, [], true, true);
    dictation.resetText();
  };

  const cancelEdit = (): void => {
    if (!editingRef.current) return;
    editingRef.current = false;
    setEditing(false);
    setEditText("");
    dictation.resetText();
    void backToIdle(false);
  };

  // ---- hotkey: 短按 = 左键，长按 = 按住说话 ------------------------------------------------
  const keyRef = useRef<{ at: number; armed: boolean; code: string } | null>(null);
  const hotkeyRef = useRef(hotkeyOf(prefs));
  hotkeyRef.current = hotkeyOf(prefs);
  const keyActsRef = useRef({ pttStart, pttEnd, manualStart, manualStop, backToIdle });
  keyActsRef.current = { pttStart, pttEnd, manualStart, manualStop, backToIdle };
  useEffect(() => {
    let timer: number | null = null;
    const clear = (): void => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const cancel = (): void => {
      clear();
      if (!keyRef.current) return;
      const armed = keyRef.current.armed;
      keyRef.current = null;
      if (!armed) return;
      pttRef.current = false;
      setHolding(false);
      dictation.cancel();
      void keyActsRef.current.backToIdle(false);
    };
    const down = (e: KeyboardEvent): void => {
      const key = hotkeyRef.current;
      if (key === "off" || e.repeat) return;
      if (e.code !== key) { cancel(); return; }
      if (!isHotkeyDown(e, key) || !aliveRef.current) return;
      if (editingRef.current) return;
      if (!hotkeyAllowed(e.target, key, "call")) return;
      e.preventDefault();
      if (keyRef.current) return;
      keyRef.current = { at: Date.now(), armed: false, code: e.code };
      timer = window.setTimeout(() => {
        timer = null;
        if (!keyRef.current || keyRef.current.armed) return;
        if (hotkeyRef.current === "off" || hotkeyRef.current !== keyRef.current.code) { cancel(); return; }
        keyRef.current.armed = true;
        void keyActsRef.current.pttStart();
      }, HOT_KEY_HOLD_MS);
    };
    const up = (e: KeyboardEvent): void => {
      if (!keyRef.current) return;
      if (editingRef.current) { keyRef.current = null; clear(); return; }
      const pressed = keyRef.current.code;
      if (!isHotkeyUp(e, pressed)) return;
      const { armed } = keyRef.current;
      keyRef.current = null;
      clear();
      e.preventDefault();
      if (armed) { keyActsRef.current.pttEnd(); return; }
      if (manualRef.current) keyActsRef.current.manualStop();
      else void keyActsRef.current.manualStart();
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", cancel);
    return () => {
      clear();
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", cancel);
    };
  }, []);

  // ---- animation: halo level + waveform ------------------------------------------------------
  useEffect(() => {
    const wave = waveRef.current;
    if (!wave) return;
    const mode = rootRef.current;
    const wctx = wave.getContext("2d");
    if (!wctx) return;
    const px = 1.25;
    const waveBuf = new Float32Array(96);
    let raf = 0;
    let frame = 0;
    const size = (): void => {
      const r = wave.getBoundingClientRect();
      wave.width = Math.max(1, Math.round(r.width * px));
      wave.height = Math.max(1, Math.round(r.height * px));
    };
    size();
    const ro = new ResizeObserver(size);
    ro.observe(wave);
    const draw = (t: number): void => {
      raf = window.requestAnimationFrame(draw);
      if (frame++ & 1) return;
      const phaseNow = phaseRef.current;
      const pal = PALETTE[phaseNow];
      const raw = phaseNow === "listening"
        ? dictation.level()
        : phaseNow === "speaking" ? Math.max(0, playbackLevel()) : -1;
      const target = raw < 0 ? -1 : raw;
      levelRef.current = target < 0
        ? levelRef.current * 0.9
        : target > levelRef.current
          ? levelRef.current + (target - levelRef.current) * 0.45
          : levelRef.current * 0.88 + target * 0.12;
      const lv = Math.min(1, levelRef.current);
      const play = playbackRms();
      playRmsRef.current = play;
      if (play > 0.004) audibleRef.current = Date.now();
      const halo = raw < 0 ? 0.12 + 0.06 * Math.sin(t / 1150) : Math.min(1, lv);
      mode?.style.setProperty("--call-halo-level", halo.toFixed(3));

      const WW = wave.width / px, WH = wave.height / px;
      wctx.setTransform(px, 0, 0, px, 0, 0);
      wctx.clearRect(0, 0, WW, WH);
      let have = false;
      if (phaseNow === "listening") {
        const src = dictation.wave();
        const step = Math.max(1, Math.floor(src.length / waveBuf.length));
        for (let j = 0, i = 0; j < waveBuf.length; j++, i += step) waveBuf[j] = src[i] ?? 0;
        have = true;
      } else if (phaseNow === "speaking") {
        have = playbackWave(waveBuf);
      }
      if (have) {
        const pt = (j: number): { x: number; y: number } => ({
          x: (j / (waveBuf.length - 1)) * WW,
          y: WH / 2 - waveBuf[j] * WH * 1.35,
        });
        wctx.beginPath();
        for (let j = 0; j < waveBuf.length; j++) { const p = pt(j); j ? wctx.lineTo(p.x, p.y) : wctx.moveTo(p.x, p.y); }
        for (let j = waveBuf.length - 1; j >= 0; j--) { const p = pt(j); wctx.lineTo(p.x, WH / 2 - (p.y - WH / 2) * 0.35); }
        wctx.closePath();
        const fill = wctx.createLinearGradient(0, 0, 0, WH);
        fill.addColorStop(0, `rgba(${pal.core[0]},${pal.core[1]},${pal.core[2]},0.05)`);
        fill.addColorStop(0.5, `rgba(${pal.core[0]},${pal.core[1]},${pal.core[2]},0.30)`);
        fill.addColorStop(1, `rgba(${pal.core[0]},${pal.core[1]},${pal.core[2]},0.05)`);
        wctx.fillStyle = fill;
        wctx.fill();
        wctx.beginPath();
        for (let j = 0; j < waveBuf.length; j++) { const p = pt(j); j ? wctx.lineTo(p.x, p.y) : wctx.moveTo(p.x, p.y); }
        wctx.strokeStyle = `rgba(255,255,255,${0.55 + 0.3 * lv})`;
        wctx.lineWidth = 1.7;
        wctx.lineJoin = "round";
        wctx.lineCap = "round";
        wctx.stroke();
      } else {
        wctx.beginPath();
        wctx.moveTo(0, WH / 2);
        wctx.lineTo(WW, WH / 2);
        wctx.strokeStyle = "rgba(255,255,255,0.07)";
        wctx.lineWidth = 1;
        wctx.stroke();
      }
    };
    raf = window.requestAnimationFrame(draw);
    return () => { window.cancelAnimationFrame(raf); ro.disconnect(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reduced]);

  // ---- transcript scroll ---------------------------------------------------------------------
  const onCcScroll = (): void => {
    const el = ccRef.current;
    if (!el) return;
    setCcAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 28);
  };
  const toLatestCc = (): void => {
    const el = ccRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setCcAtBottom(true);
  };
  useEffect(() => {
    if (!ccAtBottom) return;
    const el = ccRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [ccAtBottom, msgs.length, heard, reply, phase]);

  const hint = phase === "listening"
    ? (muted ? "麦克风已静音"
      : heard
        ? "说完点「结束」或「改一改再发」"
        : manual ? "正在听你说，说完点「结束」" : "正在听你说，松开就发出去")
    : phase === "idle" ? "空闲 · 点「开始说话」，或按住说话/快捷键"
      : phase === "speaking" || phase === "thinking" ? "点「打断」就开口，说完再点「结束」"
        : "";

  const canTake = phase === "speaking" || phase === "thinking";
  const dictating = phase === "listening" && !holding && heard.trim().length > 0;

  const pttButton = (
    <button
      type="button"
      className={`call-floor is-ptt${holding ? " on" : ""}`}
      onPointerDown={(e) => { e.preventDefault(); try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not supported */ } void pttStart(); }}
      onPointerUp={(e) => { e.preventDefault(); pttEnd(); }}
      onPointerCancel={() => pttEnd()}
      onLostPointerCapture={() => pttEnd()}
      onContextMenu={(e) => e.preventDefault()}
      aria-pressed={holding}
      disabled={editing}
      title="按住说话，松开就发出去；按住的时候不会自动发送"
      aria-label={holding ? "松开发送" : "按住说话"}
    >
      <IconMic size={17} />
      <span>{holding ? "松开发送" : "按住说话"}</span>
    </button>
  );

  const rightFloor = !holding && manual && (phase === "listening" || heard.trim().length > 0) ? (
    <button
      type="button"
      className="call-floor is-edit"
      onClick={openEdit}
      title="先停麦，把听到的话改一改再发"
      aria-label="改一改再发"
    >
      <IconSend size={17} />
      <span>改一改再发</span>
    </button>
  ) : pttButton;

  const editPanel = editing ? (
    <div className="call-edit-panel" role="dialog" aria-label="改一改再发">
      <textarea
        className="call-edit-input"
        aria-label="修改这句话"
        autoFocus
        value={editText}
        onChange={(e) => setEditText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); sendEdit(); }
          else if (e.key === "Escape") { e.preventDefault(); cancelEdit(); }
        }}
        rows={3}
      />
      <div className="call-edit-actions">
        <button type="button" aria-label="取消修改" onClick={cancelEdit}>取消</button>
        <button type="button" aria-label="发送修改" onClick={sendEdit}>发送</button>
      </div>
    </div>
  ) : null;

  const modesSwitch = (
    <div className="call-modes" role="group" aria-label="通话模式" data-mode={cfg.interruptMode}>
      {INTERRUPT_MODES.map((m) => (
        <button
          key={m.id}
          type="button"
          className={`call-mode-btn ${cfg.interruptMode === m.id ? "on" : ""}`}
          aria-pressed={cfg.interruptMode === m.id}
          title={m.hint}
          onClick={() => { if (m.id !== cfg.interruptMode) applyCfg({ interruptMode: m.id }); }}
        >
          {m.label}
        </button>
      ))}
    </div>
  );

  return createPortal(
    <div
      ref={rootRef}
      className="call-mode"
      data-phase={phase}
      data-mood={faceEmotion ?? undefined}
      data-spoken-mood={spokenMood ?? undefined}
      data-caption="true"
      data-held={held ? "true" : "false"}
      data-unsent={unsent.length > 0 ? "true" : "false"}
      data-tus="false"
      role="dialog"
      aria-modal="true"
      aria-label="实时通话"
      style={{
        "--call-cc-face-scale": cfg.captionFace ? (cfg.captionFaceScale ?? 100) / 100 : 0,
        "--call-cc-face-extra-scale": cfg.captionFace ? Math.max(0, (cfg.captionFaceScale ?? 100) / 100 - 1) : 0,
      } as CSSProperties}
    >
      <button
        type="button"
        className="call-gear"
        onClick={() => setShowCfg(true)}
        aria-label="通话设置"
        title="通话设置"
      >
        <IconSettings size={18} />
      </button>

      {cfg.captionMoodLabel ? (
        <div className="call-mood-label" data-mood={captionMood} aria-hidden="true">
          {TUS_MOOD_LABELS[captionMood]}
        </div>
      ) : null}

      {cfg.captionFace ? (
        <div className="call-cc-face" data-mood={faceMood ?? faceEmotion ?? "neutral"}>
          <span className="call-cc-glow" aria-hidden="true" />
          <TusFace
            phase={phase}
            activity={faceActivity}
            substate={faceSubstate}
            emotion={faceEmotion}
            ticks={toolTicks}
            toolStatus={lastTool?.status ?? ""}
            getLevel={faceLevel}
            onMood={setFaceMood}
          />
        </div>
      ) : null}

      {unsent.length > 0 ? (
        <div className="call-unsent" role="alert" data-count={unsent.length} data-unsure={unsent[0].unsure ? "true" : "false"}>
          <span className="call-unsent-icon" aria-hidden="true">!</span>
          <span className="call-unsent-text" title={unsent[0].text}>
            {unsent[0].unsure ? "未发送" : "排队中"}：
            {unsent[0].text.length > 22 ? `${unsent[0].text.slice(0, 22)}…` : unsent[0].text}
            {unsent.length > 1 ? `（共 ${unsent.length} 条）` : ""}
          </span>
          <button
            type="button"
            className="call-unsent-retry"
            onClick={() => cockpit.sendQueuedNow(sessionId, unsent[0].id)}
            title="立刻重新发送这一条"
          >重发</button>
          <button
            type="button"
            className="call-unsent-drop"
            aria-label="丢弃这条未发出的消息"
            onClick={() => cockpit.dropQueued(sessionId, unsent[0].id)}
          >✕</button>
        </div>
      ) : null}

      <div className="call-cc">
        <div className="call-cc-head">
          <button
            type="button"
            className="call-cc-state"
            onClick={() => { if (manual) manualStop(); else void manualStart(); }}
            title={hint || "点击切换"}
            aria-label={`${PHASE_LABEL[phase]} — ${hint || "点击切换"}`}
          >
            <span className="call-cc-dot" aria-hidden="true" />
            {PHASE_LABEL[phase]}
          </button>
          {modesSwitch}
          <span className="call-cc-n">{msgs.length} 条</span>
        </div>
        <div className="call-cc-list" ref={ccRef} onScroll={onCcScroll} role="log" aria-live="polite">
          <div className="call-cc-inner">
            {renderTranscript && active
              ? renderTranscript({
                msgs,
                sid: sessionId,
                backend: active.info.backend,
                busy: busyNow(active),
                base: active.info.workspace || active.info.cwd,
                speaking: phase === "speaking",
              })
              : null}
            {held && !(phase === "listening" && heard) ? (
              <div className="msg user held" data-held="true">
                <div className="role">YOU</div>
                <div className="bubble">{held}</div>
              </div>
            ) : null}
            {phase === "listening" && heard ? (
              <div className="msg user live">
                <div className="role">YOU</div>
                <div className="bubble">{heard}</div>
              </div>
            ) : null}
            {approvalLine && !err ? <p className="call-cue call-approve" data-cue={approvalLine}>{approvalLine}</p> : null}
            {!approvalLine && cueLine && !err ? <p className="call-cue" data-cue={cueLine}>{cueLine}</p> : null}
            {err ? <p className="call-err">{err}</p> : null}
            {!err && spoken.error ? <p className="call-err">{spoken.error}</p> : null}
            {!err && spoken.note ? <p className="call-note">{spoken.note}</p> : null}
            {(!heard && !held && !msgs.length) ? <p className="call-hint">{hint}</p> : null}
          </div>
        </div>
        {!ccAtBottom ? (
          <button type="button" className="call-cc-latest" onClick={toLatestCc}>回到最新 ↓</button>
        ) : null}
        <div className="call-floor-row">
          <button
            type="button"
            className={`call-floor is-take${manual ? " on" : ""}`}
            onClick={() => { if (manual) manualStop(); else void manualStart(); }}
            disabled={editing}
            title={canTake
              ? "停下它，接着说你的"
              : manual
                ? "说完了，再点一下就发出去"
                : "点一下开始说，说完再点一下发送；不会自己发出去"}
            aria-label={canTake ? "打断" : manual ? "结束" : "开始说话"}
            aria-pressed={manual}
          >
            {canTake ? <IconStop size={17} /> : manual ? <IconSend size={17} /> : <IconMic size={17} />}
            <span>{canTake ? "打断" : manual ? "结束" : "开始说话"}</span>
          </button>
          {rightFloor}
        </div>
      </div>

      {editPanel}

      <canvas ref={waveRef} className="call-wave" aria-hidden="true" />

      <div className="call-controls">
        <button
          type="button"
          className={`call-btn ${muted ? "on" : ""}`}
          onClick={() => void toggleMute()}
          aria-pressed={muted}
          title={muted ? "打开麦克风" : "静音麦克风"}
        >
          {muted ? <IconMicOff size={18} /> : <IconMic size={18} />}
        </button>
        <button type="button" className="call-btn hangup" onClick={hangUp} title="挂断" aria-label="挂断">
          <IconPhoneDown size={20} />
        </button>
        <button type="button" className="call-btn" onClick={onKeyboard} title="改用键盘" aria-label="改用键盘">
          <IconKeyboard size={18} />
        </button>
      </div>

      {showCfg ? (
        <div className="call-sheet" role="dialog" aria-label="通话设置">
          <div className="call-sheet-card">
            <div className="call-sheet-head">
              <span>通话设置</span>
              <button type="button" className="call-sheet-x" onClick={() => setShowCfg(false)} aria-label="关闭设置">
                <IconClose size={16} />
              </button>
            </div>
            <p className="call-sheet-note">
              {cfgErr ? `保存失败：${cfgErr}（已在本机生效）` : "调整立即生效，并保存到服务器（换设备也一样）"}
            </p>
            <p className="call-sheet-warn">
              现在是「按键打断」：它说话的时候麦克风是关的 —— 不识别、不抢话，只在你说完之后才重新打开。
            </p>
            <p className={`call-sheet-echo ${micInfo().echoCancellation === false ? "bad" : ""}`}>
              {micInfo().echoCancellation === false
                ? "回声消除没生效：这台设备只给了原始麦克风"
                : micInfo().echoCancellation === true
                  ? "回声消除：已生效"
                  : "回声消除：这台设备没报告（浏览器语音路径）"}
            </p>
            <label className="call-check">
              <input
                type="checkbox"
                checked={cfg.captionFace}
                onChange={() => applyCfg({ captionFace: !cfg.captionFace })}
                aria-label="字幕里显示表情"
              />
              <span>
                <span className="call-check-name">字幕里显示表情</span>
                <span className="call-check-hint">
                  画面上方居中放一张跟字幕按钮同大的小脸，默认开；嫌占地方可以关掉，纯看文字。
                </span>
              </span>
            </label>
            <label className="call-knob">
              <span>
                <span className="call-knob-name">表情名</span>
                <input
                  type="checkbox"
                  checked={cfg.captionMoodLabel}
                  onChange={(e) => applyCfg({ captionMoodLabel: e.currentTarget.checked })}
                  aria-label="字幕里显示表情名"
                />
              </span>
              <span className="call-knob-hint">
                在字幕左上角用小字显示当前表情的中文名，跟随表情实时变化；默认关。
              </span>
            </label>
            {cfg.captionFace ? (
              <label className="call-knob">
                <span className="call-knob-top">
                  <span className="call-knob-name">表情大小</span>
                  <span className="call-knob-val">{cfg.captionFaceScale}%</span>
                </span>
                <input
                  type="range"
                  min={CALL_RANGE.captionFaceScale[0]}
                  max={CALL_RANGE.captionFaceScale[1]}
                  step={10}
                  value={cfg.captionFaceScale}
                  onChange={(e) => applyCfg({ captionFaceScale: Number(e.target.value) })}
                  aria-label="字幕表情大小"
                />
                <span className="call-knob-hint">
                  100% 就是跟字幕键同大（最小），最高 500%。
                </span>
              </label>
            ) : null}
            <label className="call-check">
              <input type="checkbox" checked={briefOn} onChange={toggleBrief} aria-label="干活期间报进度" />
              <span>
                <span className="call-check-name">干活期间报进度</span>
                <span className="call-check-hint">
                  它去跑工具、深思考的时候，隔一阵用一句话告诉你还在干什么。答案一开始读就闭嘴。
                </span>
              </span>
            </label>
            <div className="call-sheet-foot">
              <button
                type="button"
                className="call-sheet-btn"
                onClick={() => applyCfg({ ...CALL_DEFAULT, interruptMode: cfg.interruptMode })}
              >恢复默认</button>
              <button type="button" className="call-sheet-btn primary" onClick={() => setShowCfg(false)}>完成</button>
            </div>
          </div>
        </div>
      ) : null}

      <p className="sr-only" aria-live="polite">{PHASE_LABEL[phase]}</p>
    </div>,
    document.body,
  );
}

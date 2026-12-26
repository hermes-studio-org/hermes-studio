// 实时通话（live 档）—— 千问 realtime 端到端语音；切到这一档先显示「接通」按钮，点了才建连接。
//
// 语音模型是「嘴」（听/说/打断，由服务端 smart_turn_v2 管），Studio 会话里的 agent 是「脑」：
//   1. 模型通过 function tool `ask_hermes / steer_hermes / cancel_hermes` 把要动手的活交出来；
//   2. 这里桥到既有 `cockpit.sendPrompt()` / `cancel`（和按键通话用同一条会话通道）；
//   3. agent 跑完这一轮，把最终文本包成 `<system>Say this to the user now, word for word…</system>`
//      让前台模型逐字念出来（和官方 elevenlabs 档同款做法：千问没有 force_message）。
// 语音层的往来（用户说的、它念的）只显示在本次通话的字幕里；真正交给会话的请求和 agent 回复照常落库。
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { busyNow, cockpit, type MsgView } from "./state";
import { setCallActive } from "./voice";
import { TusFace } from "./TusFace";
import { activityOf, substateOf, deriveEmotion, stripEmoTags, TUS_MOOD_LABELS, type TusMood, type ToolSubstate } from "./tusMood";
import { speechPlan, wrapUpInstruction } from "./liveSpeech";
import { IconClose, IconKeyboard, IconMic, IconMicOff, IconPhone, IconPhoneDown, IconSettings } from "./Icons";
import { INTERRUPT_MODES, patchCallSettings, useCallSettings, type CallSettings } from "./callSettings";
import { LiveSession, type LivePhase } from "./liveSession";
import { liveCancelledNote, liveFinishedNote, liveIdleNote, liveProgressNote, liveStartNote } from "./liveNotes";
import { LiveVoiceCaptions } from "./liveCaptions";
import { findDelegationRow, findPushbackRow, lastToolTitle, turnResult } from "./liveWatch";
import type { CallPhase } from "./CallMode";

const PHASE_LABEL: Record<LivePhase, string> = {
  idle: "未接通",
  connecting: "正在接通…",
  listening: "在听你说",
  thinking: "思考中…",
  speaking: "正在回答",
  error: "出错了",
};

interface LogEntry { id: string; role: "user" | "assistant"; text: string; }
interface PendingDelegation {
  callId: string;
  baselineUserIdx: number;
  baselineLen: number;
  userIdx?: number;
  sawBusy: boolean;
  submittedAt: number;
  /** 上一次发静默进度注记的时刻（节流，官方同款 12s） */
  progressAt?: number;
  request: string;
}

/** 一条跨会话回推（别的会话被派活后把【完成回推】投回本会话并叫醒一轮）的观察状态。 */
interface PushWatch {
  userIdx: number;
  sawBusy: boolean;
  at: number;
}

/** 委托还在跑时多久给前台一条静默进度注记（官方 `STATUS_NOTE_INTERVAL_S` = 12s）。 */
const PROGRESS_NOTE_MS = 12_000;

/** 把一段长回复按句子切成小段，每段 ≤ max 字，顺序交给前台逐字念。 */

export function LiveCall({ sessionId, onClose, onKeyboard, renderTranscript, pending = 0 }: {
  sessionId: string;
  onClose: () => void;
  onKeyboard: () => void;
  pending?: number;
  renderTranscript?: (p: { msgs: MsgView[]; sid: string; backend: string; busy: boolean; base: string; speaking?: boolean; groupByTurn?: boolean }) => JSX.Element | null;
}): JSX.Element {
  const [cfg] = useCallSettings();
  const [dialed, setDialed] = useState(false);
  const [phase, setPhase] = useState<LivePhase>("idle");
  const phaseRef = useRef<LivePhase>("idle");
  phaseRef.current = phase;
  const [err, setErr] = useState("");
  const [muted, setMuted] = useState(false);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [liveUser, setLiveUser] = useState("");
  const [liveAssistant, setLiveAssistant] = useState("");
  const [showCfg, setShowCfg] = useState(false);
  const [cfgErr, setCfgErr] = useState("");
  const [faceMood, setFaceMood] = useState<TusMood | null>(null);
  const [ccAtBottom, setCcAtBottom] = useState(true);
  const ccRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const liveRef = useRef<LiveSession | null>(null);
  const pendingRef = useRef<PendingDelegation | null>(null);
  /** 跨会话回推的观察游标（见 watcher 第 2 段）：常驻，随挂断/重连清零。 */
  const pushRef = useRef<PushWatch | null>(null);
  const pushCursorRef = useRef<number | null>(null);
  /** 接通时刻（稍放宽）：比这更早落库的回推行是历史，不是这次通话里发生的。 */
  const pushSinceRef = useRef(0);
  /** #152：接通后已给前台模型发过「现在没有任务在跑」的静默注记没有（每次接通发一次）。 */
  const idleNotedRef = useRef(false);
  const logSeq = useRef(0);
  // 正式成行的字幕规则（对齐官方 LiveVoiceCaptions：relayed 不落库、backchannel 丢弃、被打断只留听到的、
  // 被委派接管的用户句丢掉；小闲聊等语音回完再成行）。
  const captionsRef = useRef<LiveVoiceCaptions | null>(null);
  const spansRef = useRef(new Map<string, { s: number; e: number }>());
  // 字幕一成行就立刻写进会话记录（不再攒到挂断批量写：那样时间戳全是挂断时刻、顺序也会堆到末尾）。
  const persistChainRef = useRef<Promise<void>>(Promise.resolve());
  const aliveRef = useRef(true);
  const mutedRef = useRef(false);
  mutedRef.current = muted;

  const view = useSyncExternalStore(cockpit.subscribe, cockpit.getSnapshot);
  const active = view.active?.info.id === sessionId ? view.active : undefined;
  const msgs = active?.msgs ?? [];
  const newest = msgs.length ? msgs[msgs.length - 1] : undefined;
  const lastTool = ((): Extract<MsgView, { kind: "tool" }> | undefined => {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.kind === "tool") return m;
    }
    return undefined;
  })();
  const toolTicks = msgs.reduce((n, m) => n + (m.kind === "tool" ? 1 : 0), 0);
  const runningNow = busyNow(active);

  const applyCfg = (patch: Partial<CallSettings>): void => {
    void patchCallSettings(patch).then(setCfgErr);
  };

  const emitLine = (role: "user" | "assistant", text: string, at?: number): void => {
    if (!text.trim()) return;
    // 正式成行后把现场那一行收掉（无缝衔接：流式行 → 定稿行，定稿行由 renderTranscript 画出），
    // relayed 不在此列。
    if (aliveRef.current) {
      if (role === "user") setLiveUser("");
      else setLiveAssistant("");
    }
    // 串行 POST，保证多句同时成行时落库顺序 = 说的时间顺序；createdAt 用这句开始的时间。
    persistChainRef.current = persistChainRef.current.then(() => fetch(`/api/sessions/${encodeURIComponent(sessionId)}/voice-transcript`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entries: [{ role, text, ...(at ? { at } : {}) }] }),
    }).then(() => undefined).catch(() => {
      // 服务端写失败时至少留在本次通话的字幕里，不让这句凭空消失。
      if (!aliveRef.current) return;
      const id = `live-${++logSeq.current}`;
      setLog((prev) => [...prev.slice(-40), { id, role, text }]);
    }));
  };

  const spanOf = (key: string): { s: number; e: number } => {
    const now = Date.now();
    const cur = spansRef.current.get(key);
    if (cur) { cur.e = now; return cur; }
    const sp = { s: now, e: now };
    spansRef.current.set(key, sp);
    return sp;
  };

  if (!captionsRef.current) {
    captionsRef.current = new LiveVoiceCaptions({
      isSpeaking: () => liveRef.current?.isSpeaking() ?? false,
      emit: (text, speaker, at) => emitLine(speaker === "user" ? "user" : "assistant", text, at),
    });
  }

  /** 把一条后台答案交给前台逐字念（结果播报的公共出口：委托结果、跨会话回推都走这里）。
   *  念完再给一条静默状态注记（官方 Result policy 的配套做法）：用户追问时语音模型知道自己
   *  已经说过这条结果，不必再委派一次或自己重答。 */
  const speakResult = (text: string): void => {
    const session = liveRef.current;
    // 念回的文字要剥掉 `[emo:xxx]`（标记是控制信号，不是内容 —— 前台按 word-for-word 会把它念出来），
    // 并把逐句表情带进 say 队列，让脸随这一句开播切换（#147）。
    // #171: 长答案不再把实质内容整段丢掉只剩指针：先念开头，剩余部分交给前台模型 ≤2 句概括，
    // 说完再念指针；模型不可用/没有剩余时退回确定性头尾切片（liveSpeech 已保证不为 0 实质）。
    const plan = speechPlan(text);
    if (!plan.chunks.length) { session?.say("完成了。"); return; }
    if (plan.truncated && session && plan.headChunks.length && plan.remainder.trim()) {
      for (const chunk of plan.headChunks) session.say(chunk.text, chunk.mood);
      session.wrapUp(wrapUpInstruction(plan.remainder, plan.headText, plan.language));
      session.say(plan.pointer);
    } else {
      for (const chunk of plan.chunks) session?.say(chunk.text, chunk.mood);
    }
    session?.note(liveFinishedNote());
  };

  const finishDelegation = (text: string): void => {
    pendingRef.current = null;
    liveRef.current?.setDelegateBusy(false);
    speakResult(text);
  };

  function handleToolCall(callId: string, name: string, argsJson: string): void {
    const session = liveRef.current;
    if (!session) return;
    let args: Record<string, unknown> = {};
    try { args = JSON.parse(argsJson || "{}") as Record<string, unknown>; } catch { args = {}; }
    const snap = cockpit.getSnapshot();
    const cur = snap.active?.info.id === sessionId ? snap.active : cockpit.byId.get(sessionId);
    const curMsgs: MsgView[] = cur?.msgs ?? [];
    const kinds = curMsgs.map((m) => m.kind);
    const baselineUserIdx = kinds.lastIndexOf("user");
    const baselineLen = curMsgs.length;

    const submit = (request: string): void => {
      // 这个 Hermes 回合接管了用户刚说的话：它自己已经有 prompt 行，「你说」不用再落一条。
      captionsRef.current?.delegated();
      if (aliveRef.current) setLiveUser("");
      // 第 4 个参数是 steer：忙时把话塞进正在跑的那一回合（Hermes steer，不取消重开；ask_hermes 与
      // steer_hermes 同一路 —— 0.55.0 起语音也走 steer，不再 cancel 重开）。
      cockpit.sendPrompt(sessionId, request, [], true, true, "live-call");
      pendingRef.current = {
        callId,
        baselineUserIdx,
        baselineLen,
        sawBusy: false,
        submittedAt: Date.now(),
        request,
      };
      session.setDelegateBusy(true);
      // #152：委托一成立就告诉前台「已经在跑了」，不再靠 12s 空窗期的人设兜底；没这一步时
      // 「没注记」分不清「在跑但还没到进度注记」和「压根没委托」。
      session.note(liveStartNote());
    };

    if (name === "ask_hermes") {
      const request = String(args.request ?? "").trim();
      if (!request) {
        session.sendToolOutput(callId, { status: "error", message: "empty request" }, { respond: true });
        return;
      }
      submit(request);
      session.sendToolOutput(callId, { status: "working", note: "Dispatched to the Studio session; the result will arrive as a system note." }, { respond: true });
      return;
    }
    if (name === "steer_hermes") {
      const message = String(args.message ?? "").trim();
      if (!message) {
        session.sendToolOutput(callId, { status: "error", message: "empty message" }, { respond: true });
        return;
      }
      submit(message);
      session.sendToolOutput(callId, { status: "steered", note: "The running task was steered in place (nothing was cancelled); a new result will arrive." }, { respond: true });
      return;
    }
    if (name === "cancel_hermes") {
      if (busyNow(cockpit.byId.get(sessionId))) cockpit.send({ t: "cancel", sessionId });
      pendingRef.current = null;
      session.setDelegateBusy(false);
      session.note(liveCancelledNote());
      session.sendToolOutput(callId, { status: "cancelled" }, { respond: true });
      return;
    }
    session.sendToolOutput(callId, { status: "error", message: `unknown tool: ${name}` }, { respond: true });
  }
  const toolHandlerRef = useRef(handleToolCall);
  toolHandlerRef.current = handleToolCall;

  // ---- connect / cleanup --------------------------------------------------------------------
  // 进 live 档只显示「接通」按钮，点了才真正建 WS + 开麦（不自动接通，也不会抢麦）。
  useEffect(() => {
    if (!dialed) {
      setPhase("idle");
      return;
    }
    let dead = false;
    aliveRef.current = true;
    setErr("");
    setPhase("connecting");
    setCallActive(true);
    pushSinceRef.current = Date.now() - 2_000;
    idleNotedRef.current = false;
    const reportCall = (on: boolean): void => {
      void fetch("/api/notify/presence", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: on ? sessionId : null, visible: on, call: on }),
      }).catch(() => { /* presence is a hint */ });
    };
    reportCall(true);
    const session = new LiveSession(sessionId, {
      onPhase: (p) => {
        if (dead) return;
        setPhase(p);
        // #152：真实接通（phase 走到 listening 说明 WS 已 ready）时先给一条「现在没有任务在跑」
        // 的注记——用户一上来问进展时前台看的是这条，而不是靠「没注记=还在跑」猜。
        if (p === "listening" && !idleNotedRef.current) {
          idleNotedRef.current = true;
          liveRef.current?.note(liveIdleNote());
        }
      },
      onUserText: (text, final, info) => {
        if (dead) return;
        const key = info?.item || "user";
        if (final) {
          if (!text.trim()) return;
          const sp = spanOf(`u:${key}`);
          setLiveUser(text); // 等 captions 成行（或被 delegated 丢掉）再收掉
          captionsRef.current?.userSaid({ text, item: key, startMs: sp.s, endMs: sp.e });
        } else {
          setLiveUser(text);
          if (text) spanOf(`u:${key}`);
        }
      },
      onAssistantText: (text, final, info) => {
        if (dead) return;
        const key = info?.item || "assistant";
        if (final) {
          // relayed 的答案已经在聊天记录（renderTranscript）里，现场行直接收掉；语音自己的话等成行再收。
          if (!text.trim()) { setLiveAssistant(""); return; }
          const sp = spanOf(`a:${key}`);
          setLiveAssistant(info?.relayed ? "" : text);
          captionsRef.current?.voiceSaid({ text, item: key, relayed: info?.relayed, startMs: sp.s, endMs: sp.e });
        } else {
          // relayed = 正在念后台答案：全文已经在聊天记录（renderTranscript）的 agent 行里，
          // 现场行不再重复流式显示一遍（#148 L2）。
          if (!info?.relayed) setLiveAssistant(text);
          if (text) spanOf(`a:${key}`);
        }
      },
      onAssistantCut: (item, heard) => {
        if (!dead) captionsRef.current?.voiceCut(item, heard);
      },
      onMood: (mood) => {
        if (!dead) setFaceMood(mood);
      },
      onToolCall: (callId, name, args) => {
        if (!dead) toolHandlerRef.current(callId, name, args);
      },
      onError: (message) => { if (!dead) setErr(message); },
      onClosed: (reason) => {
        if (dead) return;
        pendingRef.current = null;
        setErr(`连接已断开：${reason}。可点「重新接通」再试。`);
        setPhase("error");
      },
    });
    liveRef.current = session;
    // QA seam (no user-visible surface): lets a sweep drive a text turn without a microphone.
    if (typeof window !== "undefined") {
      (window as unknown as { __liveCall?: unknown }).__liveCall = {
        model: () => session,
        sendText: (text: string) => session.sendText(text),
        speakResult: (text: string) => speakResult(text),
      };
    }
    void session.start().catch((e) => {
      if (dead) return;
      setErr(String((e as Error)?.message ?? e));
      setPhase("error");
    });
    return () => {
      dead = true;
      aliveRef.current = false;
      pendingRef.current = null;
      pushRef.current = null;
      pushCursorRef.current = null;
      session.close();
      if (liveRef.current === session) liveRef.current = null;
      if (typeof window !== "undefined") delete (window as unknown as { __liveCall?: unknown }).__liveCall;
      setCallActive(false);
      reportCall(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, dialed, retryTick]);

  // ---- background-result watcher ------------------------------------------------------------
  // 两件都在这条 400ms 的轮询里：
  //   (1) 本次实时委托（ask_hermes / steer_hermes）的那一轮 —— 认 `via: "live-call"` 的 prompt 行，
  //       忙的时候发静默进度注记，忙完了把最后一条 agent 文本念出来；
  //   (2) 跨会话回推 —— 后台会话把活派给别的会话（`session send --reply-on-done`），对方完成会投
  //       【完成回推】叫醒本会话一轮。那也是一次后台结果，同样念出来；以前只有 (1)，所以通话里
  //       对回推完全失明（派活那句「已派活」念完，真正的结果没人念）。
  useEffect(() => {
    const iv = window.setInterval(() => {
      if (!aliveRef.current) return;
      const session = liveRef.current;
      if (!session) return;
      const snap = cockpit.getSnapshot();
      const cur = snap.active?.info.id === sessionId ? snap.active : cockpit.byId.get(sessionId);
      const arr: MsgView[] = cur?.msgs ?? [];
      const running = busyNow(cur);
      const now = Date.now();

      // (1) 本次实时委托
      const p = pendingRef.current;
      if (p) {
        if (arr.length <= p.baselineLen) {
          if (running) p.sawBusy = true;
        } else {
          if (running) p.sawBusy = true;
          if (p.userIdx === undefined) {
            const i = findDelegationRow(arr, p.baselineUserIdx);
            if (i >= 0) p.userIdx = i;
          }
          if (p.userIdx !== undefined) {
            if (running) {
              // 静默进度注记（官方 STATUS_NOTE_INTERVAL 同款，12s 一次）：persona 里写着「被问进展时
              // 用最新状态注记自己一句话答」，没有注记它只能干说「还在跑」。不念、不触发回复。
              if (now - (p.progressAt ?? p.submittedAt) >= PROGRESS_NOTE_MS) {
                p.progressAt = now;
                const step = lastToolTitle(arr, p.userIdx);
                session.note(liveProgressNote(step));
              }
            } else {
              const userAt = (arr[p.userIdx] as { at?: number }).at ?? p.submittedAt;
              if (p.sawBusy || now - Math.max(p.submittedAt, userAt) >= 2500) {
                const r = turnResult(arr, p.userIdx);
                if (r) finishDelegation(r.kind === "agent" ? r.text : `出了点问题：${r.text}`);
                else if (now - p.submittedAt > 4000) finishDelegation("这一轮没有返回文字内容。");
              }
            }
          }
        }
      }

      // (2) 跨会话回推：常驻游标（第一次 tick 把挂载前的历史全跳过，只认新到的）。
      if (pushCursorRef.current === null) pushCursorRef.current = -1;
      let push = pushRef.current;
      if (!push) {
        const i = findPushbackRow(arr, pushCursorRef.current, pushSinceRef.current);
        if (i >= 0) {
          pushCursorRef.current = i;
          push = { userIdx: i, sawBusy: running, at: now };
          pushRef.current = push;
        }
      }
      if (push) {
        if (running) push.sawBusy = true;
        const userAt = (arr[push.userIdx] as { at?: number } | undefined)?.at ?? push.at;
        if (!running && (push.sawBusy || now - userAt >= 2500)) {
          const r = turnResult(arr, push.userIdx);
          if (r) {
            pushRef.current = null;
            speakResult(r.kind === "agent" ? r.text : `出了点问题：${r.text}`);
          } else if (now - push.at > 4000) {
            pushRef.current = null;
            speakResult("这一轮没有返回文字内容。");
          }
        }
      }
    }, 400);
    return () => window.clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // ---- halo level animation (same CSS variable the cascade call drives) -----------------------
  useEffect(() => {
    let raf = 0;
    let frame = 0;
    let smooth = 0;
    const tick = (): void => {
      raf = window.requestAnimationFrame(tick);
      if (frame++ & 1) return;
      const raw = liveRef.current?.getLevel() ?? 0;
      smooth = raw > smooth ? smooth + (raw - smooth) * 0.45 : smooth * 0.88 + raw * 0.12;
      const p = phaseRef.current;
      const halo = p === "speaking" || p === "listening" ? Math.min(1, smooth) : 0.12 + 0.06 * Math.sin(Date.now() / 1150);
      rootRef.current?.style.setProperty("--call-halo-level", halo.toFixed(3));
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, []);

  // 退出通话（挂断 / 切回按键档 / 关闭覆盖层）时，把成行的语音文字落库。
  useEffect(() => () => {
    captionsRef.current?.flush();
    captionsRef.current?.dispose();
  }, [sessionId]);

  // ---- scroll follow -------------------------------------------------------------------------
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
  }, [ccAtBottom, msgs.length, log.length, liveUser, liveAssistant, phase]);

  const toggleMute = (): void => {
    const next = !muted;
    setMuted(next);
    liveRef.current?.setMuted(next);
  };

  const hangUp = (): void => {
    captionsRef.current?.flush();
    liveRef.current?.close();
    onClose();
  };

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
  const faceEmotion: TusMood | null = useMemo(() => {
    const lastAgent = [...msgs].reverse().find((m) => m.kind === "agent");
    const text = lastAgent?.kind === "agent" ? stripEmoTags(lastAgent.text) : "";
    return text ? deriveEmotion(text) : null;
  }, [msgs]);
  const captionMood: TusMood = faceMood ?? faceEmotion ?? "idle";
  const faceLevel = (): number => {
    const g = liveRef.current?.getLevel() ?? 0;
    return Number.isFinite(g) ? Math.max(0, Math.min(1, g)) : 0;
  };

  const connected = dialed && phase !== "idle" && phase !== "error";
  const callPhase: CallPhase = phase === "connecting" ? "connecting" : phase;

  const modesSwitch = (
    <div className="call-modes" role="group" aria-label="通话模式" data-mode="live">
      {INTERRUPT_MODES.map((m) => (
        <button
          key={m.id}
          type="button"
          className={`call-mode-btn ${m.id === "live" ? "on" : ""}`}
          aria-pressed={m.id === "live"}
          title={m.hint}
          onClick={() => { if (m.id !== "live") applyCfg({ interruptMode: m.id }); }}
        >
          {m.label}
        </button>
      ))}
    </div>
  );

  const hint = phase === "connecting" ? "正在连接实时语音…"
    : phase === "listening" ? "直接开口说话，随时打断它"
      : phase === "thinking" ? "它在替你办事，可以插话"
        : phase === "speaking" ? "直接开口就能打断它"
          : "";

  const callCount = msgs.length + log.length;

  return createPortal(
    <div
      ref={rootRef}
      className="call-mode"
      data-phase={callPhase}
      data-caption="true"
      data-live="true"
      data-connected={connected ? "true" : "false"}
      data-tus="false"
      role="dialog"
      aria-modal="true"
      aria-label="实时通话"
      style={{
        "--call-cc-face-scale": cfg.captionFace ? (cfg.captionFaceScale ?? 100) / 100 : 0,
        "--call-cc-face-extra-scale": cfg.captionFace ? Math.max(0, (cfg.captionFaceScale ?? 100) / 100 - 1) : 0,
      } as CSSProperties}
    >
      <button type="button" className="call-gear" onClick={() => setShowCfg(true)} aria-label="通话设置" title="通话设置">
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
            phase={callPhase}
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

      <div className="call-cc">
        <div className="call-cc-head">
          <span className="call-cc-state" title={hint || "实时语音"}>
            <span className="call-cc-dot" aria-hidden="true" />
            {PHASE_LABEL[phase]}
          </span>
          {modesSwitch}
          <span className="call-cc-n">{connected ? `${callCount} 条` : ""}</span>
        </div>
        {!connected ? (
          <div className="call-dial-panel">
            <div className="call-dial-icon" aria-hidden="true"><IconPhone size={30} /></div>
            <p className="call-dial-title">实时通话</p>
            <p className="call-dial-hint">实时语音端到端接管听和说；点一下接通，接通后直接说话即可。</p>
            {err ? <p className="call-err" role="alert">{err}</p> : null}
            <button
              type="button"
              className="call-dial-btn"
              onClick={() => {
                if (dialed) { setPhase("connecting"); setRetryTick((n) => n + 1); }
                else setDialed(true);
              }}
              aria-label={dialed ? "重新接通" : "接通"}
            >
              <IconPhone size={26} />
              <span>{dialed ? "重新接通" : "接通"}</span>
            </button>
            <button type="button" className="call-dial-close" onClick={onClose}>关闭</button>
          </div>
        ) : (
        <>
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
                groupByTurn: true,
              })
              : null}
            {log.map((m) => (
              <div key={m.id} className={`msg ${m.role} live`} data-live="true">
                <div className="role">{m.role === "user" ? "YOU" : "HERMES"}</div>
                <div className="bubble">{m.text}</div>
              </div>
            ))}
            {liveUser ? (
              <div className="msg user live">
                <div className="role">YOU</div>
                <div className="bubble">{liveUser}</div>
              </div>
            ) : null}
            {liveAssistant ? (
              <div className="msg agent live">
                <div className="role">HERMES</div>
                <div className="bubble">{liveAssistant}</div>
              </div>
            ) : null}
            {err ? <p className="call-err" role="alert">{err}</p> : null}
            {(!msgs.length && !log.length && !liveUser && !liveAssistant && !err) ? <p className="call-hint">{hint}</p> : null}
          </div>
        </div>
        {!ccAtBottom ? (
          <button type="button" className="call-cc-latest" onClick={toLatestCc}>回到最新 ↓</button>
        ) : null}
        </>
        )}
      </div>

      {connected ? (
        <div className="call-controls">
          <button
            type="button"
            className={`call-btn ${muted ? "on" : ""}`}
            onClick={toggleMute}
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
      ) : null}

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
              现在是「实时通话」：实时语音端到端接管听和说，开口就能打断；要动手的事它交给这个会话里的 agent 去做，
              做完用语音念给你听。戴耳机效果最好，外放串音可能被当成你插话。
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
                <span className="call-check-hint">画面上方居中放一张跟字幕按钮同大的小脸，默认开。</span>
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
              <span className="call-knob-hint">在字幕左上角用小字显示当前表情的中文名，默认关。</span>
            </label>
            {cfg.captionFace ? (
              <label className="call-knob">
                <span className="call-knob-top">
                  <span className="call-knob-name">表情大小</span>
                  <span className="call-knob-val">{cfg.captionFaceScale}%</span>
                </span>
                <input
                  type="range"
                  min={100}
                  max={500}
                  step={10}
                  value={cfg.captionFaceScale}
                  onChange={(e) => applyCfg({ captionFaceScale: Number(e.target.value) })}
                  aria-label="字幕表情大小"
                />
                <span className="call-knob-hint">100% 就是跟字幕键同大（最小），最高 500%。</span>
              </label>
            ) : null}
            <div className="call-sheet-foot">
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

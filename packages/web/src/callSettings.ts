// The call's thresholds, as operator settings.
//
// Why these are settings at all: every number in the conversation loop is
// environment-dependent. A phone lying on a table leaks its own loudspeaker straight back
// into its own microphone, so "loud enough to interrupt" is a completely different number
// there than it is on a headset, and a quiet room and a cafe disagree about how short a
// sentence may be before it is just noise. The defaults are the shipped compromise; the
// panel exists because only the person in the room can pick.
//
// Storage: the SERVER is the source of truth (shared with the settings page and across
// devices), mirrored into localStorage so the first frame of a call has real numbers
// instead of the defaults — the same dance theme.ts does.
import { useSyncExternalStore } from "react";

export type InterruptMode = "voice" | "button" | "keyword";

export interface CallSettings {
  /** WHO gets to interrupt the agent. This one is a SWITCH ON THE CALL, not a knob in the panel:
   *  it changes with the room (a phone on a table hears itself), so it has to be one tap away
   *  WHILE the call is misbehaving — digging into a sheet to flip a mode is the wrong gesture.
   *  The orb tap works in both modes; it is the one control that always means "the floor is mine". */
  interruptMode: InterruptMode;
  /** HOW EASY it is to talk over the reply, 0..100 (high = easy). The panel is a sensitivity
   *  because that is what an operator can reason about; the mic level it maps to is
   *  `bargeLevelOf` below. The first version stored the raw level, which made "灵敏度 80%"
   *  mean "you have to shout" — a control that says the opposite of what it does. */
  bargeSensitivity: number;
  /** how long that level must hold before the floor changes hands (ms) */
  bargeMs: number;
  /** silence that ends the operator's sentence (ms) */
  silenceMs: number;
  /** an automatic send shorter than this many characters is dropped (1 = no limit) */
  minChars: number;
  /** 关键词打断 (opt-in, `interruptMode: "keyword"`): the utterance that has to be HEARD before the
   *  floor changes hands — e.g. 「小灵」. The shipped default is 摇摇 because Tus mode forces
   *  keyword interruption: with an empty starter the mode was inert until the operator configured
   *  it. Clearing the field still means "inert" — that stays a deliberate choice. */
  wakePhrase: string;
  /** 字幕视图：把通话页切成可读的聊天记录。这是操作者的选择，跟其它 call 旋钮一样由服务端保存
   *  （2026-11-29：以前只写 localStorage，换入口/换设备就丢，读起来像"没记住"）。浏览器只留
   *  首帧镜像，旧键在 loadServerCallSettings 里一次性上迁。 */
  caption: boolean;
  /** 字幕视图里的小表情：默认开。字幕视图把球藏到玻璃后面，这张小脸是「它还在、它在回应」的
   *  唯一活信号；画面上方水平居中、跟字幕键同尺寸，不占布局。关掉就纯文字，跟其它通话偏好一样存服务端。 */
  captionFace: boolean;
  /** 字幕视图左上角的小字表情名：默认关。表情本身会动，但图标读不出「它现在是哪种情绪」；
   *  开关只影响这行文字，跟小脸开关彼此独立，同样存服务端（换设备不丢）。 */
  captionMoodLabel: boolean;
  /** 小表情相对字幕键的百分比。100 = 跟字幕键同大（最小），往上只放大这张小脸；
   *  舞台大表情不跟这个值走。范围由 CALL_RANGE 和服务端共同约束。 */
  captionFaceScale: number;
}

export const CALL_DEFAULT: CallSettings = {
  // 语音打断 retired (2026-11-21): too hard to get right, and the operator chose to keep only
  // keyword + button. Old installs still carry `voice` in storage, so normalizeCall maps it here.
  // 按键打断 is the shipped default (2026-11-29): it is the mode that never listens when it should
  // not — no mic open just because a call started, no self-interruption from a phone's own speaker.
  interruptMode: "button", bargeSensitivity: 60, bargeMs: 300, silenceMs: 1500, minChars: 3,
  // 扶摇的摇. Matching strips spaces/punctuation/case, so 「摇 摇」 and 「摇摇，」 both fire.
  wakePhrase: "摇摇",
  caption: true,
  captionFace: true,
  captionMoodLabel: false,
  captionFaceScale: 100,
};

/** The switch's ends, in the operator's words, LEFT → RIGHT. 按键打断 comes first because it is
 *  the default and the one that behaves honestly when the room is noisy; 关键词打断 is the opt-in
 *  hands-free mode. 语音打断 is deliberately NOT here any more — the frontend offers exactly these
 *  two; the `voice` type value is kept only so stored legacy rows can be migrated (see normalizeCall)
 *  without breaking the shared/server type. */
export const INTERRUPT_MODES: { id: InterruptMode; label: string; hint: string }[] = [
  { id: "button", label: "按键打断", hint: "只认按钮：它说话的时候麦克风关着，不识别、不抢话——外放串音、环境吵的时候用它" },
  { id: "keyword", label: "关键词打断", hint: "要先说出你设的那句话才算打断（设了唤醒词才生效），不用碰屏幕" },
];

/** Old shipped wake phrase. An untouched install that still carries it must adopt 摇摇, otherwise
 *  a fresh boot would sit in keyword mode with a phrase the operator never typed. */
const LEGACY_WAKE_PHRASE = "hi, Tus";

/** The NUMERIC knobs (slider ends live here). `interruptMode` is a three-way choice and
 *  `wakePhrase` is text, so neither is a slider. */
export type CallKnobKey = Exclude<keyof CallSettings, "interruptMode" | "wakePhrase" | "caption" | "captionFace" | "captionMoodLabel">;

/** The slider ends. The server validates against the same ranges (settings.ts CALL_RANGE). */
export const CALL_RANGE: Record<CallKnobKey, [number, number]> = {
  bargeSensitivity: [0, 100],
  bargeMs: [100, 1000],
  silenceMs: [400, 4000],
  minChars: [1, 20],
  captionFaceScale: [100, 500],
};

/** One row per knob: the panel renders straight off this, so a new knob is one entry. */
export interface CallKnob {
  key: CallKnobKey;
  label: string;
  /** how to read the number back to the operator */
  show: (v: number) => string;
  /** the slider's two ends, in the operator's words (left → right) */
  ends: [string, string];
  hint: string;
}

export const CALL_KNOBS: CallKnob[] = [
  {
    /** voice mode only: with the interrupt on the button there is no threshold to tune */
    key: "bargeSensitivity",
    label: "抢话灵敏度",
    show: (v) => `${Math.round(v)}%`,
    ends: ["迟钝", "灵敏"],
    hint: "越高越容易打断它（100% 最灵敏）。手机外放容易串音，串音频繁就调低一点",
  },
  {
    key: "bargeMs",
    label: "抢话持续时间",
    show: (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)} 秒` : `${v} 毫秒`),
    ends: ["快", "稳"],
    hint: "要连续这么大声才算抢话",
  },
  {
    key: "silenceMs",
    label: "说完停顿",
    show: (v) => `${(v / 1000).toFixed(1)} 秒`,
    ends: ["快", "慢"],
    hint: "静音这么久就算你说完了，自动把话发出去；怕被提前截断就用「按住说话」",
  },
  {
    key: "minChars",
    label: "最少字数",
    show: (v) => (v <= 1 ? "不限制" : `${v} 字`),
    ends: ["1", "20"],
    hint: "自动发送时少于这个字数不发送（1 = 不限制）；点一下圆球是明确指令，照发。默认 3 字，挡掉语气词和噪音",
  },
];

/** The panel's sensitivity → the quietest microphone RMS that can count as speech at all.
 *  It is a FLOOR (is anybody there), never the whole test: whether a voice is allowed to take the
 *  floor from a talking agent is decided by comparing it to what we are playing (`isBargeEvidence`).
 *  0 % → 0.030 (a raised voice), 100 % → 0.006 (a murmur). Deliberately linear: a control, not an
 *  instrument. */
export function bargeFloorRms(sensitivity: number): number {
  const s = Math.min(100, Math.max(0, Number(sensitivity)));
  // 0 % → 0.083 RMS (a raised voice), 60 % → ≈0.033 (speech aimed at the device),
  // 100 % → 0.008 (a murmur). Curved rather than linear because the ear is: the top of the
  // slider has to reach room-level speech, the bottom has to keep out a passing conversation.
  return 0.008 + 0.075 * Math.pow(1 - s / 100, 1.2);
}

/** How loud our own loudspeaker can be in the microphone, as a MULTIPLE of the playback RMS.
 *
 *  Both sides of this ratio are now measured in their own units (`levelRms` / `playbackRms`), so
 *  the numbers mean what they say — which they did not before: the old pair were ×6 and ×4 boosted
 *  and clamped at 1, so a loud reply pinned BOTH meters to 1.0 and the gate's bar (0.45 × 1.0)
 *  could never be cleared by a human voice. That is why 语音打断 "never fired" on a real call
 *  while the QA sweep, which drives a level straight through the seam, always passed.
 *
 *   · `raw` (no echo cancellation): the speaker is louder in the microphone than it is in the mix,
 *     so the operator has to be audibly above the reply — 1.4×.
 *   · `aec` (cancellation on): most of the echo is gone; what is left is residual + the room. */
export const ECHO = { aec: 0.55, raw: 1.4 } as const;

/** …and the primary proof: a voice is a STEP over the echo's own level.
 *
 *  Echo is steady — it is a copy of what we are playing — while a person speaking over it adds on
 *  top, so the microphone jumps well above the level the echo alone was producing. `baseRms` is
 *  that level, learned by the call while the gate is closed (see the loop in CallMode). This is
 *  the double-talk test, done with the reference signal we already have, and it is the ONLY proof
 *  that survives an echo canceller that reports success without cancelling anything (a vendor
 *  WebView does exactly that — and there the "louder than the reply" comparison is a lie). */
export const ECHO_RISE = 1.6;

/** One frame of evidence for "the operator is talking over the reply".
 *
 *  `baseRms` = the echo's own level from earlier in THIS clip (0 = not learned yet). Until it is
 *  learned, the only available test is the absolute one against the playback; once it is, a rise
 *  over the echo is what counts, because that number is measured in this room, on this speaker,
 *  through this microphone — no assumption about an echo canceller at all. */
export function isBargeEvidence(
  micRms: number,
  playRms: number,
  baseRms: number,
  sensitivity: number,
  aecOn: boolean,
): boolean {
  if (!(micRms > bargeFloorRms(sensitivity))) return false;
  // Nothing of ours is playing: no echo can explain a voice, so the floor is the whole test.
  if (!(playRms > 0.002)) return true;
  if (baseRms > 0.002) return micRms > baseRms * ECHO_RISE;
  return micRms > playRms * (aecOn ? ECHO.aec : ECHO.raw);
}

/** Ignore the microphone for this long after a sentence STARTS. Two things live here: the attack
 *  transient of the clip itself (a click through the speaker reads as a spike) and, on devices
 *  whose echo canceller needs a moment to converge, the first frames of its own reference. */
export const BARGE_GRACE_MS = 600;

/** …and for this long after a barge lands, so the tail of the interruption (and the recogniser
 *  catching up) cannot fire a second one. */
export const BARGE_COOLDOWN_MS = 900;

const KEY = "hermes-studio.call";
/** 旧版把字幕单独存在独立键里：改名（agentus → hermes-studio）只换了键名却没搬值，于是老安装
 *  里一颗真按出来的「开字幕」从此没人读，表现就是「点过又变回没字幕」。两个键都吃：读到后
 *  **删掉旧键**（删除本身就是一次性标记），并把值推到服务端；之后只读 callSettings 的镜像。 */
const LEGACY_CAPTION_KEYS = ["agentus.call.caption", "hermes-studio.call.caption"];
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
  // 语音打断 retired: an old row that still says `voice` must not open in a mode the UI no longer
  // offers (no button would be highlighted and no barge path could ever be chosen). Map it to the
  // default; every real choice (keyword/button) passes through untouched.
  const mode = r.interruptMode;
  if (mode === "voice") out.interruptMode = "button";
  else if (INTERRUPT_MODES.some((m) => m.id === mode)) out.interruptMode = mode as InterruptMode;
  for (const k of NUMERIC) if (k in r) out[k] = clamp(k, r[k]);
  if (typeof r.caption === "boolean") out.caption = r.caption;
  if (typeof r.captionFace === "boolean") out.captionFace = r.captionFace;
  if (typeof r.captionMoodLabel === "boolean") out.captionMoodLabel = r.captionMoodLabel;
  if ("wakePhrase" in r) {
    // Only the OLD shipped phrase is migrated; a phrase the operator actually typed survives.
    out.wakePhrase = r.wakePhrase === LEGACY_WAKE_PHRASE ? CALL_DEFAULT.wakePhrase : normalizeWakePhrase(r.wakePhrase);
  }
  return out;
}

/** The wake phrase as it is stored: trimmed, single-spaced, at most 24 characters. Long enough for
 *  「hey agent」 or 「小灵同学」, short enough that it cannot become a sentence. */
export function normalizeWakePhrase(raw: unknown): string {
  // Code points, not UTF-16 units: `slice(0, 24)` counts an emoji as two and can cut one in half,
  // leaving a lone surrogate that SQLite stores as U+FFFD — a wake phrase silently corrupted.
  const kept = [...String(raw ?? "").replace(/\s+/g, " ").trim()].slice(0, WAKE_MAX).join("");
  // A phrase made only of symbols (emoji, «★») strips to nothing in `matchesWakePhrase`, so it could
  // never fire — it would sit in the panel looking configured while the mode did nothing. Store the
  // empty string instead: the panel then says 「未设置」, which is the truth.
  return kept.replace(/[\s\p{P}\p{S}]/gu, "") === "" ? "" : kept;
}

/** Longest wake phrase, in code points. Enforced identically on both sides (server settings.ts). */
export const WAKE_MAX = 24;

/** Does `heard` contain the wake phrase? Compared on a **stripped** form on both sides — no spaces,
 *  no punctuation, no case — because a recogniser writes 「小 灵」, 「小灵，」 and 「小灵。」 for the
 *  same two syllables, and the operator should not have to guess which one it chose today. */
export function matchesWakePhrase(heard: string, phrase: string): boolean {
  const norm = (s: string): string => String(s ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
  const needle = norm(phrase);
  if (!needle) return false;                     // no phrase set: the mode is inert, not "always on"
  return norm(heard).includes(needle);
}

/** How recently the wake phrase must have been HEARD. The recogniser only appends during a relay, so
 *  a hit from earlier in the reply would otherwise stay armed for its whole tail and fire on the next
 *  gap between sentences — 「它念到一半忽然自己停了」 with nothing said. */
export const WAKE_FRESH_MS = 2500;

/**
 * The 关键词 decision as one pure function — every leg kills a specific false positive, and none of
 * them can be checked without a microphone, so they are checked here instead:
 *  · `own`      — the sentence the speaker is reading right now. Our loudspeaker plays into this
 *                 microphone, so a phrase the AGENT said arrives as if the operator said it;
 *  · fresh      — see WAKE_FRESH_MS;
 *  · graceOpen  — attack transient + echo convergence at the start of a clip;
 *  · evidence   — where our output level is measurable, a real voice rises over the echo and a leak
 *                 does not. **Unmeasurable (-1) is not evidence**: it only means the browser voice
 *                 cannot be tapped, and then the guards above are what is left.
 */
export function wakeArmed(o: {
  heard: string;
  own: string;
  heardAgoMs: number;
  phrase: string;
  graceOpen: boolean;
  evidence: boolean;
  playRms: number;
  muted: boolean;
}): boolean {
  if (o.muted || !o.heard || !o.phrase) return false;
  if (!o.graceOpen) return false;
  if (!(o.heardAgoMs <= WAKE_FRESH_MS)) return false;
  if (o.own && matchesWakePhrase(o.own, o.phrase)) return false;
  if (!matchesWakePhrase(o.heard, o.phrase)) return false;
  return true;
}

function legacyCaptionOn(): boolean {
  try { return LEGACY_CAPTION_KEYS.some((k) => localStorage.getItem(k) === "1"); }
  catch { return false; }
}
function clearLegacyCaption(): void {
  try { for (const k of LEGACY_CAPTION_KEYS) localStorage.removeItem(k); } catch { /* private mode */ }
}

function loadLocal(): CallSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Record<string, unknown> | null;
    const out = normalizeCall(raw);
    // 首帧镜像：老用户只有一个独立键里有「开字幕」，服务端还没回话时先按它画，
    // 别让一个真选择在第一帧闪没。真正的上迁（写回服务端）在 loadServerCallSettings 里做。
    if (typeof raw?.caption !== "boolean" && legacyCaptionOn()) out.caption = true;
    return out;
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

/** 串行化持久化写：并发编辑时只有最后一次真正落到服务端。旧键迁移的 `caption:true` 和用户
 *  刚点掉的 `caption:false` 若各自发一发 PUT，到达顺序决定胜负——晚到的迁移会把真选择翻回去。 */
let writeChain: Promise<void> = Promise.resolve();
let writeSeq = 0;

/** Apply now, persist to the server, report a failure as a string (never throw: the knobs
 *  are live in the running call, and a failed round trip must not freeze the panel). */
export async function patchCallSettings(patch: Partial<CallSettings>): Promise<string> {
  const seq = ++writeSeq;
  const next = normalizeCall({ ...current, ...patch });
  setCurrent(next);
  // 显式写过字幕后旧键就成了定时炸弹：镜像里已经有 boolean caption，下次启动不会再读旧键，
  // 留着它只会在别处被当成"真按出来的开字幕"再上迁一次。
  if (typeof patch.caption === "boolean") clearLegacyCaption();
  const previous = writeChain;
  let release!: () => void;
  writeChain = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    if (seq !== writeSeq) return ""; // 被更新的编辑取代：本地已是最新值，这一发不必上线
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

/** Ask the server for the saved thresholds and adopt them. */
export async function loadServerCallSettings(): Promise<void> {
  try {
    const res = await fetch("/api/settings", { credentials: "same-origin" });
    if (!res.ok) return;
    const payload = (await res.json()) as { call?: Record<string, unknown> };
    const legacyOn = legacyCaptionOn();
    const serverHasCaption = typeof payload.call?.caption === "boolean";
    // 旧键为真而服务端还没有显式值时：adopt 阶段就带上 caption:true，别让服务端的 false
    // 闪一帧、更别把那个 false 写进镜像（迁移失败时它会让旧键在下次启动永久失效）。
    // 服务端已有 boolean（包括别的设备刚关掉）时服务端是权威，只清旧键，绝不反向覆盖。
    if (legacyOn && !serverHasCaption) {
      adoptServerCall({ ...payload.call, caption: true });
      await patchCallSettings({ caption: true });
    } else {
      adoptServerCall(payload.call);
      if (legacyOn) clearLegacyCaption();
    }
  } catch {
    /* offline / not logged in: the cached numbers stand */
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

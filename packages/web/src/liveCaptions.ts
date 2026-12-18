/**
 * 实时通话字幕的「成行 / 落库」规则，对齐 Hermes 官方桌面端
 * `apps/desktop/src/app/chat/composer/hooks/live-voice-captions.ts`：
 *
 * - 每句话一行：语音行到声音停下来（或厂商开了新的 reply item）算一句；用户行一次说话算一句。
 *   两个人同时说（全双工）互不打断。
 * - 谁替谁说话看来源，不看措辞：transport 标了 `relayed` 的语音行（Hermes 的答案、念卡片、
 *   长回答的尾巴——这些本来就在聊天记录里）永远不成行、不落库。中途被塞进 relayed 文本时，
 *   先把语音自己那句说完。
 * - backchannel（用户在说话时语音插的「嗯嗯」）不成行；短感叹只丢那一句，后面语音自己说的
 *   另起一行；对用户已经说完的话的短回复保留。
 * - 被用户打断的回答只保留用户真正听到的字（`voiceCut`）。
 * - 用户的话要等语音回它（或委派落地）或 UNANSWERED_HOLD_MS 后才成行；被 Hermes 回合接管
 *   的话（`delegated()`：一次请求本来就落成 prompt 行）丢掉；剩下的变成「你说」行，排在
 *   语音的回复之前。
 */
export interface LiveTranscriptFragment {
  text: string;
  /** 厂商的 item（语音）或用户这一句的 utterance/item id */
  item?: string;
  utterance?: string;
  relayed?: boolean;
  startMs: number;
  endMs: number;
}

export interface LiveVoiceCaptionsOptions {
  /** 一句话成行（语音自己的话，或 `speaker === "user"` 的「你说」）；at = 这句开始的时间 */
  emit: (text: string, speaker?: "user", at?: number) => void;
  /** 语音还在出声（用来等它真正说完再成行） */
  isSpeaking: () => boolean;
}

interface Line {
  kind: "heard" | "said";
  key?: string;
  overlaps?: string;
  relayed: boolean;
  startMs: number;
  endMs: number;
  text: string;
  backchannel?: boolean;
}

type TimerName = "heardTimer" | "releaseTimer" | "saidTimer";

const REPLY_GRACE_MS = 1_500;
const UNANSWERED_HOLD_MS = 15_000;
const SAID_SETTLE_MS = 1_200;
const HEARD_SETTLE_MS = 1_600;
const BACKCHANNEL_WORDS = 3;
const RELAY_GAP_MS = 500;

const WORD_RE = /[\p{L}\p{N}]/u;
const SENTENCE_END_RE = /[.!?。！？]["'”’)\]]*(?:\s|$)/u;
const ENDS_SENTENCE_RE = /[.!?。！？]["'”’)\]]*\s*$/u;

function isInterjection(text: string): boolean {
  return ENDS_SENTENCE_RE.test(text) && text.trim().split(/\s+/).length <= BACKCHANNEL_WORDS;
}

function sentenceEnd(text: string): number {
  const match = SENTENCE_END_RE.exec(text);
  return match ? match.index + match[0].length : -1;
}

export class LiveVoiceCaptions {
  private heard: Line | null = null;
  private heardTimer: ReturnType<typeof setTimeout> | null = null;
  private queue: Line[] = [];
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private said: Line | null = null;
  private saidTimer: ReturnType<typeof setTimeout> | null = null;
  private utterances = 0;

  constructor(private readonly options: LiveVoiceCaptionsOptions) {}

  /** 用户这一句的转写片段。 */
  userSaid(fragment: LiveTranscriptFragment): void {
    if (!fragment.text.trim()) return;
    const key = fragment.utterance ?? fragment.item ?? this.heard?.key ?? String(++this.utterances);
    if (this.heard && this.heard.key !== key) this.closeHeard();

    if (WORD_RE.test(fragment.text)) {
      const said = this.said;
      if (said?.overlaps === key && !said.relayed && fragment.startMs > said.startMs && isInterjection(said.text)) {
        this.clearTimer("saidTimer");
        this.said = null;
      }
      for (const line of [this.said, ...this.queue]) {
        if (line?.kind === "said" && line.overlaps === key && fragment.startMs > line.startMs) line.backchannel = true;
      }
    }

    this.heard ??= {
      endMs: fragment.endMs,
      key,
      kind: "heard",
      relayed: false,
      startMs: fragment.startMs,
      text: "",
    };
    this.heard.text += fragment.text;
    this.heard.endMs = fragment.endMs;
    this.restart("heardTimer", () => this.closeHeard(), HEARD_SETTLE_MS);
    this.clearTimer("releaseTimer");
  }

  /** 语音这一轮说出来的片段。 */
  voiceSaid(fragment: LiveTranscriptFragment): void {
    let { text } = fragment;
    const relayed = Boolean(fragment.relayed);
    if (!text) return;

    const newItem = this.said?.key !== undefined && fragment.item && fragment.item !== this.said.key;
    const readingOver = this.said?.relayed && !relayed && fragment.startMs - this.said.endMs > RELAY_GAP_MS;
    if (newItem || readingOver) this.closeSaid();

    if (this.said && relayed && !this.said.relayed) {
      const end = ENDS_SENTENCE_RE.test(this.said.text) ? 0 : sentenceEnd(text);
      if (end < 0) {
        this.appendSaid(text);
        return;
      }
      this.appendSaid(text.slice(0, end));
      text = text.slice(end);
      this.closeSaid();
    }

    this.said ??= {
      endMs: fragment.endMs,
      key: fragment.item,
      kind: "said",
      ...(this.heard ? { overlaps: this.heard.key } : {}),
      relayed,
      startMs: fragment.startMs,
      text: "",
    };
    this.appendSaid(text);
    this.said.endMs = fragment.endMs;
  }

  /** 用户打断了语音：item 这一行只保留真正播放出来的字。 */
  voiceCut(item: string, heard: string): void {
    for (const line of [this.said, ...this.queue]) {
      if (line?.kind === "said" && line.key === item) line.text = heard;
    }
  }

  /** 一个 Hermes 回合接管了用户刚说的话（它自己已经有 prompt 行）。 */
  delegated(): void {
    this.heard = null;
    this.clearTimer("heardTimer");
    this.queue = this.queue.filter((line) => line.kind !== "heard");
    this.release();
  }

  /** 通话结束：把进行中的行结掉。 */
  flush(): void {
    this.closeSaid();
    this.closeHeard();
    this.release(true);
  }

  dispose(): void {
    this.clearTimer("heardTimer");
    this.clearTimer("saidTimer");
    this.clearTimer("releaseTimer");
    this.heard = null;
    this.said = null;
    this.queue = [];
  }

  private appendSaid(text: string): void {
    this.said!.text += text;
    this.restart("saidTimer", () => this.settleSaid(), SAID_SETTLE_MS);
  }

  private settleSaid(): void {
    if (this.options.isSpeaking()) this.restart("saidTimer", () => this.settleSaid(), SAID_SETTLE_MS);
    else this.closeSaid();
  }

  private closeSaid(): void {
    this.clearTimer("saidTimer");
    const line = this.said;
    this.said = null;
    if (line) {
      this.queue.push(line);
      this.settleQueue();
    }
  }

  private closeHeard(): void {
    this.clearTimer("heardTimer");
    const line = this.heard;
    this.heard = null;
    if (line) {
      this.queue.push(line);
      this.settleQueue();
    }
  }

  private settleQueue(): void {
    const heard = this.queue.filter((line) => line.kind === "heard");
    if (this.heard) return;
    if (!heard.length) {
      this.release();
      return;
    }
    const replied = this.queue.some(
      (line) => line.kind === "said" && heard.some((words) => words.startMs <= line.startMs),
    );
    this.restart("releaseTimer", () => this.release(), replied ? REPLY_GRACE_MS : UNANSWERED_HOLD_MS);
  }

  private release(now = false): void {
    if (this.heard) return;
    if (!now && this.options.isSpeaking()) {
      this.restart("releaseTimer", () => this.release(), SAID_SETTLE_MS);
      return;
    }
    const open = this.said?.startMs ?? Infinity;
    const sorted = this.queue.sort((a, b) => a.startMs - b.startMs);
    const lines = sorted.filter((line) => line.startMs < open);
    this.queue = sorted.filter((line) => line.startMs >= open);
    this.clearTimer("releaseTimer");

    for (const { backchannel, kind, relayed, startMs, text } of lines) {
      // #154：清洗只用来**判断**这行值不值得落库（有没有实词），emit 出去的必须是原文。
      // 之前 emit 的是 `text.replace(/\s+/g," ")` —— `\s` 含 `\n`，于是流式期间看得见的段落换行
      // 在定稿那一刻被压成空格，落库文本就地损坏（渲染/CSS 都救不回来）。
      const probe = text.replace(/\s+/g, " ").trim();
      if (relayed || backchannel || !WORD_RE.test(probe)) continue;
      this.options.emit(text.replace(/[ \t]+$/gm, "").trim(), kind === "heard" ? "user" : undefined, startMs);
    }
  }

  private restart(name: TimerName, run: () => void, ms: number): void {
    this.clearTimer(name);
    this[name] = setTimeout(() => {
      this[name] = null;
      run();
    }, ms);
  }

  private clearTimer(name: TimerName): void {
    const timer = this[name];
    if (timer !== null) {
      clearTimeout(timer);
      this[name] = null;
    }
  }
}

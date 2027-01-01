/** Voice model catalog shared by the server (defaults + migration) and the settings page (dropdowns).
 *
 *  Why a catalog instead of the endpoint's `/models` list: 百炼's OpenAI-compatible listing does not
 *  include every native audio model (qwen-audio-4-* are absent even when the key can call them),
 *  and it includes models with a different wire protocol. Keeping the choices here means the
 *  dropdown only offers models this build can actually drive, and that the default stack and the
 *  migration in settings.ts cannot drift from what the UI shows.
 */

export type VoiceModelFamily = "qwen4" | "qwen3";

export interface VoiceOption {
  id: string;
  label: string;
}

export interface VoiceModelOption {
  id: string;
  label: string;
  family: VoiceModelFamily;
  /** TTS / live models: the voices that belong to this model generation. */
  voices?: VoiceOption[];
  /** Live only: which WebSocket protocol this model speaks. */
  protocol?: "realtime" | "live";
}

export const VOICE_ASR_MODELS: VoiceModelOption[] = [
  { id: "qwen-audio-4-asr-streaming", label: "Qwen-Audio-4-ASR-Streaming（千问4 · 推荐）", family: "qwen4" },
  { id: "qwen-audio-3.1-asr-flash-streaming", label: "Qwen-Audio-3.1-ASR-Flash-Streaming（兼容）", family: "qwen3" },
];

export const VOICE_ASR_BATCH_MODELS: VoiceModelOption[] = [
  { id: "qwen-audio-4-asr", label: "Qwen-Audio-4-ASR（千问4 · 推荐）", family: "qwen4" },
  { id: "qwen3-asr-flash", label: "Qwen3-ASR-Flash（兼容）", family: "qwen3" },
];

export const VOICE_TTS_MODELS: VoiceModelOption[] = [
  {
    id: "qwen-audio-4-tts",
    label: "Qwen-Audio-4-TTS（千问4 · 推荐）",
    family: "qwen4",
    voices: [
      { id: "longanhuan_v4", label: "龙安欢 v4（推荐）" },
      { id: "longanlingxin_v4", label: "龙安灵心 v4" },
      { id: "longanlingxi_v4", label: "龙安灵犀 v4" },
      { id: "longanfengyue_v4", label: "龙安风月 v4" },
    ],
  },
  {
    id: "qwen-audio-3.0-tts-flash",
    label: "Qwen-Audio-3.0-TTS-Flash（兼容）",
    family: "qwen3",
    voices: [
      { id: "longanhuan_v3.6", label: "龙安欢 v3.6（兼容）" },
      { id: "longjielidou_v3.6", label: "龙杰利豆 v3.6" },
      { id: "loongeva_v3.6", label: "Loong Eva v3.6" },
      { id: "loongjohn", label: "Loong John" },
    ],
  },
];

/** Live voice-call models. Qwen-Audio-4-Live uses `/api-ws/v1/live` and the `session.*` event
 *  protocol, which this build does not drive yet, so only the old Realtime models are offered
 *  here. Adding a model to this list means the live session can actually speak to it. */
export const VOICE_LIVE_MODELS: VoiceModelOption[] = [
  {
    id: "qwen-audio-3.1-realtime-flash",
    label: "Qwen-Audio-3.1-Realtime-Flash（实时双工 · 默认）",
    family: "qwen3",
    protocol: "realtime",
    voices: [
      { id: "longanqian_v3.1", label: "龙安倩 v3.1（默认）" },
      { id: "longanhuan_v3.1", label: "龙安欢 v3.1" },
      { id: "longanlingxin_v3.1", label: "龙安灵心 v3.1" },
      { id: "longanfengyue_v3.1", label: "龙安风月 v3.1" },
      { id: "xunanchuan_v3.1", label: "徐南川 v3.1" },
    ],
  },
  {
    id: "qwen-audio-3.1-realtime-plus",
    label: "Qwen-Audio-3.1-Realtime-Plus（实时双工 · 能力更强）",
    family: "qwen3",
    protocol: "realtime",
    voices: [
      { id: "longanqian_v3.1", label: "龙安倩 v3.1（默认）" },
      { id: "longanhuan_v3.1", label: "龙安欢 v3.1" },
      { id: "longanlingxin_v3.1", label: "龙安灵心 v3.1" },
      { id: "longanfengyue_v3.1", label: "龙安风月 v3.1" },
      { id: "xunanchuan_v3.1", label: "徐南川 v3.1" },
    ],
  },
];

export type VoiceStackId = "qwen4" | "qwen3" | "custom";

export interface VoiceStack {
  id: Exclude<VoiceStackId, "custom">;
  label: string;
  hint: string;
  asrModel: string;
  asrBatchModel: string;
  ttsModel: string;
  ttsVoice: string;
}

/** One click fills the speech-to-text and text-to-speech models + matching voice. Live is
 *  intentionally outside the stack until the Qwen4 Live protocol lands. */
export const VOICE_STACKS: VoiceStack[] = [
  {
    id: "qwen4",
    label: "千问4（最新 · 推荐）",
    hint: "Qwen-Audio-4 流式/批量识别 + 4-TTS（龙安欢 v4）",
    asrModel: "qwen-audio-4-asr-streaming",
    asrBatchModel: "qwen-audio-4-asr",
    ttsModel: "qwen-audio-4-tts",
    ttsVoice: "longanhuan_v4",
  },
  {
    id: "qwen3",
    label: "千问3.x（兼容旧版）",
    hint: "Qwen-Audio-3.1 流式识别 + Qwen3-ASR-Flash + 3.0-TTS（龙安欢 v3.6）",
    asrModel: "qwen-audio-3.1-asr-flash-streaming",
    asrBatchModel: "qwen3-asr-flash",
    ttsModel: "qwen-audio-3.0-tts-flash",
    ttsVoice: "longanhuan_v3.6",
  },
];

/** Retired shipped defaults (0.72.x and earlier). Used once, on load, to tell an untouched
 *  installation from a hand-edited one so the former can move to the Qwen4 stack. */
export const VOICE_LEGACY_DEFAULTS = {
  asrModel: "qwen-audio-3.1-asr-flash-streaming",
  asrBatchModel: "qwen3-asr-flash",
  ttsModel: "qwen-audio-3.0-tts-flash",
  ttsVoice: "longanhuan_v3.6",
  liveModel: "qwen-audio-3.1-realtime-flash",
  liveVoice: "longanqian_v3.1",
};

export function voiceStack(id: VoiceStackId | undefined): VoiceStack | null {
  return VOICE_STACKS.find((s) => s.id === id) ?? null;
}

/** Which stack a set of model/voice values matches, or "custom". */
export function matchVoiceStack(v: { asrModel: string; asrBatchModel: string; ttsModel: string; ttsVoice: string }): VoiceStackId {
  for (const s of VOICE_STACKS) {
    if (s.asrModel === v.asrModel && s.asrBatchModel === v.asrBatchModel && s.ttsModel === v.ttsModel && s.ttsVoice === v.ttsVoice) return s.id;
  }
  return "custom";
}

export function voicesOf(models: VoiceModelOption[], id: string): VoiceOption[] {
  return models.find((m) => m.id === id)?.voices ?? [];
}

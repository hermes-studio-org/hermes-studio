// 实时通话（live 档）把 Hermes 的回答「念出来」之前的纯文本处理：清 Markdown、剥表情标记、
// 切成交给前台逐字念的段，并保留逐句表情。
//
// 为什么单独一个文件：这些都能离开浏览器验证 —— `scripts/qa/live-emo-captions.mts` 直接钉它。
//
// 为什么这里必须剥 `[emo:xxx]`：标记是控制信号不是内容（提示词承诺「标记不会被念出来」）。
// 级联档在 TTS 队列 / 自动朗读 / 气泡三处都剥了；live 档的回灌出口曾经一处都不剥，于是前台模型
// 按「word for word」把标记照单念了出来（#147）。
import { splitEmoSentences, stripEmoTags, type TusMood } from "./tusMood";

/** Markdown → 可念的纯文本。表情标记最先剥（它是控制信号，不是 Markdown，也不该被下面任何替换碰到）。 */
export function cleanForSpeech(text: string): string {
  let t = stripEmoTags(text);
  t = t.replace(/```[\s\S]*?```/g, "（有一段代码，详见聊天记录）");
  t = t.replace(/`([^`]*)`/g, "$1");
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  t = t.replace(/\*\*([^*]+)\*\*/g, "$1");
  t = t.replace(/^\s*[-+*]\s+/gm, "");
  t = t.replace(/[*_~>#]/g, "");
  t = t.replace(/\n+/g, "，");
  t = t.replace(/\s+/g, " ");
  t = t.replace(/，+/g, "，").replace(/^，|，$/g, "").trim();
  return t;
}

export interface SpeechChunk {
  text: string;
  /** 这一段开始播时的表情；null = 这段没有（也没继承到）任何标记，调用方保留文本启发式。 */
  mood: TusMood | null;
}

/** 把一段回答切成逐段念的单位（每段 ≤ max 字），并带上这段开播时的表情。
 *
 *  表情来自句首 `[emo:xxx]`：`splitEmoSentences` 已经处理了「无标记句继承上一句」「非法值当无标记」
 *  和「一句话里多个标记只认第一个」，标记本身在它那里就剥掉了。代码块要先整体换成一句话再切句 ——
 *  跨句的块（里面有「。」）不能被句子切分劈开。 */
export function speechChunks(text: string, max = 600): SpeechChunk[] {
  const fenced = text.replace(/```[\s\S]*?```/g, "（有一段代码，详见聊天记录）");
  const { done, tail } = splitEmoSentences(fenced);
  const units = tail ? [...done, tail] : done;
  const out: SpeechChunk[] = [];
  let cur = "";
  let mood: TusMood | null = null;
  for (const u of units) {
    const clean = cleanForSpeech(u.text);
    if (!clean) continue;
    // 同一表情的句子合进一段；**表情一变就分段** —— 脸是随段开播切换的，合并过界就会晚一句。
    const changed = Boolean(cur) && Boolean(u.mood) && Boolean(mood) && u.mood !== mood;
    if (!cur) { cur = clean; mood = u.mood; }
    else if (!changed && (cur + clean).length <= max) { cur += clean; }
    else { out.push({ text: cur, mood }); cur = clean; mood = u.mood; }
  }
  if (cur) out.push({ text: cur, mood });
  return out;
}

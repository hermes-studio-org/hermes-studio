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

/** 长答案只念开头这么多（对齐官方 Hermes live 的 spoken_reply：超过 90「词」才截，保留约 60）。
 *  中文按字算、拉丁按词算 —— 汉语没有空格，照抄 `split()` 会把整段中文当 1 个词，永远不截。 */
const SPOKEN_UNIT_CAP = 90;
const SPOKEN_KEEP_UNITS = 60;
/** 被截断时补的一句（官方的英文是 "The full answer is in the chat."；界面是中文就用中文）。 */
export const FULL_ANSWER_POINTER = "完整内容在聊天记录里。";

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;

/** 念出来有多长：CJK 字算 1，其余每个含字母/数字的 token 算 1。 */
export function spokenUnits(text: string): number {
  const cjk = (text.match(CJK_RUN_RE) ?? []).length;
  const rest = text.replace(CJK_RUN_RE, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  return cjk + rest.length;
}

/** 取前 `n` 个 unit（按上面同一口径），用来给「一句话就超长」的 run-on 收个尾。 */
function sliceUnits(text: string, n: number): string {
  let used = 0;
  let i = 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (CJK_RE.test(ch)) {
      if (used >= n) break;
      used++;
    } else if (/[\p{L}\p{N}]/u.test(ch) && (i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1]))) {
      if (used >= n) break;
      used++;
    }
  }
  return text.slice(0, i).trimEnd();
}

/** 把一段回答切成逐段念的单位（每段 ≤ max 字），并带上这段开播时的表情。
 *
 *  表情来自句首 `[emo:xxx]`：`splitEmoSentences` 已经处理了「无标记句继承上一句」「非法值当无标记」
 *  和「一句话里多个标记只认第一个」，标记本身在它那里就剥掉了。代码块要先整体换成一句话再切句 ——
 *  跨句的块（里面有「。」）不能被句子切分劈开。
 *
 *  长答案截断也在这里（`SPOKEN_UNIT_CAP` → `SPOKEN_KEEP_UNITS` + 指针），因为要按**念出来的**长度
 *  而不是原文长度算：`[emo:xxx]` 和 Markdown 都不该算进去。 */
export function speechChunks(text: string, max = 600): SpeechChunk[] {
  const fenced = text.replace(/```[\s\S]*?```/g, "（有一段代码，详见聊天记录）");
  const { done, tail } = splitEmoSentences(fenced);
  const units = tail ? [...done, tail] : done;
  let cleaned: SpeechChunk[] = [];
  for (const u of units) {
    const clean = cleanForSpeech(u.text);
    if (clean) cleaned.push({ text: clean, mood: u.mood });
  }
  const total = cleaned.reduce((n, u) => n + spokenUnits(u.text), 0);
  if (total > SPOKEN_UNIT_CAP) {
    const kept: SpeechChunk[] = [];
    let used = 0;
    for (const u of cleaned) {
      const n = spokenUnits(u.text);
      if (used + n > SPOKEN_KEEP_UNITS) {
        // 一句就超了（长列表）：保留它的开头并补省略号，别把整条答案都念完。
        if (!kept.length) kept.push({ text: sliceUnits(u.text, SPOKEN_KEEP_UNITS).replace(/[,，;；:：、]+$/, "") + "…", mood: u.mood });
        break;
      }
      kept.push(u);
      used += n;
    }
    const last = cleaned[cleaned.length - 1];
    // 以问句收尾的答案：那句问话没被保留就补上，别让用户该回答的问题被截掉。
    if (last && /[?？]\s*$/.test(last.text) && !kept.includes(last)) kept.push({ ...last, mood: null });
    kept.push({ text: FULL_ANSWER_POINTER, mood: null });
    cleaned = kept;
  }
  const out: SpeechChunk[] = [];
  let cur = "";
  let mood: TusMood | null = null;
  for (const u of cleaned) {
    const clean = u.text;
    // 同一表情的句子合进一段；**表情一变就分段** —— 脸是随段开播切换的，合并过界就会晚一句。
    const changed = Boolean(cur) && Boolean(u.mood) && Boolean(mood) && u.mood !== mood;
    if (!cur) { cur = clean; mood = u.mood; }
    else if (!changed && (cur + clean).length <= max) { cur += clean; }
    else { out.push({ text: cur, mood }); cur = clean; mood = u.mood; }
  }
  if (cur) out.push({ text: cur, mood });
  return out;
}

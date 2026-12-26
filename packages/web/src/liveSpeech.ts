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

export type SpeechLanguage = "zh" | "en";

/** 超过这个长度才截（对齐官方 Hermes live 的 spoken_reply 阈值）。中文按字算、拉丁按词算 ——
 *  汉语没有空格，照抄 `split()` 会把整段中文当 1 个词，永远不截。 */
const SPOKEN_UNIT_CAP = 90;
/** 截断时开头保留这么多 unit（开场白 + 头几点）。 */
const SPOKEN_HEAD_UNITS = 40;
/** 截断时**结尾结论**保留这么多 unit（#156）。中文技术答案的常见写法是「开场白 → 第一件…第七件 →
 *  结论」，结论在最后；只保开头等于永远念不到结论。所以头尾各留一份，中间明示跳过了多少段。 */
const SPOKEN_TAIL_UNITS = 30;
/** 一个长末段（单句结论 / 英文长句）开头再留一小段，保证「结论是…」不会因为从句尾切而丢掉。 */
const CONCLUSION_LEAD_UNITS = 20;
/** 单句 run-on 里结论标记在正中时的结论窗口长度。 */
const CONCLUSION_MID_UNITS = 20;
/** 模型概括剩余内容时，最多喂给它的字符数（不是朗读预算，是提示词输入上限；中段折叠保尾）。 */
const WRAP_UP_INPUT_CAP = 12_000;
/** 被截断时补的一句（官方的英文是 "The full answer is in the chat."；界面是中文就用中文）。 */
export const FULL_ANSWER_POINTER = "完整内容在聊天记录里。";
export const FULL_ANSWER_POINTER_EN = "The full answer is in the chat.";
/** 中间被略过的段数要**说出来**，不能静默丢（#156）。 */
export function spokenSkipNote(segments: number, language: SpeechLanguage = "zh"): string {
  return language === "en"
    ? `${segments} more ${segments === 1 ? "paragraph was" : "paragraphs were"} in between, skipped.`
    : `中间还有 ${segments} 段，略过。`;
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
const LATIN_RE = /[\p{Script=Latin}]/u;
const CONCLUSION_CUE_RE = /(?:结论|总结|总之|综上|最终|所以|因此|一句话概括|in short|in summary|to sum up|overall|bottom line|the conclusion)/i;

/** 念出来有多长：CJK 字算 1，其余每个含字母/数字的 token 算 1。 */
export function spokenUnits(text: string): number {
  const cjk = (text.match(CJK_RUN_RE) ?? []).length;
  const rest = text.replace(CJK_RUN_RE, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  return cjk + rest.length;
}

/** 回答本身是中文还是英文 —— 跳过提示与全文指针都跟着回答的语言走（#156 的英文半边）。 */
export function speechLanguage(text: string): SpeechLanguage {
  const cjk = (text.match(CJK_RUN_RE) ?? []).length;
  if (cjk > 0) return "zh";
  return LATIN_RE.test(text) ? "en" : "zh";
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

/** 取**末** `n` 个 unit（#156）：run-on 一句超长时，结论也可能藏在句尾，别只念开头。 */
function sliceUnitsFromEnd(text: string, n: number): string {
  let used = 0;
  let i = text.length;
  for (; i > 0; i--) {
    const ch = text[i - 1];
    if (CJK_RE.test(ch)) {
      if (used >= n) break;
      used++;
    } else if (/[\p{L}\p{N}]/u.test(ch) && (i === text.length || !/[\p{L}\p{N}]/u.test(text[i]))) {
      if (used >= n) break;
      used++;
    }
  }
  return text.slice(i).trimStart();
}

function splitCleaned(text: string): SpeechChunk[] {
  const fenced = text.replace(/```[\s\S]*?```/g, "（有一段代码，详见聊天记录）");
  const { done, tail } = splitEmoSentences(fenced);
  const units = tail ? [...done, tail] : done;
  const cleaned: SpeechChunk[] = [];
  for (const u of units) {
    const clean = cleanForSpeech(u.text);
    if (clean) cleaned.push({ text: clean, mood: u.mood });
  }
  return cleaned;
}

function mergeChunks(input: SpeechChunk[], max: number): SpeechChunk[] {
  const out: SpeechChunk[] = [];
  let cur = "";
  let mood: TusMood | null = null;
  for (const u of input) {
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

interface SpeechBuild {
  chunks: SpeechChunk[];
  headChunks: SpeechChunk[];
  headText: string;
  remainder: string;
  truncated: boolean;
  language: SpeechLanguage;
  pointer: string;
}

/** 单句 run-on 的结论标记窗口：把中间藏着的「结论是…」抓出来，别只留头尾各半句。 */
function midpointConclusion(text: string, headText: string, tailText: string): string | null {
  const m = CONCLUSION_CUE_RE.exec(text);
  if (!m) return null;
  const at = m.index;
  const headEnd = headText.length;
  const tailStart = text.length - tailText.length;
  if (at < headEnd || (tailStart >= 0 && at >= tailStart)) return null;
  const excerpt = sliceUnits(text.slice(at), CONCLUSION_MID_UNITS);
  if (!excerpt) return null;
  if (headText.includes(excerpt) || tailText.includes(excerpt)) return null;
  return excerpt;
}

function buildSpeech(text: string, max: number): SpeechBuild {
  const cleaned = splitCleaned(text);
  const fullClean = cleaned.map((u) => u.text).join("");
  const language = speechLanguage(fullClean || text);
  const pointer = language === "en" ? FULL_ANSWER_POINTER_EN : FULL_ANSWER_POINTER;
  const total = cleaned.reduce((n, u) => n + spokenUnits(u.text), 0);
  if (total <= SPOKEN_UNIT_CAP || cleaned.length === 0) {
    const chunks = mergeChunks(cleaned, max);
    return { chunks, headChunks: [], headText: "", remainder: "", truncated: false, language, pointer };
  }

  // 开头：完整段落尽量装到 40 unit；第一段就超长则切 40。若最后一段（结论段）太长装不下，
  // 用开头剩下的预算取它的**句首**——结论常常写在末段开头（"结论是…"），只切句尾会漏掉。
  const head: SpeechChunk[] = [];
  const headFull = new Set<number>();
  let headUsed = 0;
  let nextIdx = 0;
  for (; nextIdx < cleaned.length; nextIdx++) {
    const u = cleaned[nextIdx];
    const n = spokenUnits(u.text);
    if (headUsed + n > SPOKEN_HEAD_UNITS) break;
    head.push(u);
    headFull.add(nextIdx);
    headUsed += n;
  }
  let headPartial: number | null = null;
  if (head.length === 0 && cleaned.length > 0) {
    const first = cleaned[0];
    const s = sliceUnits(first.text, SPOKEN_HEAD_UNITS).replace(/[,，;；:：、]+$/, "");
    if (s) {
      head.push({ text: s, mood: first.mood });
      headUsed += spokenUnits(s);
      headPartial = 0;
    }
  } else if (nextIdx === cleaned.length - 1 && headUsed < SPOKEN_HEAD_UNITS && nextIdx > 0) {
    const last = cleaned[nextIdx];
    const remain = SPOKEN_HEAD_UNITS - headUsed;
    const s = sliceUnits(last.text, remain).replace(/[,，;；:：、]+$/, "");
    if (s) {
      head.push({ text: s, mood: last.mood });
      headUsed += spokenUnits(s);
      headPartial = nextIdx;
    }
  }

  // 结尾：从末段往前装完整段 ≤ 30；末段本身太长则从它句尾切 30。
  const tail: SpeechChunk[] = [];
  const tailFull = new Set<number>();
  const touched = new Set<number>([...headFull]);
  if (headPartial != null) touched.add(headPartial);
  let tailUsed = 0;
  let tailFromEndSlice = false;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    if (headFull.has(i)) break;
    const u = cleaned[i];
    const n = spokenUnits(u.text);
    if (tailUsed + n > SPOKEN_TAIL_UNITS) break;
    tail.unshift(u);
    tailFull.add(i);
    touched.add(i);
    tailUsed += n;
  }
  const lastIdxAll = cleaned.length - 1;
  const lastAll = cleaned[lastIdxAll];
  const lastIsQuestion = /[?？]\s*$/.test(lastAll.text);
  if (tail.length === 0 && !headFull.has(lastIdxAll)) {
    const s = sliceUnitsFromEnd(lastAll.text, SPOKEN_TAIL_UNITS);
    if (s) {
      tail.push({ text: s, mood: lastAll.mood });
      touched.add(lastIdxAll);
      tailFromEndSlice = true;
    }
  }

  // 长末段的句首结论（除非已由开头前缀覆盖，或以问句收尾会整句补上）。
  let conclusionLead: SpeechChunk | null = null;
  const headHasLastStart = headFull.has(lastIdxAll) || headPartial === lastIdxAll;
  if (!headHasLastStart && !lastIsQuestion && !headFull.has(lastIdxAll)) {
    const lastTouched = touched.has(lastIdxAll);
    if (!lastTouched || tailFromEndSlice) {
      const lead = sliceUnits(lastAll.text, Math.min(CONCLUSION_LEAD_UNITS, spokenUnits(lastAll.text)));
      if (lead && !head.some((c) => c.text.includes(lead)) && !tail.some((c) => c.text.includes(lead))) {
        conclusionLead = { text: lead, mood: lastAll.mood };
        touched.add(lastIdxAll);
      }
    }
  }

  // 多段时结论也可能藏在某个长段的**正中**（不是末段）。按全量文本里第一个结论标记定位，
  // 若它既没落进开头前缀、没落进结尾切片、也没被末段结论引导覆盖，就单独取一个结论窗口。
  const headTextNow = head.map((c) => c.text).join("");
  const tailTextNow = tail.map((c) => c.text).join("");
  let midConclusion: SpeechChunk | null = null;
  {
    const m = CONCLUSION_CUE_RE.exec(fullClean);
    if (m) {
      const tailStart = tailTextNow ? fullClean.length - tailTextNow.length : Infinity;
      const covered = m.index < headTextNow.length || (tailTextNow && m.index >= tailStart);
      if (!covered) {
        const excerpt = sliceUnits(fullClean.slice(m.index), CONCLUSION_MID_UNITS);
        const already = [...head, ...tail, ...(conclusionLead ? [conclusionLead] : [])]
          .some((c) => c.text.includes(excerpt) || excerpt.includes(c.text));
        if (excerpt && !already) {
          // 找标记所在的原始段（给表情；若该段原被算进中间跳过数，现在它也被念到了）
          let off = 0;
          let segIdx = 0;
          for (; segIdx < cleaned.length; segIdx++) {
            const len = cleaned[segIdx].text.length;
            if (m.index < off + len) break;
            off += len;
          }
          midConclusion = { text: excerpt, mood: cleaned[segIdx]?.mood ?? null };
          if (segIdx < cleaned.length) touched.add(segIdx);
        }
      }
    }
  }

  const lastFullyIncluded = headFull.has(lastIdxAll)
    || head.some((c) => c.text === lastAll.text)
    || tailFull.has(lastIdxAll);

  // 整条答案只有一句（run-on）：开头切片 + 结尾切片；结论在正中时再插一个结论标记窗口。
  let built: SpeechChunk[] = [];
  if (cleaned.length === 1) {
    const u = cleaned[0];
    const rawHead = sliceUnits(u.text, SPOKEN_HEAD_UNITS);
    const headSlice = rawHead.replace(/[,，;；:：、]+$/, "");
    const tailSlice = sliceUnitsFromEnd(u.text, SPOKEN_TAIL_UNITS);
    const mid = midpointConclusion(u.text, rawHead, tailSlice);
    built.push({ text: mid ? `${headSlice}…${mid}…${tailSlice}` : `${headSlice}…${tailSlice}`, mood: u.mood });
  } else {
    const kept: SpeechChunk[] = [...head];
    const skipped = cleaned.length - touched.size;
    if (skipped > 0) kept.push({ text: spokenSkipNote(skipped, language), mood: null });
    if (midConclusion) kept.push(midConclusion);
    if (conclusionLead) kept.push(conclusionLead);
    kept.push(...tail);
    if (lastIsQuestion && !lastFullyIncluded) {
      kept.push({ ...lastAll, mood: null });
      touched.add(lastIdxAll);
    }
    built = kept;
  }
  built.push({ text: pointer, mood: null });

  const chunks = mergeChunks(built, max);
  const headChunks = mergeChunks(head, max);
  const headText = headChunks.map((c) => c.text).join("");
  const remainder = headText && fullClean.startsWith(headText)
    ? fullClean.slice(headText.length)
    : fullClean;
  return { chunks, headChunks, headText, remainder, truncated: true, language, pointer };
}

/** 把一段回答切成逐段念的单位（每段 ≤ max 字），并带上这段开播时的表情。
 *
 *  表情来自句首 `[emo:xxx]`：`splitEmoSentences` 已经处理了「无标记句继承上一句」「非法值当无标记」
 *  和「一句话里多个标记只认第一个」，标记本身在它那里就剥掉了。代码块要先整体换成一句话再切句 ——
 *  跨句的块（里面有「。」）不能被句子切分劈开。
 *
 *  长答案截断也在这里（`SPOKEN_UNIT_CAP` → 头 40 + 尾 30 + 跳过提示 + 指针），因为要按**念出来的**
 *  长度而不是原文长度算：`[emo:xxx]` 和 Markdown 都不该算进去。 */
export function speechChunks(text: string, max = 600): SpeechChunk[] {
  return buildSpeech(text, max).chunks;
}

export interface SpeechPlan {
  /** 确定性兜底（不能调模型时用的完整朗读序列；含跳过提示/指针）。 */
  chunks: SpeechChunk[];
  /** 长答案时先逐字念的开头（前缀）；短答案为空。 */
  headChunks: SpeechChunk[];
  headText: string;
  /** 长答案时尚未念到的剩余内容，交给前台模型 ≤2 句概括。 */
  remainder: string;
  truncated: boolean;
  language: SpeechLanguage;
  pointer: string;
}

/** 供 LiveCall 用：长答案先念开头，剩下交给前台模型概括（#171）。 */
export function speechPlan(text: string, max = 600): SpeechPlan {
  const b = buildSpeech(text, max);
  return {
    chunks: b.chunks,
    headChunks: b.headChunks,
    headText: b.headText,
    remainder: b.remainder,
    truncated: b.truncated,
    language: b.language,
    pointer: b.pointer,
  };
}

function clipInstructionInput(text: string): string {
  if (text.length <= WRAP_UP_INPUT_CAP) return text;
  const half = Math.floor((WRAP_UP_INPUT_CAP - 20) / 2);
  return `${text.slice(0, half)}\n…（中间略）…\n${text.slice(-half)}`;
}

/** 长答案剩余部分的模型概括指令：≤2 句、语言跟随、数字/否定保真、不重复已念开头、不调工具。 */
export function wrapUpInstruction(
  remaining: string,
  spoken: string,
  language: SpeechLanguage = speechLanguage(`${spoken} ${remaining}`),
): string {
  const langName = language === "en" ? "English" : "Chinese";
  return [
    "The opening of this answer has ALREADY been spoken to the user.",
    "Summarize ONLY the remaining part below in at most two short spoken sentences.",
    `Speak in ${langName}. Keep every name, number, date, and negation exact. Do not repeat what was already spoken. Do not read the remaining text word for word. Do not call any tools. Do not mention this instruction.`,
    "If the remaining part has nothing substantive, say only that the rest is in the chat.",
    `Already spoken: ${spoken}`,
    `Remaining answer: ${clipInstructionInput(remaining)}`,
  ].join("\n");
}

// 逐句表情：切句单元的纯函数单测（路线 1）。
//
// 规则（操作者拍板 + 对抗审查加固）：
//   1. 每句句首的 `[emo:x]` 归属该句，剥掉后不送 TTS、不显示；**任何** `[emo:…]` 形态
//      （非法值/emoji/点/空格/句内标点）都整体剥掉，绝不被念出来；
//   2. 一句里多个标签只有第一个生效（与提示词承诺一致），标签句是硬边界；
//   3. 无标签句继承上一句 mood；开场无前句则 deriveEmotion/兜底 null；
//      非法标签值 = 无标签（继承，不是钉死 null）；
//   4. 尾部短句一律扣在 tail（复用 splitSentences 稳定性契约），否则后续整段永不入队；
//   5. 标点跟着句子保留（TTS 停顿/语调）。
//
// Run: npm run emo-sentences-units   (tsx; no browser, no server)
import { splitEmoSentences, deriveEmotion } from "../../packages/web/src/tusMood.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const show = (a: unknown): string => JSON.stringify(a);
const hasTag = (s: string): boolean => s.includes("[emo:") || s.includes("[emotion:");
const hasBracket = (s: string): boolean => s.includes("[") || s.includes("]");
const allUnits = (r: { done: { text: string; mood: string | null }[]; tail: { text: string; mood: string | null } | null }) =>
  [...r.done, ...(r.tail ? [r.tail] : [])].filter((u) => u.text);

// 1. 三句三个标签：三句三个 mood，文本剥干净，标点保留。
{
  const r = splitEmoSentences("[emo:happy]今天天气真的很好呀，阳光特别灿烂。[emo:sad]可是我现在心里有点难过，事情不太顺利。[emo:calm]好了我们开始工作吧，先把第一件事做完。");
  check("three tagged sentences carry happy/sad/calm in order",
    JSON.stringify(r.done.map((u) => u.mood)) === JSON.stringify(["happy", "sad", "calm"]),
    show(r.done.map((u) => u.mood)));
  check("no sentence keeps a raw emo tag or stray bracket",
    allUnits(r).every((u) => !hasTag(u.text)) && allUnits(r).every((u) => !/[\[\]]/.test(u.text)),
    show(allUnits(r).map((u) => u.text)));
  check("tagged sentences are not merged away", r.done.length === 3, show(r.done.map((u) => u.text)));
  check("sentence-ending punctuation is kept for TTS",
    r.done.every((u) => /[。！？!?\n…]$/.test(u.text)), show(r.done.map((u) => u.text)));
}

// 2. 无标签句继承上一句 mood（用长句避开尾部扣留合并）。
{
  const r = splitEmoSentences("[emo:happy]今天天气真的特别好呀，阳光很灿烂。我们出去走走吧，顺便买点好吃的。");
  check("an untagged sentence inherits the previous mood",
    r.done.length === 2 && r.done[0].mood === "happy" && r.done[1].mood === "happy", show(r.done));
}

// 3. 开场无标签：mood 来自 deriveEmotion，Derive 不到就是 null。
{
  const text = "今天天气真的特别好呀，阳光很灿烂。";
  const r = splitEmoSentences(text);
  const unit = r.done[0] ?? r.tail ?? { text: "", mood: null };
  check("an untagged opening sentence falls back to deriveEmotion",
    unit.mood === deriveEmotion(text), `mood=${unit.mood} derive=${deriveEmotion(text)}`);
}

// 4. 多标签：一句一个标签各自归属；后续无标签继承最近的标签。
{
  const r = splitEmoSentences("[emo:happy]第一段话讲完了，说的都是好事情。[emo:sad]第二段话也开始，讲的是难过的事。[emo:calm]第三段收尾结束，然后就没有了。");
  check("each sentence takes its own leading tag",
    r.done.map((u) => u.mood).join(",") === "happy,sad,calm", show(r.done.map((u) => u.mood)));
}

// 4b. 同一句里两个标签：只有第一个生效，第二个被剥掉，不覆盖 mood、不合并两段文本。
{
  const r = splitEmoSentences("[emo:happy]第一段[emo:sad]第二段，这是一句很长的话，足够独立成句播报出来。");
  const all = allUnits(r);
  check("only the first tag in a sentence counts",
    all.length === 1 && all[0].mood === "happy", show(all));
  check("a second tag in the same sentence is stripped, never read out",
    all.every((u) => !hasTag(u.text) && !/[\[\]]/.test(u.text)), show(all.map((u) => u.text)));
}

// 4c. 非法/变体标签值整体剥掉，不漏进 TTS；句内标点不把标签劈开留孤立 ]。
{
  const r = splitEmoSentences("[emo:very.happy]今天天气真的很好呀，阳光灿烂。[emo:开心😊]可是我现在有点难过。[emo:surprised!]好了开始工作吧，先把事情做完。");
  const all = allUnits(r);
  check("variant/invalid tag values never leak into speech text",
    all.every((u) => !hasTag(u.text) && !/[\[\]]/.test(u.text)), show(all.map((u) => u.text)));
}

// 4d. 半写标签 + 中文续写：只删 ASCII 骨架，保留后半句正文。
{
  const r = splitEmoSentences("[emo:happy]今天天气[emo:ha气真好呀，阳光特别灿烂。");
  const all = allUnits(r);
  check("a half tag with Chinese continuation keeps the body",
    all.some((u) => u.text.includes("气真好呀")) && all.every((u) => !u.text.includes("[emo:ha")),
    show(all.map((u) => u.text)));
}

// 4e. 串尾中文半写标签：整体剥掉，不把"开心"当正文念出来。
{
  const r = splitEmoSentences("[emo:happy]今天天气真的很好呀，阳光灿烂。[emo:开心");
  const all = allUnits(r);
  check("a trailing Chinese half tag is removed whole, not read out",
    all.length >= 1 && all.every((u) => !u.text.includes("开心") && !hasTag(u.text)),
    show(all.map((u) => u.text)));
}

// 4f. 同句首个标签非法、第二个合法：取第一个合法的，不把整句钉成继承。
{
  const r = splitEmoSentences("[emo:bogus][emo:happy]今天天气真的很好呀，阳光特别灿烂。好了开始工作吧。");
  const all = allUnits(r);
  check("a valid tag after an invalid one in the same sentence is used",
    all.length >= 1 && all[0].mood === "happy", show(all.map((u) => ({ t: u.text, m: u.mood }))));
}

// 5. 向后兼容：老消息只有一个开头标签 —— 该 mood 传给所有剥标签后的句子。
{
  const r = splitEmoSentences("[emo:calm]这是一段完整的话，没有任何中间标签，足够长能独立成句播报出来。");
  const all = allUnits(r);
  check("a legacy single leading tag still drives the whole reply",
    all.length >= 1 && all.every((u) => u.mood === "calm") && all.every((u) => !hasTag(u.text)), show(all));
}

// 6. 非法标签值 = 无标签：继承上一句 mood，而不是把 mood 钉死 null。
{
  const r = splitEmoSentences("[emo:happy]今天天气真的特别好呀，阳光很灿烂。[emo:bogus]我们出去走走吧，顺便买点好吃的。");
  check("an unknown tag value inherits the previous mood (never null)",
    r.done.length === 2 && r.done[0].mood === "happy" && r.done[1].mood === "happy", show(r.done));
  const r2 = splitEmoSentences("[emo:bogus]今天天气真的特别好呀，阳光很灿烂。");
  const u = r2.done[0] ?? r2.tail ?? { text: "", mood: null };
  check("an unknown tag at the opener falls back to deriveEmotion",
    u.mood === deriveEmotion(u.text), `mood=${u.mood} derive=${deriveEmotion(u.text)}`);
}

// 7. 切句稳定性（blocker 复现）：尾部短句必须扣在 tail；否则后续整段被 fresh=done.slice(queued)
//    吞掉，永不入队、永不播出。短句可以是纯中文无标签、带标点、带标签。
{
  const a = splitEmoSentences("好。");
  check("a trailing short sentence is held back, not handed out",
    a.done.length === 0 && a.tail?.text.includes("好") === true, show(a));
  const grown = splitEmoSentences("好。我们明天再聊，今天先到这里吧。");
  const fresh = grown.done.slice(a.done.length);   // how CallMode computes fresh
  check("the held short sentence merges into the next so fresh never goes empty",
    fresh.length === 1 && fresh[0].text.includes("我们明天再聊"), show(fresh));
  const tagged = splitEmoSentences("[emo:happy]收到。");
  check("a tagged trailing short sentence is held back too",
    tagged.done.length === 0 && tagged.tail?.mood === "happy", show(tagged));
}

// 8. 流式前缀稳定性：已 hand out 的句子文本不再变化（带标签长句）。
{
  const full = "[emo:happy]今天天气真的特别好呀，阳光很灿烂。我们出去走走吧，顺便买点好吃的。";
  let stable = true, detail = "";
  for (let n = 1; n <= full.length; n++) {
    const a = splitEmoSentences(full.slice(0, n)).done;
    const b = splitEmoSentences(full).done;
    for (const [i, u] of a.entries()) {
      if (b[i] !== undefined && b[i].text !== u.text) { stable = false; detail = `prefix ${n}: ${show(u.text)} → ${show(b[i].text)}`; }
    }
    if (a.length > b.length) { stable = false; detail = `prefix ${n}: more units than full`; }
  }
  check("a unit already handed out never changes text as more text streams in", stable, detail);
}

console.log(`\nemo-sentences-units: ${pass} ok, ${fail} failed`);
if (fail) process.exit(1);

// 逐句表情：切句单元的纯函数单测（路线 1）。
//
// 规则（操作者拍板）：
//   1. 每句句首的 `[emo:x]` 归属该句，剥掉后不送 TTS、不显示；
//   2. 带显式标签的句子是强制边界（不被短句合并吞掉）——标签就是表情切换点；
//   3. 无标签句继承上一句的 mood；开场无前句则 deriveEmotion/兜底 null；
//   4. 非法标签值视为无标签。
//
// Run: npm run emo-sentences-units   (tsx; no browser, no server)
import { splitEmoSentences, deriveEmotion } from "../../packages/web/src/tusMood.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const show = (a: unknown): string => JSON.stringify(a);
const hasTag = (s: string): boolean => /\[\s*(?:emo|emotion)\s*[:：]/i.test(s);
const tailText = (r: { tail: { text: string } | null }): string => r.tail?.text ?? "";

// 1. 三段三个标签：三句三个 mood，文本剥干净。
{
  const r = splitEmoSentences("[emo:happy]今天天气真好。[emo:sad]但是我很难过。[emo:calm]好了开始工作。");
  const moods = r.done.map((u) => u.mood);
  check("three tagged sentences carry happy/sad/calm in order",
    JSON.stringify(moods) === JSON.stringify(["happy", "sad", "calm"]), show(moods));
  check("no sentence keeps a raw emo tag", r.done.every((u) => !hasTag(u.text)) && !hasTag(tailText(r)),
    show(r.done.map((u) => u.text)));
  check("tagged sentences are not merged away", r.done.length === 3, show(r.done.map((u) => u.text)));
}

// 2. 无标签句继承上一句 mood（用长句避开尾部扣留合并）。
{
  const r = splitEmoSentences("[emo:happy]今天天气真的特别好呀，阳光很灿烂。我们出去走走吧，顺便买点好吃的。");
  check("an untagged sentence inherits the previous mood",
    r.done.length === 2 && r.done[0].mood === "happy" && r.done[1].mood === "happy", show(r.done));
}

// 3. 开场无标签：mood 来自 deriveEmotion，Derive 不到就是 null（调用方按 talking/neutral 处理）。
{
  const text = "今天天气真的特别好呀，阳光很灿烂。";
  const r = splitEmoSentences(text);
  const unit = r.done[0] ?? r.tail ?? { text: "", mood: null };
  check("an untagged opening sentence falls back to deriveEmotion",
    unit.mood === deriveEmotion(text), `mood=${unit.mood} derive=${deriveEmotion(text)}`);
}

// 4. 多标签：一句一个标签，各自归属；后续无标签继承最近的标签。
{
  const r = splitEmoSentences("[emo:happy]第一段话讲完了。[emo:sad]第二段话也开始。[emo:calm]第三段收尾结束，然后就没有了。");
  check("each sentence takes its own leading tag",
    r.done.map((u) => u.mood).join(",") === "happy,sad,calm", show(r.done.map((u) => u.mood)));
}

// 5. 向后兼容：老消息只有一个开头标签 —— 该 mood 传给所有剥标签后的句子。
{
  const r = splitEmoSentences("[emo:calm]这是一段完整的话，没有任何中间标签，足够长能独立成句播报出来。");
  const all = [...r.done, ...(r.tail ? [r.tail] : [])].filter((u) => u.text);
  check("a legacy single leading tag still drives the whole reply",
    all.length >= 1 && all.every((u) => u.mood === "calm") && all.every((u) => !hasTag(u.text)), show(all));
}

// 6. 非法标签值视为无标签（不猜情绪）。
{
  const r = splitEmoSentences("[emo:bogus]这是一段很长很长的话，里面没有任何有效的情绪标签，所以兜底。");
  const unit = r.done[0] ?? r.tail ?? { text: "", mood: null };
  check("an unknown tag value is treated as untagged",
    unit.mood === null || unit.mood === deriveEmotion(unit.text), `mood=${unit.mood}`);
}

// 7. 切句稳定性：标签不得改变句子边界的推进（流式前缀下已 hand out 的句子文本不变）。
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

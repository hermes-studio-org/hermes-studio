// #147 / #148 的纯逻辑回归：live 档念回的文字、历史摘要、回灌比对键。
//
// 这两张单子是同一类毛病：live 档（语音模型当前台、Hermes 当后台）在「念」和「显示」上走了级联档
// 已经修好的那几条路的平行支路，于是：
//   #147  回灌出口一处都不剥 `[emo:xxx]`（前台按 word-for-word 把标记念了出来），历史摘要里同样
//         满篇标记，脸也不跟着句首标记换；
//   #148  历史摘要只有最后 4 条、delta 分支不看 relayed（答案显示两遍）、委托指令冒充用户气泡。
//
// Run: npm run live-emo-captions   (tsx; no browser, no server)
import { cleanForSpeech, speechChunks } from "../../packages/web/src/liveSpeech.ts";
import { stripEmoTags } from "../../packages/shared/src/index.ts";
import { historyBriefOf } from "../../packages/server/src/realtime.ts";
import { relayEchoKey, voiceTurnId } from "../../packages/server/src/live-echo.ts";
import { foldVoiceIntoDelegations } from "../../packages/web/src/liveTranscript.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const show = (a: unknown): string => JSON.stringify(a);
const hasTag = (s: string): boolean => /\[\s*(?:emo|emotion)\s*[:：]/i.test(s);
const strayBracket = (s: string): boolean => /[\[\]]/.test(s);

console.log("— #147 念出来之前必须剥掉标记 —");
{
  const out = cleanForSpeech("[emo:happy]今天天气真不错。");
  check("cleanForSpeech strips a leading tag", !hasTag(out) && out === "今天天气真不错。", show(out));
}
{
  // 标记形态不能只在「标准写法」上生效：非法值 / 点 / 空格 / 感叹号都要整体剥掉。
  const samples = ["[emo:very.happy]行", "[emo:two words]行", "[emo:surprised!]行", "[emotion:开心]行", "[emo:开心😊]行"];
  const bad = samples.filter((s) => hasTag(cleanForSpeech(s)) || strayBracket(cleanForSpeech(s)));
  check("cleanForSpeech strips every tag shape, leaving no stray bracket", bad.length === 0, show(bad));
}
{
  const out = cleanForSpeech("**加粗**和 `code` 还有 [链接](http://x) 都要能念。");
  check("cleanForSpeech still unwraps markdown", out === "加粗和 code 还有 链接 都要能念。", show(out));
}

console.log("— #147 逐句表情：表情变就分段，脸跟着开播切 —");
{
  const chunks = speechChunks(
    "[emo:happy]今天天气真的很好呀，阳光特别灿烂。[emo:sad]可是我现在心里有点难过，事情不太顺利。[emo:calm]好了我们开始工作吧，先把第一件事做完。",
  );
  check("three moods → three chunks with those moods",
    JSON.stringify(chunks.map((c) => c.mood)) === JSON.stringify(["happy", "sad", "calm"]),
    show(chunks.map((c) => c.mood)));
  check("no chunk keeps a tag or stray bracket",
    chunks.every((c) => !hasTag(c.text) && !strayBracket(c.text)),
    show(chunks.map((c) => c.text)));
  check("punctuation survives for the TTS pause",
    chunks.every((c) => /[。！？!?]$/.test(c.text)),
    show(chunks.map((c) => c.text)));
}
{
  const chunks = speechChunks("[emo:happy]第一句。[emo:happy]第二句还是一样开心。");
  check("same mood stays in one chunk", chunks.length === 1 && chunks[0].mood === "happy", show(chunks));
}
{
  const chunks = speechChunks("没有标记的一段回答。");
  check("untagged reply reports a null mood", chunks.length === 1 && chunks[0].mood === null, show(chunks));
  check("untagged reply text is intact", chunks[0].text === "没有标记的一段回答。", show(chunks[0].text));
}
{
  // 代码块跨句（里面有句号）也不能被句子切分劈开成半截。
  const chunks = speechChunks("看这段：\n```\nconst a = 1;\n```\n[emo:happy]好了。");
  check("fenced block is replaced whole, not split",
    chunks.some((c) => c.text.includes("有一段代码")) && chunks.every((c) => !c.text.includes("```")),
    show(chunks.map((c) => c.text)));
}

console.log("— #147 历史摘要不能把标记教给前台 —");
{
  const brief = historyBriefOf([
    { kind: "user", text: "刚才那个怎么样" },
    { kind: "agent", text: "[emo:happy]搞定了，[emo:calm]结果在右边。" },
  ]);
  check("historyBriefOf strips emo tags", !hasTag(brief) && brief.includes("搞定了"), show(brief));
  check("historyBriefOf keeps both speakers", brief.includes("刚才那个怎么样") && brief.includes("结果在右边"), show(brief));
}

console.log("— #147 shared stripEmoTags 是无损的 —");
{
  const plain = "  a   b\n    c  ";
  check("no-tag text is returned byte-identical", stripEmoTags(plain) === plain, show(stripEmoTags(plain)));
  check("tag is removed and the text is trimmed", stripEmoTags("[emo:happy]你好。") === "你好。", show(stripEmoTags("[emo:happy]你好。")));
  check("half-written tail tag is dropped", stripEmoTags("你好[emo:hap") === "你好", show(stripEmoTags("你好[emo:hap")));
}

console.log("— #148 回灌比对键（同文拒收）—");
{
  const agent = "已经把它切到后台了，大概要跑两分钟。";
  const heard = "已经把它切到后台了 大概要跑两分钟";
  check("punctuation/space-only difference hashes the same", relayEchoKey(agent) === relayEchoKey(heard), show([relayEchoKey(agent), relayEchoKey(heard)]));
  check("emo tags are ignored", relayEchoKey("[emo:happy]你好。") === relayEchoKey("你好"), show(relayEchoKey("[emo:happy]你好。")));
  check("different sentences hash differently", relayEchoKey(agent) !== relayEchoKey("完全不同的一句话。"));
  check("an empty transcript hashes to empty", relayEchoKey("  。  ") === "");
}

console.log("— #148 委托卡片：一次说话一条目 —");
{
  const msgs = [
    { key: "u0", kind: "user", text: "上一句打字的话", files: [] },
    { key: "v1", kind: "voice", role: "user", text: "帮我看下今天的新闻", at: 1000, turnId: 3 },
    { key: "m1", kind: "user", text: "请帮我汇总今天的头条新闻", at: 1500, via: "live-call", files: [], turnId: 3 },
    { key: "a1", kind: "agent", text: "新闻摘要…", open: false, turnId: 3 },
    { key: "v2", kind: "voice", role: "assistant", text: "好了。", at: 9000, turnId: 3 },
  ] as unknown as Parameters<typeof foldVoiceIntoDelegations>[0];
  const out = foldVoiceIntoDelegations(msgs) as unknown as { key: string; kind: string; original?: string }[];
  check("🎙 原话收进委托卡片，不再单独一行", out.length === 4 && out[1].key === "m1" && out[1].original === "帮我看下今天的新闻", show(out.map((x) => x.key)));
  check("合并后顺序不变", out.map((x) => x.key).join(",") === "u0,m1,a1,v2", show(out.map((x) => x.key)));
}
{
  const msgs = [
    { key: "v1", kind: "voice", role: "user", text: "你好", at: 1 },
    { key: "v2", kind: "voice", role: "assistant", text: "你好呀", at: 2 },
  ] as unknown as Parameters<typeof foldVoiceIntoDelegations>[0];
  const out = foldVoiceIntoDelegations(msgs);
  check("没有委托行（前台自答）→ 🎙 行原样保留", out.length === 2 && out[0].kind === "voice", show(out.map((x) => x.key)));
}

console.log("— #148 轮次归属（voice 行 turn_id）—");
{
  const starts = [{ turnId: 3, startedAt: 1000 }, { turnId: 4, startedAt: 5000 }];
  check("assistant 念后台答案 → at 之前最近开始的那一轮", voiceTurnId(starts, 3000, "assistant") === 3);
  check("user 说话 → 紧接着开始的那一轮（委托几秒后才开）", voiceTurnId(starts, 900, "user") === 3);
  check("user 说话在两轮之间 → 归到下一轮", voiceTurnId(starts, 4000, "user") === 4);
  check("user 说话离下一轮超过 90 秒 → 落到之前最近一轮", voiceTurnId(starts, 1000 - 91_000, "user") === undefined);
  check("没有任何轮次 → undefined（旧行按未归属渲染）", voiceTurnId([], 1000, "assistant") === undefined);
}

console.log("");
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

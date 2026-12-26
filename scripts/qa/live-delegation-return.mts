// #171 / #156 / #147 / #148 / #152 同族回归：委托结果回传链路
//   · 长答案形状矩阵（7 段 / 尾短 / 单句 run-on / 两段长尾 / 长问句 / 英文）结论必须存活，绝不 0 实质；
//   · 开头逐字 + 剩余 ≤2 句概括 + 指针：speechPlan / wrapUpInstruction 契约；
//   · 口语 surface 贯穿：委托回合 / 通话中每轮含「会被朗读」；完成回推保持 studio-completion
//     且带朗读约束（不冒充 voice-live，不丢 system-delivery 判据）。
// Run: npx tsx scripts/qa/live-delegation-return.mts
import {
  cleanForSpeech, FULL_ANSWER_POINTER, FULL_ANSWER_POINTER_EN,
  speechChunks, speechLanguage, speechPlan, spokenSkipNote, spokenUnits, wrapUpInstruction,
} from "../../packages/web/src/liveSpeech.ts";
import { voiceSurfaceMeta, VOICE_STEADY_TEXT } from "../../packages/server/src/acp/voice-mode.ts";
import { completionSurface } from "../../packages/server/src/acp/surface.ts";

let pass = 0;
const failures: string[] = [];
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { failures.push(`${name}${detail ? ` — ${detail}` : ""}`); console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const allText = (text: string): string => speechChunks(text).map((c) => c.text).join("");
const substantive = (text: string): string => allText(text)
  .replace(FULL_ANSWER_POINTER, "").replace(FULL_ANSWER_POINTER_EN, "")
  .replace(/中间还有 \d+ 段，略过。/, "").replace(/\d+ more paragraphs? (?:was|were) in between, skipped\./, "");

console.log("— 形状矩阵：任意形状都保住结论，绝不只剩「中间略过」 —");
{
  const minimal = "当前任务状态实测如下，一共五个任务。\n\n结论是两项仍在进行、三项已经完成，任务一正在核对发布清单已经跑完第三步还剩两步，任务二正在等构建产物日志显示依赖安装完成，任务三报告已经写完并归档，任务四数据核对结束没有发现差异，任务五文档更新完毕链接已经贴回，接下来两个回推点一个是发布单号链接另一个是构建出包。";
  const out = allText(minimal);
  check("最小复现：结论句存活（不是只念开场白+跳过提示）",
    out.includes("结论是两项仍在进行、三项已经完成"), out);
  check("最小复现：保留下来的实质内容远超开场白（有头有尾）",
    spokenUnits(substantive(minimal)) >= 45, String(spokenUnits(substantive(minimal))));
  check("最小复现：收尾的「接下来两个回推点」也在", out.includes("接下来两个回推点"), out);
}
{
  // A：7 段，末段 42-unit 结论；中间跳过必须明示，结论句首与句尾都要有
  const A = [
    "一、开场白十个字左右。",
    "第二段说明现在要做的事情和背景。",
    "第三段还有不少内容需要展开说明白。",
    "第四段内容继续展开说明具体情况。",
    "第五段内容继续展开说明检查结果。",
    "第六段内容继续展开说明剩余工作。",
    "结论：最终结果是五件事都完成，任务一发布单号已经贴回，任务二构建产物可下载，任务三报告归档完毕。",
  ].join("\n");
  const out = allText(A);
  check("A 形状（7 段末段结论）：结论句首存活", out.includes("结论：最终结果是五件事都完成"), out);
  check("A 形状：跳过提示明示、指针仍在",
    /中间还有 \d+ 段，略过。/.test(out) && out.includes(FULL_ANSWER_POINTER), out);
  check("A 形状：实质不为 0，且保留了末段收尾", out.includes("构建产物可下载"), out);
}
{
  // B：多段但收尾很短，完整末段应原样保留
  const B = [
    "先把结论放前面，这件事已经可以发了。",
    ...Array.from({ length: 10 }, (_, i) => `第${i + 1}项细节：这里写了很长一段说明用于撑过朗读预算并且不能整段念出来。`),
    "好了，就这些。",
  ].join("\n");
  const out = allText(B);
  check("B 形状（多段尾短）：末段结论保留", out.includes("好了，就这些。"), out);
  check("B 形状：指针且跳过提示明示", out.includes(FULL_ANSWER_POINTER) && /略过/.test(out), out);
}
{
  // C：单句 run-on 134 unit，结论藏在正中
  const C = "先讲一大堆背景情况说明这个问题很重要的原因以及历史情况加上很多很多铺垫内容，".repeat(4)
    + "结论：核心判断是只修语音委托链路就够，不要动其他部分，"
    + "后面还有补充说明这一堆外延的材料继续写下去不然长度不够测试结论在中间这件事".repeat(4) + "。";
  const out = allText(C);
  check("C 形状（单句 run-on 结论居中）：结论句存活", out.includes("结论：核心判断是只修语音委托链路就够"), out);
  check("C 形状：头尾省略号与指针都在", out.includes("…") && out.includes(FULL_ANSWER_POINTER), out.slice(-80));
}
{
  // D：开场白 + 124-unit 长第二段，结论在第二段开头
  const D = "开场白十个字左右，我直接说结论。"
    + "结论是入口已经修好，后台知道回复会被朗读，任务一正在核对发布清单已经跑完第三步还剩两步，任务二正在等构建产物日志显示依赖安装完成，任务三报告已经写完并归档，任务四数据核对结束没有发现差异，任务五文档更新完毕链接已经贴回，最后提醒两个回推点。";
  const out = allText(D);
  check("D 形状（两段长尾）：结论在长段开头也存活", out.includes("结论是入口已经修好，后台知道回复会被朗读"), out);
  check("D 形状：句尾事实也保住", out.includes("最后提醒两个回推点"), out);
  check("D 形状：实质不为 0（有头有尾）", spokenUnits(substantive(D)) >= 45, String(spokenUnits(substantive(D))));
}
{
  // E：长正文 + 47-unit 长问句结尾，问句必须完整留在指针前
  const q = "那你希望我先从哪一条开始讲，还是先把完整清单贴出来给你看呢？";
  const E = "这一条正文里边有很多内容需要讲清楚说明白。".repeat(12) + q;
  const out = allText(E);
  check("E 形状（长问句结尾）：问题原句保留且在指针前",
    out.includes(q) && out.indexOf(q) < out.indexOf(FULL_ANSWER_POINTER), out.slice(-120));
}
{
  // F：英文长答案 → 英文跳过提示 + 英文指针 + 英文结论
  const F = Array.from({ length: 8 }, (_, i) =>
    `Paragraph ${i + 1} has quite a lot of detail that we do not need to read aloud right now because it would make the spoken reply far too long and noisy.`).join("\n\n")
    + "\n\nOverall, the release is ready to publish today with checksums 12 and 34.";
  const out = allText(F);
  check("F 形状（英文）：英文指针与英文跳过提示",
    out.includes(FULL_ANSWER_POINTER_EN) && /more paragraphs? (?:was|were) in between, skipped\./.test(out) && !out.includes("略过"), out);
  check("F 形状（英文）：英文结论保留", out.includes("Overall, the release is ready to publish today with checksums 12 and 34."), out);
  check("语言识别：中文含拉丁术语仍按中文", speechLanguage("这个 release 包含 BUG 修复。") === "zh");
  const zhChunks = speechChunks("这一条正文里边有很多内容需要讲清楚说明白。".repeat(12));
  check("语言默认：中文答案仍用中文指针/跳过提示", zhChunks.map((c) => c.text).join("").includes(FULL_ANSWER_POINTER));
}

console.log("— 开头逐字 + 剩余模型概括 + 指针（不再只念静态指针） —");
{
  const short = "好了，看完了。";
  const sp = speechPlan(short);
  check("短答案：不触发 wrap-up（truncated=false, remainder 空）",
    !sp.truncated && sp.remainder === "" && sp.chunks.map((c) => c.text).join("") === short, JSON.stringify(sp));
}
{
  const long = "当前任务状态实测如下，一共五个任务。"
    + "结论是两项仍在进行、三项已经完成，" + "任务一正在核对发布清单已经跑完第三步还剩两步，".repeat(4) + "任务五文档更新完毕链接已经贴回。";
  const sp = speechPlan(long);
  check("长答案：有可逐字念的开头 + 待概括的剩余内容",
    sp.truncated && sp.headChunks.length > 0 && sp.headText.length > 0 && sp.remainder.trim().length > 0 && sp.headText !== sp.remainder,
    JSON.stringify({ head: sp.headText.slice(0, 40), rem: sp.remainder.slice(0, 40) }));
  check("长答案：开头与剩余拼回完整清理文本（不丢中段）",
    sp.headText + sp.remainder === cleanForSpeech(long), JSON.stringify({ head: sp.headText.length, rem: sp.remainder.length, all: cleanForSpeech(long).length }));
  check("长答案：指针按语言选择中文", sp.pointer === FULL_ANSWER_POINTER && sp.language === "zh", sp.pointer);
  check("长答案：兜底 chunks 也含实质内容（模型不可用时不退化成 0 实质）",
    spokenUnits(substantive(long)) >= 45, String(spokenUnits(substantive(long))));

  const inst = wrapUpInstruction(sp.remainder, sp.headText, sp.language);
  check("wrapUpInstruction：限制 ≤2 句短句", /at most two short spoken sentences/i.test(inst), inst);
  check("wrapUpInstruction：保留名字/数字/日期/否定", /Keep every name, number, date, and negation exact/i.test(inst), inst);
  check("wrapUpInstruction：不重复已念开头、不调工具、不逐字读剩余",
    /Do not repeat what was already spoken/i.test(inst) && /Do not call any tools/i.test(inst) && /Do not read the remaining text word for word/i.test(inst), inst);
  check("wrapUpInstruction：语言跟随中文答案", /Speak in Chinese/i.test(inst), inst);
  check("wrapUpInstruction：同时带已念开头与剩余正文",
    inst.includes(sp.headText) && inst.includes(sp.remainder.slice(0, 40)), inst.slice(-120));
  const en = wrapUpInstruction("The rest is in the chat.", "The opening was already spoken.", "en");
  check("wrapUpInstruction：英文答案用英文指令", /Speak in English/i.test(en), en);
}

console.log("— 口语 surface：委托/每轮/完成回推都知道回复会被朗读 —");
{
  const steady = voiceSurfaceMeta("s1", { inCall: true, boundary: null, turns: 2 });
  if (!steady) throw new Error("steady voice surface missing");
  const ctx = JSON.parse(steady.studio_context) as { text: string; state: string };
  check("通话中每轮 surface=voice-live 且注明回复会被朗读",
    steady.surface === "voice-live" && ctx.state === "in-call" && /回复会被朗读出来|TTS/.test(ctx.text), ctx.text);
  check("steady 文本同时保持短句/禁表格约束与表情硬性要求",
    /不要表格/.test(ctx.text) && /\[emo:happy\]/.test(ctx.text) && ctx.text.includes(VOICE_STEADY_TEXT), ctx.text);

  const body = "【完成回推】worker1 finished: three stories";
  const plain = completionSurface(body, { sessionId: "w1", title: "worker" });
  const plainCtx = JSON.parse(plain.studio_context) as { spoken?: boolean; text: string };
  check("普通完成回推：保持 studio-completion，无 spoken 约束",
    plain.surface === "studio-completion" && plainCtx.spoken === undefined && plainCtx.text === body, plain.studio_context);

  const spoken = completionSurface(body, { sessionId: "w1", title: "worker" }, undefined, { spokenNote: VOICE_STEADY_TEXT });
  const spCtx = JSON.parse(spoken.studio_context) as { spoken?: boolean; text: string; kind: string };
  check("通话中完成回推：仍是 studio-completion（不丢 system-delivery 判据）",
    spoken.surface === "studio-completion" && spCtx.kind === "completion", spoken.studio_context);
  check("通话中完成回推：带 spoken 标记与朗读约束，正文仍在",
    spCtx.spoken === true && spCtx.text.includes(VOICE_STEADY_TEXT) && spCtx.text.includes(body), spoken.studio_context);
}

void spokenSkipNote;
console.log(`\n[live-delegation-return] ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  FAIL ${f}`);
  process.exit(1);
}

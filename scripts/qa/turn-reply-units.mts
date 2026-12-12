// #93 回执措辞的单测：`briefOf` 是「说清是哪一笔活」的全部依据（#93-2）。
//
// E2E 在 `reply-on-done.mjs`（真 server、真 CLI，含自我打断与批量合并）；这里守的只是那个纯函数：
// 它必须把任意派活消息压成**一行、可控长度**的摘要 —— 回执会被写进另一个会话的对话流，多行摘要
// 会把一条通知撑成一段。
//
//   npx tsx scripts/qa/turn-reply-units.mts
import { briefOf } from "../../packages/server/src/acp/session-manager.ts";
import { payloadText, receiptSourceTitle } from "../../packages/server/src/acp/reply-body.ts";
import { completionFold, completionRoleLine, completionSourceLine } from "../../packages/web/src/completion.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

check("普通一句话原样返回", briefOf("帮我跑个慢活") === "帮我跑个慢活", briefOf("帮我跑个慢活"));
check("换行/连续空白压成单个空格",
  briefOf("第一行\n\n第二行   带   空格") === "第一行 第二行 带 空格", briefOf("第一行\n\n第二行   带   空格"));
check("首尾空白被裁掉", briefOf("   两头空   ") === "两头空", JSON.stringify(briefOf("   两头空   ")));
check("超过 50 字截断并加省略号", (() => {
  const long = "活".repeat(80);
  const got = briefOf(long);
  return got.length === 51 && got.endsWith("…") && got.startsWith("活".repeat(50));
})(), JSON.stringify(briefOf("活".repeat(80))));
check("恰好 50 字不截断", briefOf("活".repeat(50)) === "活".repeat(50));
check("空消息也有话可说（不返回空串）", briefOf("   ") === "（空消息）", JSON.stringify(briefOf("   ")));
check("多行指令只留首行信息量（全在一行里）", !briefOf("- a\n- b\n- c").includes("\n"), JSON.stringify(briefOf("- a\n- b\n- c")));

// ---- #133 修复守卫：正文形状 + 卡片头方向 ------------------------------------------------------
check("payloadText: content 是单个 text 对象（当前 agent 真实形状）",
  payloadText({ content: { type: "text", text: "收到，卡片探针正常。" } }) === "收到，卡片探针正常。",
  JSON.stringify(payloadText({ content: { type: "text", text: "收到，卡片探针正常。" } })));
check("payloadText: content 是 text block 数组（旧 agent 形状）",
  payloadText({ content: [{ type: "text", text: "第一行" }, { type: "text", text: "第二行" }] }) === "第一行第二行");
check("payloadText: non-text 类型不计入正文",
  payloadText({ content: { type: "thinking", text: "内部推理" } }) === ""
  && payloadText({ content: [{ type: "tool", text: "工具输出" }, { type: "text", text: "真答案" }] }) === "真答案");
check("payloadText: null / 空对象不抛错也不编正文",
  payloadText(null) === "" && payloadText({}) === "" && payloadText({ content: null }) === "");
check("sourceTitle: 小字行带「」括号里的目标会话标题，不是发起方标题", (() => {
  const title = receiptSourceTitle("升级studio 交回结果", "0e1ee703");
  const role = completionRoleLine({
    source: "0e1ee703", sourceTitle: title, status: "done", durationMs: 13000,
    doneWhen: null, body: "正文", bodyChars: 2, truncated: false,
  });
  return role === "完成回推 · 来自「升级studio 交回结果」· 跑完了 · 13 秒" && !role.includes("Main Bot");
})());
check("批量小字行也带「」括号，且不含「完成回推」前缀", (() => {
  const line = completionSourceLine({
    source: "a", sourceTitle: "回答方 A", status: "done", durationMs: null,
    doneWhen: null, body: "正文", bodyChars: 2, truncated: false,
  });
  return line === "来自「回答方 A」· 跑完了";
})());
check("sourceTitle: 目标标题缺失时退回 id，不用发起方", receiptSourceTitle(null, "0e1ee703") === "0e1ee703"
  && receiptSourceTitle("  ", "0e1ee703") === "0e1ee703");

check("fold: 5 行不折叠、无按钮判据", (() => {
  const f = completionFold(["1", "2", "3", "4", "5"].join("\n"));
  return !f.canFold && f.lineCount === 5 && f.preview === "1\n2\n3\n4\n5";
})());
check("fold: 6 行折叠、只预览前 5 行，行数按原始正文", (() => {
  const f = completionFold(["1", "2", "3", "4", "5", "6"].join("\n"));
  return f.canFold && f.lineCount === 6 && f.preview === "1\n2\n3\n4\n5";
})());

console.log(`\n${fail ? "FAIL" : "ALL"} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

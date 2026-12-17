// #151 终止回推：前端解析 & 卡片一行文字的单测（不碰浏览器/agent）。
//   npx tsx scripts/qa/termination-receipt-units.mts
import { completionOf, terminationLine } from "../../packages/web/src/completion.ts";

let pass = 0;
const fails: string[] = [];
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fails.push(name); console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

const base = {
  source: "b151b151",
  sourceTitle: "长活会话B",
  status: "cancelled",
  durationMs: 23000,
  doneWhen: null,
  body: "",
  bodyChars: 0,
  truncated: false,
};
const promptText = "【终止回推】『整理行情』被用户终止了（23 秒）。\n不要重新发起；等用户决定下一步。";

// ① parse：使用者终止
const byUser = completionOf({ ...base, termination: { by: { kind: "user" }, prompt: promptText } });
check("a termination receipt with no body still parses (the one row IS the card)", Boolean(byUser));
check("…its actor is the user", byUser?.termination?.by.kind === "user", JSON.stringify(byUser?.termination?.by));
check("…and the raw prompt is kept for the expanded view", byUser?.termination?.prompt === promptText);

// ② parse：会话终止（带标题 + id）
const bySess = completionOf({
  ...base,
  termination: { by: { kind: "session", id: "abcdef1234567890", title: "小二" }, prompt: promptText },
});
check("a session termination parses with id + title",
  bySess?.termination?.by.kind === "session" && (bySess?.termination?.by as { id: string }).id === "abcdef1234567890"
    && (bySess?.termination?.by as { title: string | null }).title === "小二");

// ③ 卡片行文字（用户 / 会话）——精确形状由用户拍定
const userLine = terminationLine(byUser!);
check("user line: 终止回推 · 来自「<目标会话>」· 被用户终止了 · 23 秒",
  userLine === "终止回推 · 来自「长活会话B」· 被用户终止了 · 23 秒", userLine);
const sessLine = terminationLine(bySess!);
check("session line: 终止回推 · 来自「<目标会话>」· 被会话「小二」终止了 · 23 秒",
  sessLine === "终止回推 · 来自「长活会话B」· 被会话「小二」终止了 · 23 秒", sessLine);
check("the card line never says 未跑完 or 不要重新发起 (those belong to the prompt only)",
  !/未跑完|不要重新发起/.test(userLine) && !/未跑完|不要重新发起/.test(sessLine));
check("the prompt carries 不要重新发起；等用户决定下一步。",
  byUser!.termination!.prompt.includes("不要重新发起；等用户决定下一步。"));
check("session line shows the title, not the id", !sessLine.includes("abcdef12"), sessLine);

// ④ 坏形状 → 解析失败退回普通气泡，不画半张卡
check("missing prompt refuses the termination shape", completionOf({ ...base, body: "", termination: { by: { kind: "user" } } }) === null);
check("unknown actor refuses the termination shape",
  completionOf({ ...base, body: "", termination: { by: { kind: "robot" }, prompt: promptText } }) === null);
check("session actor without id refuses",
  completionOf({ ...base, body: "", termination: { by: { kind: "session", title: "x" }, prompt: promptText } }) === null);
check("a normal cancelled receipt still parses as before (regression: no termination field)",
  (() => {
    const c = completionOf({ ...base, body: "部分回答" });
    return Boolean(c) && c!.termination === undefined && terminationLine(c!).includes("被用户终止了");
  })());

console.log(`\n${fails.length ? "FAIL" : "GREEN"} — ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);

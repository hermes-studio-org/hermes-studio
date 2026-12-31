// #155 — 实时通话的助手语音行走 Markdown 渲染（与普通 agent 行同一套），用户原话仍走纯文本。
//
// 为什么是源码断言：这一条落在 `App.tsx` 的 JSX 分支里，仓库里没有 jsdom/react-test-renderer，
// 本机也没有开着 CDP 的浏览器（`send-ack-page.mjs` 那类 DOM 扫描跑不起来）。`reply-body-card.mts`
// 对服务端已经用了同样的办法（源码断言 + 纯函数单测），这里保持一致：钉住「voice 分支到底用了
// 哪个组件」，改坏了就红。
//
//   npx tsx scripts/qa/voice-row-markdown.mts
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
let pass = 0;
const fails: string[] = [];
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fails.push(name); console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

const app = fs.readFileSync(path.join(ROOT, "packages/web/src/App.tsx"), "utf8");
const css = fs.readFileSync(path.join(ROOT, "packages/web/src/theme.css"), "utf8");

// 取出 `case "voice":` 这一整块（到下一个 `case ` / `default:` 为止）
const start = app.indexOf('case "voice": {');
check("App.tsx still has a dedicated voice branch", start > 0);
const rest = app.slice(start + 1);
const endMarkers = ['\n    case "', "\n    default:", "\n    case '"];
let end = rest.length;
for (const m of endMarkers) {
  const i = rest.indexOf(m);
  if (i > 0) end = Math.min(end, i);
}
const block = rest.slice(0, end);
check("the voice branch is a bounded block (we are asserting on the right slice)",
  block.includes("voice-call-msg") && block.length < 1600, `${block.length} chars`);

check("助手语音行渲染 Markdown（不再是 {m.text} 裸插值）",
  /<Markdown\s+text=\{shown\}\s+base=\{base\}(?:\s+streaming=\{streaming\})?\s*\/>/.test(block), block.slice(0, 400));
check("…and the same [emo:xxx] stripping the agent branch does (#147 口径一致)",
  /stripEmoTags\(m\.text\)/.test(block));
check("用户原话行仍是纯文本（口述内容不该被当 Markdown 解析）",
  /\{isUser \? shown : <Markdown/.test(block));
check("复制按钮复制的是剥过标记的文本（不把控制信号复制走）",
  /<CopyButton text=\{shown\}/.test(block) && !/<CopyButton text=\{m\.text\}/.test(block));
check("角色行没被顺手改掉（🎙 实时通话 · 你/助手）",
  /🎙 实时通话 · \{isUser \? "你" : "助手"\}/.test(block));

// CSS：含 .md 的气泡把空白交回渲染器（否则 Markdown 的段落会被 pre-wrap 再压一遍）
check("theme.css 仍把 .md 气泡的 white-space 交回渲染器",
  /\.msg \.bubble:has\(\.md\), \.msg \.bubble > \.md \{[^}]*white-space: normal/.test(css));
check("…而普通气泡仍 pre-wrap（用户原话行的换行靠它）",
  /\.msg \.bubble \{[^}]*white-space: pre-wrap/.test(css));

console.log(`\n${fails.length ? "FAIL" : "GREEN"} — ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);

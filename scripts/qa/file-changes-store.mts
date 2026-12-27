// QA (0.63.3) — tool_call_update 的浅合并不能吞掉 start 帧里的 diff block。
//
// Run: npx tsx scripts/qa/file-changes-store.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../../packages/server/src/store/store.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};
const DIFF = { type: "diff", path: "/repo/a.ts", oldText: "old\n", newText: "new\n" };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-studio-fc-store-"));
const store = new Store(path.join(dir, "db.sqlite"));
const sid = "s-fc";
const call = (payload: Record<string, unknown>) =>
  store.appendToolCall({ sessionId: sid, kind: "tool", toolCallId: "tc-1", createdAt: Date.now(), payload });
const contentOf = () => (store.messagesTail(sid, 10).messages[0]?.payload as { content?: unknown }).content as Array<Record<string, unknown>>;

call({ sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "edit", title: "编辑 a.ts", status: "pending",
  content: [DIFF] });
store.upsertToolMessage(sid, "tc-1", { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed",
  content: [{ type: "content", content: { type: "text", text: "Edit applied." } }] });
let c = contentOf();
check("completion frame 带文字内容时仍保留 start 的 diff", Array.isArray(c) && c.some((b) => b.type === "diff"));
check("保留的 diff 内容完整", c.some((b) => b.type === "diff" && b.path === "/repo/a.ts" && b.oldText === "old\n" && b.newText === "new\n"));

store.upsertToolMessage(sid, "tc-1", { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", title: "编辑 a.ts" });
c = contentOf();
check("不带 content 的更新也不丢 diff", c.some((b) => b.type === "diff"));

store.upsertToolMessage(sid, "tc-1", { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed",
  content: [DIFF, { type: "content", content: { type: "text", text: "done" } }] });
c = contentOf();
check("更新自己重发同一 diff 时不重复", c.filter((b) => b.type === "diff").length === 1, `got ${c.filter((b) => b.type === "diff").length}`);

store.upsertToolMessage(sid, "tc-1", { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", content: null });
c = contentOf();
check("content:null 的更新仍保留 diff", Array.isArray(c) && c.some((b) => b.type === "diff"));

store.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${fail === 0 ? "OK" : "FAILED"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

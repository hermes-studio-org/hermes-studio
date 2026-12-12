/**
 * #133 — 「回推带正文 + 折叠卡片」 asserted without an agent.
 *
 * Locked here:
 *  1. HOW MUCH rides a receipt — default 5000, env-tunable, cut announced with the ORIGINAL length;
 *  2. WHOSE WORDS — the folded text blocks of the target's agent row, never tool/thought rows;
 *  3. THE WEB PARSER — a receipt the page can draw, and a plain-text fallback in every doubtful case
 *     (old rows have no `completion`; a card with no body is worse than no card);
 *  4. the SERVER actually feeds the block into the row (source assertions — the alternative is
 *     spawning two agents in a unit test, which is what the e2e sweep is for).
 *
 * Run: npx tsx scripts/qa/reply-body-card.mts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  REPLY_BODY_DEFAULT_MAX, clipBody, payloadText, replyBodyMax, truncationTail,
} from "../../packages/server/src/acp/reply-body.ts";
import { completionOf, completionRoleLine, completionStatusText } from "../../packages/web/src/completion.ts";

let pass = 0;
const ok = (name: string, fn: () => void) => () => {
  fn();
  pass += 1;
  console.log(`  ok  ${name}`);
};

const receipt = (over: Record<string, unknown> = {}) => ({
  source: "79b06288", sourceTitle: "梳理语音通话播报优化", status: "done",
  durationMs: 13200, doneWhen: null, body: "三个 sweep 全绿。", bodyChars: 9, truncated: false,
  ...over,
});

const tests = [
  ok("default cap is 5000 chars, env can raise it", () => {
    assert.equal(REPLY_BODY_DEFAULT_MAX, 5000);
    assert.equal(replyBodyMax({} as NodeJS.ProcessEnv), 5000);
    assert.equal(replyBodyMax({ HERMES_STUDIO_REPLY_BODY_MAX: "12000" } as NodeJS.ProcessEnv), 12000);
    assert.equal(replyBodyMax({ HERMES_STUDIO_REPLY_BODY_MAX: "nonsense" } as NodeJS.ProcessEnv), 5000);
  }),
  ok("5001 chars → 5000 kept, truncated, and the ORIGINAL length survives", () => {
    const long = "x".repeat(5001);
    const c = clipBody(long, 5000);
    assert.equal(c.body.length, 5000);
    assert.equal(c.truncated, true);
    assert.equal(c.bodyChars, 5001, "the reader must be told how much they are missing");
    assert.match(truncationTail("79b06288", c.bodyChars), /已截断，共 5001 字.*session messages 79b06288/);
  }),
  ok("a body that fits is passed through untouched, with no tail", () => {
    const c = clipBody("ok", 5000);
    assert.deepEqual(c, { body: "ok", bodyChars: 2, truncated: false });
  }),
  ok("payloadText folds text blocks and drops everything else", () => {
    const p = { content: [
      { type: "text", text: "第一段 " },
      { type: "image", data: "…" },
      { type: "text", text: "第二段" },
    ] };
    assert.equal(payloadText(p), "第一段 第二段");
    assert.equal(payloadText({ type: "text", text: "  direct  " }), "direct");
    assert.equal(payloadText({ text: "direct" }), "", "an untyped object is not a text block");
    assert.equal(payloadText(null), "");
  }),
  ok("the web parser accepts a well-formed receipt", () => {
    const c = completionOf(receipt());
    assert.ok(c);
    assert.equal(c!.body, "三个 sweep 全绿。");
    assert.equal(completionStatusText(c!), "跑完了");
    assert.equal(completionRoleLine(c!), "完成回推 · 来自「梳理语音通话播报优化」· 跑完了 · 13 秒");
  }),
  ok("the web parser refuses what it cannot draw (→ plain text)",
    () => {
      assert.equal(completionOf(undefined), null, "old rows have no block");
      assert.equal(completionOf({ ...receipt(), status: "weird" }), null);
      assert.equal(completionOf(receipt({ body: "" })), null, "an empty card is worse than a bubble");
    }),
  ok("a batch keeps one row per job, each with its own body", () => {
    const c = completionOf(receipt({
      source: "multiple", sourceTitle: "3 条完成回推", body: "",
      items: [receipt({ source: "a" }), receipt({ source: "b", status: "failed" }), receipt({ source: "c", body: "第三个" })],
    }));
    assert.ok(c);
    assert.equal(c!.items?.length, 3);
    assert.equal(c!.items![1].status, "failed");
    assert.equal(c!.items![2].body, "第三个");
  }),
  ok("the server builds the block from the turn it reports on", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "../../packages/server/src/acp/session-manager.ts"), "utf8");
    assert.match(src, /lastAgentPayload\(target, e\.turnSeq\)/, "body must come from THIS turn, not the newest agent row");
    assert.match(src, /completion,/, "the pending item must carry the block");
    assert.match(src, /\.\.\.\(opts\.completion \? \{ completion: opts\.completion \} : \{\}\)/, "the user row's payload must store it");
    assert.match(src, /patchTurnReply\(e\.id, \{ body, body_truncated/, "the body must survive a restart");
  }),
  ok("「正文不在这里」 survives only for receipts that have no body", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "../../packages/server/src/acp/session-manager.ts"), "utf8");
    const at = src.indexOf("const tail = body");
    assert.ok(at > 0);
    const tailBlock = src.slice(at, at + 400);
    assert.match(tailBlock, /: `要看内容用 session messages/, "the no-body branch keeps the old sentence");
    assert.match(tailBlock, /\? truncationTail\(target, bodyChars\) : ""/, "a body-bearing receipt says nothing about 'not here'");
  }),
  ok("the card puts the source in the role line and keeps non-body fields out of the bubble", () => {
    const app = fs.readFileSync(path.join(import.meta.dirname, "../../packages/web/src/App.tsx"), "utf8");
    assert.ok(app.includes("{completionRoleLine(c)}"), "the .role line must render the source title");
    assert.ok(!app.includes("completionHeadline"), "the old in-bubble headline is gone");
    const from = app.indexOf("function CompletionBody");
    const to = app.indexOf("function Bubble", from);
    assert.ok(from > 0 && to > from);
    const body = app.slice(from, to);
    assert.ok(body.includes("completionFold(c.body)"), "the body fold must stay in CompletionBody");
    assert.ok(!body.includes("completion-meta") && !body.includes("completion-when")
      && !body.includes("completion-trunc") && !body.includes("doneWhen"),
    "card body must contain正文 only");
  }),
];

for (const t of tests) t();
console.log(`\nreply-body-card: ${pass}/${tests.length} assertions passed`);

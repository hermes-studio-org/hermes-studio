// Deterministic unit checks for the chat mermaid fence splitter.
// Run: npx tsx scripts/qa/markdown-blocks.mts
import { parseMarkdownBlocks } from "../../packages/web/src/markdownBlocks";

let pass = 0;
let fail = 0;
function check(ok: boolean, what: string, detail = ""): void {
  if (ok) { pass += 1; console.log(`  ok   ${what}`); }
  else { fail += 1; console.log(`  FAIL ${what}${detail ? `  — ${detail}` : ""}`); }
}
const mermaids = (text: string) => parseMarkdownBlocks(text).filter((b) => b.kind === "mermaid") as Array<{ source: string; closed: boolean; key: string }>;
const prose = (text: string) => parseMarkdownBlocks(text).filter((b) => b.kind === "prose");

// Complete block split into a stable block with prose on both sides.
{
  const blocks = parseMarkdownBlocks("before\n\n```mermaid\nflowchart TD\nA-->B\n```\n\nafter");
  const ms = mermaids("before\n\n```mermaid\nflowchart TD\nA-->B\n```\n\nafter");
  check(blocks.length === 3 && ms.length === 1 && ms[0].closed && ms[0].source === "flowchart TD\nA-->B", "closed fence splits into prose / mermaid / prose");
  check(blocks[0].kind === "prose" && blocks[0].text.includes("before") && blocks[2].kind === "prose" && blocks[2].text.includes("after"), "prose around the fence survives");
}
// Unfinished block: open, no error; partial closing backticks are not diagram nodes.
for (const [suffix, label] of [["", "no fence yet"], ["\n`", "one backtick"], ["\n``", "two backticks"]]) {
  const ms = mermaids("```mermaid\nflowchart TD\nA-->B" + suffix);
  check(ms.length === 1 && !ms[0].closed && ms[0].source === "flowchart TD\nA-->B", `unfinished fence (${label}) is open and drops the partial fence line`, JSON.stringify(ms));
}
// Closing fence exactly arrives: closed flips true and the backticks never enter the source.
{
  const ms = mermaids("```mermaid\nflowchart TD\nA-->B\n```\n");
  check(ms.length === 1 && ms[0].closed && ms[0].source === "flowchart TD\nA-->B", "closed fence is marked closed");
}
// Two blocks keep stable keys by occurrence and can grow independently.
{
  const a = parseMarkdownBlocks("```mermaid\nflowchart TD\nA-->B\n```\n\nmid\n\n```mermaid\nflowchart LR\nC-->D\n```");
  const b = parseMarkdownBlocks("```mermaid\nflowchart TD\nA-->B\n```\n\nmid longer\n\n```mermaid\nflowchart LR\nC-->D\nE-->F\n```");
  const am = mermaids("```mermaid\nflowchart TD\nA-->B\n```\n\nmid\n\n```mermaid\nflowchart LR\nC-->D\n```");
  const bm = mermaids("```mermaid\nflowchart TD\nA-->B\n```\n\nmid longer\n\n```mermaid\nflowchart LR\nC-->D\nE-->F\n```");
  check(a.length === 3 && b.length === 3, "two fences produce stable three-block shape");
  check(am[0].key === bm[0].key && am[1].key === bm[1].key && am[0].key !== am[1].key, "mermaid keys are stable by occurrence");
  check(am[0].source === bm[0].source && am[1].source !== bm[1].source, "unchanged first diagram keeps its source while second grows");
}
// Four-backtick fence and tildes still work.
{
  const four = mermaids("````mermaid\nflowchart TD\nA-->B\n````");
  check(four.length === 1 && four[0].closed && four[0].source === "flowchart TD\nA-->B", "four-backtick mermaid fence is closed");
  const tilde = mermaids("~~~mermaid\nflowchart LR\nA-->B\n~~~");
  check(tilde.length === 1 && tilde[0].closed, "tilde mermaid fence is closed");
}
// A non-mermaid fence is prose, not split; a nested mermaid stays in prose (fallback path).
{
  const text = "```ts\nconst x = 1;\n```\n\n- item\n  ```mermaid\n  flowchart TD\n  A-->B\n  ```";
  const ms = mermaids(text);
  check(ms.length === 0 && prose(text).length === 1, "non-mermaid and nested fences stay prose");
}
// Unclosed fence consumes only its own tail; an earlier fence remains closed.
{
  const text = "```mermaid\nflowchart TD\nA-->B\n```\n\ntail\n\n```mermaid\nflowchart LR\nC-->D";
  const ms = mermaids(text);
  check(ms.length === 2 && ms[0].closed && !ms[1].closed && ms[1].source === "flowchart LR\nC-->D", "closed first + open tail are independent blocks");
}
console.log(`\n${fail ? "FAIL" : "GREEN"} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

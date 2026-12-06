// tool-usage aggregation — red/green units (0.43.0 task A).
//
// The preview must count tools/skills per range (whole session / last N turns / last day) from the
// messages table, on the SERVER, so reloads and a second device see identical numbers. It splits
// explicit skill_view from tools, marks MCP tools, and must not off-by-one the turn boundary (a turn
// starts at a `user` row). Mutation: shift the turn boundary or the skill classification and the
// boundary/skill cases below turn RED.
//
//   npx tsx scripts/qa/tool-usage-units.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const { Store } = await import("../../packages/server/src/store/store.ts");

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `  — ${detail}` : ""}`);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-usage-"));
const store = new Store(path.join(dir, "hermes-studio.sqlite"));
const SID = "s1";
const now = Date.now();
const HOUR = 3600_000;

// three turns: user, tool rows, user, tool rows, user, tool rows
const put = (kind: string, payload: object, at: number) =>
  store.appendMessage({ sessionId: SID, kind: kind as never, payload, createdAt: at });
put("user", { text: "turn 1" }, now - 5 * HOUR);
put("tool", { title: "terminal: ls", toolCallId: "t1" }, now - 5 * HOUR + 1);
put("tool", { title: "skill_view: holdings-analysis", toolCallId: "t2" }, now - 5 * HOUR + 2);
put("user", { text: "turn 2" }, now - 2 * HOUR);
put("tool", { title: "terminal: pwd", toolCallId: "t3" }, now - 2 * HOUR + 1);
put("tool", { title: "mcp__plan__update_plan", toolCallId: "t4" }, now - 2 * HOUR + 2);
put("tool", { title: "skill_view: holdings-analysis", toolCallId: "t5" }, now - 2 * HOUR + 3);
put("user", { text: "turn 3" }, now - 30 * 60_000);
put("tool", { title: "terminal: git status", toolCallId: "t6" }, now - 20 * 60_000);

console.log("toolUsage — range + classification");
const sessionItems = store.toolUsage(SID, "session");
const byName = (items: typeof sessionItems) => Object.fromEntries(items.map((i) => [i.name, i]));

// whole session: terminal ×3, holdings-analysis ×2, mcp ×1
check("session counts terminal x3", byName(sessionItems)["terminal"]?.count === 3);
check("session counts explicit skill under its REAL name", byName(sessionItems)["holdings-analysis"]?.count === 2 && byName(sessionItems)["holdings-analysis"]?.kind === "skill" && byName(sessionItems)["skill_view"] === undefined);
check("mcp tool marked mcp + kind tool", byName(sessionItems)["mcp__plan__update_plan"]?.mcp === true && byName(sessionItems)["mcp__plan__update_plan"]?.kind === "tool");
check("sorted by count desc", sessionItems[0].count >= sessionItems[1].count);

// last turn only (N=1): only turn-3's terminal → count 1, no skill
const last1 = byName(store.toolUsage(SID, 1));
check("turn:1 includes only last turn's tool", last1["terminal"]?.count === 1 && last1["holdings-analysis"] === undefined);

// last 2 turns (N=2): turn 2 + turn 3 → terminal x2, holdings-analysis x1, mcp x1
const last2 = byName(store.toolUsage(SID, 2));
check("turn:2 spans exactly two turns (off-by-one guard)", last2["terminal"]?.count === 2 && last2["holdings-analysis"]?.count === 1 && last2["mcp__plan__update_plan"]?.count === 1);

// last day: everything here is within 24h → equals session count
const day = byName(store.toolUsage(SID, "day"));
check("day includes recent rows", day["terminal"]?.count === 3 && day["holdings-analysis"]?.count === 2);

// lastAt is a real timestamp
check("lastAt is ms timestamp", sessionItems.every((i) => i.lastAt > 0 && i.lastAt <= now));

store.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

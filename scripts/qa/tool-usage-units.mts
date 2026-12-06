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

// --- normalization (review M2): Qoder backends emit title shapes that must not fragment the list
// into per-path pseudo-tools, and the two MCP spellings must merge into one row. ---
const SID2 = "s2";
put2("user", { text: "turn 1" }, now - 1000);
put2("tool", { title: "Read /Users/liang/Workspace/agent-dev-workspace/worktrees/agentus-dev/packages/web/src/a.ts" }, now - 900);
put2("tool", { title: "Read /Users/liang/Workspace/agent-dev-workspace/worktrees/agentus-dev/packages/web/src/b.ts" }, now - 800);
put2("tool", { title: "cd /Users/liang/Workspace/agentus-dev && git status" }, now - 700);
put2("tool", { title: "update_plan (agentus-plan MCP Server)" }, now - 600);
put2("tool", { title: "mcp__agentus_plan__update_plan" }, now - 500);
const norm = Object.fromEntries(store.toolUsage(SID2, "session").map((i) => [i.name, i]));
check("Qoder 'Read /path' fragments into one 'Read' row", norm["Read"]?.count === 2 && norm["/Users"] === undefined);
check("Qoder 'cd /dir && …' becomes 'cd', not a path", norm["cd"]?.count === 1);
check("two MCP spellings merge into one mcp row", norm["mcp__agentus_plan__update_plan"]?.count === 2 && norm["update_plan"] === undefined && norm["mcp__agentus_plan__update_plan"]?.mcp === true);

// --- real payload shape (review M1): toolSample returns the raw row so the client can show
// rawInput / rawOutput / content — the actual ACP fields, not a fabricated input/detail pair. ---
put2("tool", { title: "terminal: git status", rawInput: { cmd: "git status" }, rawOutput: "clean", content: [{ text: "terminal result" }] }, now - 400);
const sample = store.toolSample(SID2, "terminal") as Record<string, unknown> | null;
check("toolSample returns rawInput/rawOutput/content", !!sample && (sample as any).rawInput?.cmd === "git status" && (sample as any).rawOutput === "clean" && Array.isArray((sample as any).content));

// --- review m5: orphan tool rows before the first `user` must not count toward "last N turns".
const SID3 = "s3";
const put3 = (kind: string, payload: object, at: number) =>
  store.appendMessage({ sessionId: SID3, kind: kind as never, payload, createdAt: at });
put3("tool", { title: "terminal: orphan" }, now - 4000);  // before any user
put3("user", { text: "t1" }, now - 3000);
put3("tool", { title: "terminal: one" }, now - 2900);
put3("user", { text: "t2" }, now - 2000);
put3("tool", { title: "terminal: two" }, now - 1900);
put3("user", { text: "t3" }, now - 1000);
put3("tool", { title: "terminal: three" }, now - 900);
check("orphan tool before first user excluded from turn:3", (store.toolUsage(SID3, 3).find((i) => i.name === "terminal")?.count ?? 0) === 3);

// --- review m6: skill_manage is a tool, not a viewable SKILL.md.
put3("tool", { title: "skill_manage" }, now - 800);
const s3 = Object.fromEntries(store.toolUsage(SID3, "session").map((i) => [i.name, i]));
check("skill_manage classified as tool", s3["skill_manage"]?.kind === "tool");

function put2(kind: string, payload: object, at: number) {
  store.appendMessage({ sessionId: SID2, kind: kind as never, payload, createdAt: at });
}

store.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

// Named-mutation harness for the v0.62.5 explicit plan retire (issue #162) QA suite.
// Each mutation breaks one contract in the implementation, runs scripts/qa/plan-clear-sweep.mjs,
// requires the named assertion to turn RED, then restores the file. A surviving mutation is a
// test gap, not a pass.
// Run: npx tsx scripts/qa/mutation-plan-clear.mts   (MUTATION_ONLY=<substring> to filter)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
type Mutation = { name: string; file: string; old: string; next: string; test: string; expect: string; buildWeb?: boolean };
const M: Mutation[] = [
  { name: "store clearPlan actually deletes the live row", file: "packages/server/src/store/store.ts",
    old: "  clearPlan(sessionId: string): boolean {\n    const r = this.#db.prepare(\"delete from plans where session_id = ?\").run(sessionId);\n    return Number(r.changes) > 0;\n  }",
    next: "  clearPlan(sessionId: string): boolean {\n    void sessionId;\n    return false;\n  }",
    test: "scripts/qa/plan-clear-sweep.mjs", expect: "FAIL  MCP: clear_plan retires the card" },
  { name: "clear_plan keeps the one-writer ownership check (native ACP frames keep their card)", file: "packages/server/src/acp/session-manager.ts",
    old: "    if (!acceptsToolWrite(prev?.source, rowRendersFrames)) {\n      return {\n        ok: true, accepted: false, cleared: false, plan: prev ?? null,",
    next: "    if (false && !acceptsToolWrite(prev?.source, rowRendersFrames)) {\n      return {\n        ok: true, accepted: false, cleared: false, plan: prev ?? null,",
    test: "scripts/qa/plan-clear-sweep.mjs", expect: "FAIL  ownership: MCP clear_plan is refused" },
  { name: "empty items list is STILL a refusal, never an implicit clear", file: "packages/server/src/acp/session-manager.ts",
    old: "    if (!items.length) {\n      return {\n        ok: true, accepted: false, plan: prev ?? null,\n        reason: \"an empty list is not a plan — send the steps as they stand, or leave the plan alone\",\n      };\n    }",
    next: "    if (!items.length) {\n      this.#store.clearPlan(sessionId);\n      this.#emit({ t: \"plan\", sessionId, plan: null });\n      return { ok: true, accepted: true, plan: null };\n    }",
    test: "scripts/qa/plan-clear-sweep.mjs", expect: "FAIL  MCP: empty items list is STILL refused by name" },
  { name: "UI applies a null plan event (live card disappears without reload)", file: "packages/web/src/state.ts",
    old: "  #applyServerPlan(v: SessionView, plan: PlanSnapshot | null): void {\n    if (!plan) {\n      v.plan = null;\n      return;\n    }",
    next: "  #applyServerPlan(v: SessionView, plan: PlanSnapshot | null): void {\n    if (!plan) {\n      void v;\n      return;\n    }",
    test: "scripts/qa/plan-clear-sweep.mjs", expect: "FAIL  UI: plan bar disappears live after clear_plan", buildWeb: true },
];

let killed = 0, survived = 0;
const only = process.env.MUTATION_ONLY ?? "";
for (const m of M) {
  if (only && !m.name.includes(only)) continue;
  const abs = path.join(REPO, m.file);
  const orig = fs.readFileSync(abs, "utf8");
  if (!orig.includes(m.old)) {
    console.log(`FAIL  mutation ${m.name}: anchor not found in ${m.file}`);
    survived++;
    continue;
  }
  let out = "";
  const buildWeb = (): void => {
    if (!m.buildWeb) return;
    execFileSync("npm", ["run", "build", "-w", "@hermes-studio/web"], { cwd: REPO, encoding: "utf8", timeout: 120_000, stdio: "pipe" });
  };
  try {
    fs.writeFileSync(abs, orig.replace(m.old, m.next));
    buildWeb();
    try {
      out = execFileSync(process.execPath, ["--import", "tsx", m.test], { cwd: REPO, encoding: "utf8", timeout: 240_000 });
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string };
      out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    }
  } finally {
    fs.writeFileSync(abs, orig);
    try { buildWeb(); } catch { /* restore build happens in final verification */ }
  }
  const red = out.includes(m.expect);
  if (red) { killed++; console.log(`KILLED  ${m.name} — ${m.expect}`); }
  else {
    survived++;
    const fails = out.split("\n").filter((l) => l.startsWith("FAIL") || l.includes("FATAL")).slice(0, 4).join(" | ");
    console.log(`SURVIVED  ${m.name} — expected ${m.expect}${fails ? ` (saw: ${fails})` : ""}`);
  }
}
console.log(`\nmutation-plan-clear: ${killed} killed, ${survived} survived`);
process.exit(survived ? 1 : 0);

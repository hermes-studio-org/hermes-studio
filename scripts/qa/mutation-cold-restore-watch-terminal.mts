// Named mutations for #166 / #167 — each fix is reverted one at a time and the focused test must
// turn red (killed). Restores the file after every mutation.
// Run: npx tsx scripts/qa/mutation-cold-restore-watch-terminal.mts
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SM = path.join(ROOT, "packages/server/src/acp/session-manager.ts");
const RT = path.join(ROOT, "packages/server/src/watch/runtime.ts");
const COLD = ["node", "scripts/qa/cold-restore-replay-race.mjs"];
const WATCH = ["npx", "tsx", "scripts/qa/watch-terminal-prompt-units.mts"];

type Mut = { id: string; file: string; from: string; to: string; test: string[]; why: string };
const MUTS: Mut[] = [
  {
    id: "M1 #166 prompt-ready guard removed", file: SM,
    from: "    if (!s.conn || !s.info.acpSessionId || !s.handshakeDone) throw new Error(\"session not ready\");",
    to: "    if (!s.conn || !s.info.acpSessionId) throw new Error(\"session not ready\");",
    test: COLD,
    why: "prompt() accepts a turn while session/load is still in flight (#166)",
  },
  {
    id: "M3 #166 pending completion never drained", file: SM,
    from: "      this.#emitSessions();\n      this.#drainHeldCompletion(live);\n      return live.info;",
    to: "      this.#emitSessions();\n      return live.info;",
    test: COLD,
    why: "completion held during load is dropped instead of delivered after ready (#166)",
  },
  {
    id: "M4 #166 replay-window transcript flag forced false", file: SM,
    from: "      replayHadTranscript: this.#store.maxSeq(id) > 0,\n    };\n    this.#sessions.set(id, live);\n    this.#lastSettledTurn.delete(id);\n    live.info.lastAt",
    to: "      replayHadTranscript: false,\n    };\n    this.#sessions.set(id, live);\n    this.#lastSettledTurn.delete(id);\n    live.info.lastAt",
    test: COLD,
    why: "a resumed slot with history no longer drops its replay frames (#103/#166)",
  },
  {
    id: "M5 #167 terminal-state detection disabled", file: RT,
    from: "      const ended = isTerminalWatchState(w?.state ?? \"\") || (!w && it.reason === \"terminal\");",
    to: "      const ended = false;",
    test: WATCH,
    why: "done/closed/failed watches are treated as still open and told to finish again (#167)",
  },
  {
    id: "M6 #167 terminal-only prompt still prints finish command", file: RT,
    from: "    if (open.length) {",
    to: "    if (items.length) {",
    test: WATCH,
    why: "a batch with no open projects still carries the watch finish instruction (#167)",
  },
  {
    id: "M7 #167 mixed batch puts closed watch in the open list", file: RT,
    from: "      if (it.watchId) (ended ? closed : open).push(it.watchId);",
    to: "      if (it.watchId) open.push(it.watchId);",
    test: WATCH,
    why: "mixed prompt tells the owner to finish a watch that is already closed (#167)",
  },
  {
    id: "M8 #167 mixed warning dropped", file: RT,
    from: "    if (closed.length && open.length) {\n      lines.push(`以上已收口的项目无需再次收口；只需处理列出的待处理项目，不要对已收口项目重复 finish。`);\n    } else if (closed.length) {",
    to: "    if (closed.length && open.length) {\n      // mutated: warning dropped\n    } else if (closed.length) {",
    test: WATCH,
    why: "mixed prompt no longer warns against finishing the closed projects (#167)",
  },
  {
    id: "M9 #167 only done treated as terminal", file: RT,
    from: "      const ended = isTerminalWatchState(w?.state ?? \"\") || (!w && it.reason === \"terminal\");",
    to: "      const ended = w?.state === \"done\" || (!w && it.reason === \"terminal\");",
    test: WATCH,
    why: "closed_no_change / failed are not recognized as already-closed (#167)",
  },
];

const clean = { ...process.env };
for (const k of Object.keys(clean)) {
  if (k.startsWith("STUDIO_COCKPIT_") || k.startsWith("HERMES_STUDIO_COCKPIT_")) delete clean[k];
}

let killed = 0, survived = 0;
const results: string[] = [];
for (const m of MUTS) {
  const original = fs.readFileSync(m.file, "utf8");
  if (!original.includes(m.from)) {
    console.log(`  SETUP-FAIL ${m.id}: anchor not found in ${path.relative(ROOT, m.file)}`);
    survived++;
    results.push(`${m.id}: SETUP-FAIL`);
    continue;
  }
  let failed = false, detail = "";
  try {
    fs.writeFileSync(m.file, original.replace(m.from, m.to));
    try {
      execFileSync(m.test[0], m.test.slice(1), {
        cwd: ROOT, env: clean, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000,
      });
      detail = "tests still passed";
    } catch (e) {
      failed = true;
      const out = `${String(e.stdout ?? "")}\n${String(e.stderr ?? "")}`;
      const line = out.split("\n").find((l) => l.includes("FAIL ") || l.includes("SyntaxError") || l.includes("error [")) ?? "non-zero exit";
      detail = line.trim().slice(0, 170);
    }
  } finally {
    fs.writeFileSync(m.file, original);
  }
  if (failed) { killed++; console.log(`  killed   ${m.id} — ${detail}`); results.push(`${m.id}: killed — ${detail}`); }
  else { survived++; console.log(`  SURVIVED ${m.id} — ${m.why}`); results.push(`${m.id}: SURVIVED`); }
}
console.log(`\n${survived === 0 ? "PASS" : "FAIL"} — ${killed} killed, ${survived} survived`);
process.exit(survived === 0 ? 0 : 1);

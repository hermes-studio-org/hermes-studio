// Native Hermes goal mode (issue #186): wire parsing + the operator-facing phase classification.
//
// No server and no tokens: this drives the SAME `goalUpdateOf` reader the ACP loop uses and the
// SAME goalPhaseOf helper the bar renders. The end-to-end browser sweep proves the rest.
//
//   npx tsx scripts/qa/goal-mode-sweep.mts
const { goalUpdateOf } = await import("../../packages/server/src/acp/session-manager.ts");
const { goalNextStepOf, goalPhaseOf, goalReasonOf } = await import("../../packages/web/src/goalState.ts");
const { slashPaletteMatches, slashQueryOf, slashSubcommandMatches } = await import("../../packages/web/src/slashPalette.ts");

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `  — ${detail}` : ""}`);
};

const frame = (goal: unknown, revision = "rev-1") => ({
  sessionUpdate: "agent_thought_chunk",
  content: { type: "text", text: "" },
  _meta: { hermes: { kind: "goal", goal, revision } },
});

const rawGoal = {
  title: "ship goal mode",
  status: "active",
  turns_used: 2,
  max_turns: 20,
  contract: {
    outcome: "goal bar shipped", verification: "npm test", constraints: "no new scheduler",
    boundaries: "goal only", stop_when: "tests green",
  },
  subgoals: ["bar shows", "  ", "controls work"],
  gates: [{ command: "npm test", timeout_seconds: 60, max_retries: 3, attempts: 1, last_exit_code: 1 }],
  paused_reason: "user-paused",
  last_verdict: "blocked",
  last_reason: "needs a look",
  wait_barrier: { type: "pid", target: 4242, reason: "background process" },
  created_at: 100.5,
  updated_at: 200.5,
};

// ---- 1) the wire snapshot is normalized without losing operator-visible fields ----------------
const update = goalUpdateOf(frame(rawGoal));
const g = update?.goal;
check("goal frame parsed", !!g, JSON.stringify(update));
check("snake_case contract becomes camelCase", g?.contract.stopWhen === "tests green", JSON.stringify(g?.contract));
check("turn counters survive", g?.turnsUsed === 2 && g?.maxTurns === 20, `${g?.turnsUsed}/${g?.maxTurns}`);
check("blank criteria are dropped", g?.subgoals.length === 2, JSON.stringify(g?.subgoals));
check("gates keep command/attempts/exit", g?.gates[0]?.command === "npm test" && g?.gates[0]?.lastExitCode === 1,
  JSON.stringify(g?.gates));
check("wait barrier keeps target + reason",
  g?.waitBarrier?.type === "pid" && g?.waitBarrier?.target === 4242 && g?.waitBarrier?.reason === "background process",
  JSON.stringify(g?.waitBarrier));
check("revision rides with the state", update?.revision === "rev-1", update?.revision);

// ---- 2) null is a real clear; malformed is ignored (never a blank bar) ------------------------
const cleared = goalUpdateOf(frame(null, "rev-2"));
check("explicit null clears", cleared?.goal === null && cleared?.revision === "rev-2", JSON.stringify(cleared));
const malformed = goalUpdateOf(frame("not-an-object", "rev-3"));
check("malformed goal is ignored", malformed === null, JSON.stringify(malformed));
check("other hermes frames are not goal frames",
  goalUpdateOf({ sessionUpdate: "agent_thought_chunk", _meta: { hermes: { kind: "background", tasks: [] } } }) === null);

// ---- 3) every issue state maps to one operator-facing phase -----------------------------------
const base = {
  title: "x", status: "active", turnsUsed: 0, maxTurns: 10,
  contract: { outcome: "", verification: "", constraints: "", boundaries: "", stopWhen: "" },
  subgoals: [], gates: [],
};
const phase = (patch: Record<string, unknown>) => goalPhaseOf({ ...base, ...patch } as never);
check("active → running", phase({}) === "running");
check("wait barrier → waiting", phase({ waitBarrier: { type: "pid", target: 1 } }) === "waiting");
check("waiting on you → needs_user", phase({ status: "paused", pausedReason: "waiting on you: login" }) === "needs_user");
check("budget exhausted → budget", phase({ status: "paused", pausedReason: "turn budget exhausted (10/10)" }) === "budget");
check("user pause → paused", phase({ status: "paused", pausedReason: "user-paused" }) === "paused");
check("done → done", phase({ status: "done" }) === "done");
check("needs-user reason strips its prefix", goalReasonOf({ ...base, status: "paused", pausedReason: "waiting on you: login" } as never, "needs_user") === "login");
check("every non-done phase has a next step", ["running", "waiting", "needs_user", "paused", "budget"].every((p) => !!goalNextStepOf(p as never)));
check("done has no next step", goalNextStepOf("done") === "");

// ---- 4) the composer slash palette does not truncate /goal out of view ------------------------
const commands = [
  "help", "model", "tools", "context", "reset", "compress", "steer", "queue",
  "usage", "status", "refresh", "version", "title", "undo", "retry", "goal",
].map((name) => ({ name }));
const queried = slashPaletteMatches(commands, "go");
check("slash palette finds /goal for /go", queried.length === 1 && queried[0]?.name === "goal",
  JSON.stringify(queried));
const allMatches = slashPaletteMatches(commands, "");
check("bare / lists every command including /goal", allMatches.length === commands.length
  && allMatches.some((c) => c.name === "goal"), `${allMatches.length}/${commands.length}`);

// ---- 5) two-level completion is generic, but only for subcommands Studio can route ------------
const subStart = slashQueryOf("/goal ");
check("/goal + space opens subcommands", subStart?.kind === "subcommand"
  && subStart.command === "goal" && subStart.query === "", JSON.stringify(subStart));
const goalSubs = subStart?.kind === "subcommand" ? slashSubcommandMatches(subStart.command, subStart.query) : [];
check("/goal subcommand list is non-empty and includes controls", goalSubs.length >= 10
  && ["pause", "resume", "clear", "add", "status"].every((n) => goalSubs.some((s) => s.name === n)),
  goalSubs.map((s) => s.name).join(","));
const subPrefix = slashQueryOf("/goal st");
const prefixMatches = subPrefix?.kind === "subcommand"
  ? slashSubcommandMatches(subPrefix.command, subPrefix.query) : [];
check("/goal st filters to status", prefixMatches.length === 1 && prefixMatches[0]?.name === "status",
  prefixMatches.map((s) => s.name).join(","));
const subText = slashQueryOf("/goal 优化首页");
const textMatches = subText?.kind === "subcommand"
  ? slashSubcommandMatches(subText.command, subText.query) : [];
check("free text after /goal hides subcommands", textMatches.length === 0, `matches=${textMatches.length}`);
check("arguments after a chosen subcommand hide subcommands", slashQueryOf("/goal add 某个条件") === null);
check("a completed subcommand with space hides the palette", slashQueryOf("/goal pause ") === null);
const modelSub = slashQueryOf("/model ");
const modelMatches = modelSub?.kind === "subcommand"
  ? slashSubcommandMatches(modelSub.command, modelSub.query) : [];
check("/model exposes its reset subcommand", modelMatches.length === 1 && modelMatches[0]?.name === "reset",
  modelMatches.map((s) => s.name).join(","));
const modelText = slashQueryOf("/model 优化首页");
const modelTextMatches = modelText?.kind === "subcommand"
  ? slashSubcommandMatches(modelText.command, modelText.query) : [];
check("free text after /model hides subcommands", modelTextMatches.length === 0, `matches=${modelTextMatches.length}`);
const contextSub = slashQueryOf("/context ");
const contextMatches = contextSub?.kind === "subcommand"
  ? slashSubcommandMatches(contextSub.command, contextSub.query) : [];
check("/context exposes its all subcommand", contextMatches.length === 1 && contextMatches[0]?.name === "all",
  contextMatches.map((s) => s.name).join(","));
for (const name of ["tools", "queue"]) {
  const q = slashQueryOf(`/${name} `);
  const matches = q?.kind === "subcommand" ? slashSubcommandMatches(q.command, q.query) : [];
  check(`/${name} does not advertise unrouted CLI subcommands`, matches.length === 0,
    matches.map((s) => s.name).join(","));
}
const bareGoal = slashQueryOf("/goal");
check("/goal without a space is still a top-level command", bareGoal?.kind === "command"
  && bareGoal.query === "goal", JSON.stringify(bareGoal));

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

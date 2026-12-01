/**
 * Issue #125 — `session model` / `session context-window`, end to end.
 *
 * Self-contained: its OWN port, OWN data dir, OWN HOME, a real server (tsx, in place) and real CLI
 * subprocesses through BOTH entry points (`bin/hermes-studio.mjs` launcher and `bin/cli.mjs`).
 * Every CLI call goes through a clean-env wrapper: inherited cockpit endpoint/token/session and
 * runtime session markers are stripped, then the instance under test is set explicitly. Without
 * that, a CLI run from inside an agent reaches live :8788 and fails as unknown command / bad_token.
 *
 *   node scripts/qa/session-model-context-cli-e2e.mjs
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdtempSync } from "node:fs";
import { createServer as createTcp } from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const LAUNCHER = path.join(ROOT, "bin/hermes-studio.mjs");
const CLI = path.join(ROOT, "bin/cli.mjs");
const SERVER = path.join(ROOT, "packages/server/src/index.ts");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const freePort = () => new Promise((res, rej) => {
  const s = createTcp();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
// Workspace rule: probes/artifacts go under the Hermes scratch dir, never the system temp dir.
const scratch = path.join(process.env.HOME ?? "", ".hermes", "cache", "scratch");
fs.mkdirSync(scratch, { recursive: true });
const DATA = mkdtempSync(path.join(scratch, `studio-125-data-`));
const HOME = mkdtempSync(path.join(scratch, `studio-125-home-`));
const WORK = mkdtempSync(path.join(scratch, `studio-125-ws-`));

console.log("== Issue #125 — session model / context CLI E2E ==");
console.log(`base=${BASE} data=${DATA}`);

let log = "";
const server = spawn(TSX, [SERVER], {
  detached: true,
  cwd: ROOT,
  env: {
    ...process.env, NODE_ENV: "development", HOME, HERMES_HOME: HOME,
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA,
    MOCK_SLOW_MS: "20",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.on("data", (d) => { log += String(d); });
server.stderr.on("data", (d) => { log += String(d); });

const shutdown = () => {
  try { process.kill(-server.pid, "SIGKILL"); } catch { /* already gone */ }
};
process.on("exit", shutdown);

let booted = false;
for (let i = 0; i < 240; i++) {
  try { if ((await fetch(`${BASE}/healthz`)).ok) { booted = true; break; } } catch { /* booting */ }
  if (server.exitCode !== null) break;
  await sleep(250);
}
if (!booted) {
  console.error("isolated server never came up:\n" + log.slice(-4000));
  shutdown();
  process.exit(1);
}
check("isolated server is up on its own port", booted, BASE);

const token = () => fs.readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const api = async (p, init = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

// Point the builtin hermes row at the deterministic mock agent: its advertised model list is what
// setModel validates against, so we can prove a real switch happened without a live agent/home.
const { body: backends } = await api("/api/backends");
const hermes = (backends ?? []).find((b) => b.id === "hermes");
if (!hermes) { console.error("no hermes backend row:\n" + JSON.stringify(backends).slice(0, 1000)); shutdown(); process.exit(1); }
await api("/api/backends/hermes", {
  method: "PUT",
  body: JSON.stringify({
    ...hermes, cmd: process.execPath, args: [path.join(ROOT, "packages/server/mock/agent.mjs")],
    home: null, env: [], profile: null, cwd: null,
  }),
});

await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: true } }) });

const created = await api("/api/sessions", {
  method: "POST",
  body: JSON.stringify({ backend: "hermes", cwd: WORK, title: "issue-125-probe" }),
});
const ID = created.body?.id;
if (!ID) { console.error("could not create session: " + JSON.stringify(created.body)); shutdown(); process.exit(1); }
let row = null;
for (let i = 0; i < 150; i++) {
  const r = await api("/api/sessions");
  row = [...(r.body?.live ?? []), ...(r.body?.cold ?? [])].find((s) => s.id === ID) ?? null;
  if (row?.status === "ready") break;
  if (row?.status === "error") break;
  await sleep(200);
}
check("mock session reached ready", row?.status === "ready", JSON.stringify(row?.status ?? row));
if (row?.status !== "ready") { console.error(log.slice(-3000)); shutdown(); process.exit(1); }

/** Clean env for EVERY child: strip inherited cockpit identity/endpoint and runtime markers, then
 *  set the instance under test explicitly. Both entry points use the operator credential in DATA. */
const cleanEnv = (extra = {}) => {
  const env = { ...process.env };
  for (const k of [
    "HERMES_STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_BIN",
    "HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE",
    "AGENTUS_ENDPOINT", "AGENTUS_COCKPIT_TOKEN", "AGENTUS_COCKPIT_SESSION", "AGENTUS_COCKPIT_BIN",
  ]) delete env[k];
  return Object.assign(env, {
    HOME, HERMES_HOME: HOME, HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_ENDPOINT: BASE, HERMES_STUDIO_PORT: String(PORT), ...extra,
  });
};
const run = (bin, args) => {
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: ROOT, env: cleanEnv(), encoding: "utf8", timeout: 45000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* --help prints prose */ }
  return { code: r.status, json, out: r.stdout, err: r.stderr };
};
const cli = (args) => run(LAUNCHER, args);
const ok = (args) => {
  const r = cli(args);
  if (!r.json?.success) throw new Error(`${args.join(" ")}: ${r.err || r.out}`);
  return r.json.data;
};
const codeOf = (args) => cli(args).json?.error?.code;

// --- capabilities + both entry points -----------------------------------------
console.log("\n[capabilities + launcher]");
const caps = ok(["capabilities"]);
const named = new Set((caps.commands ?? []).map((c) => c.name));
check("capabilities registers session model", named.has("session model"));
check("capabilities registers session context-window", named.has("session context-window"));
check("capabilities no longer registers session context", !named.has("session context"));
check("capabilities documents bad_budget + the three tiers",
  JSON.stringify(caps.model_context?.error_codes ?? {}).includes("bad_budget")
  && JSON.stringify(caps.model_context?.budget_tiers ?? {}).includes("262144"));
check("launcher help lists the new verbs", cli(["--help"]).out.includes("session context-window"));
check("launcher routes session model to the CLI", cli(["session", "model", ID]).json?.success === true);
check("direct cli.mjs entry also answers", run(CLI, ["session", "context-window", ID]).json?.success === true);
check("old session context verb is gone (no alias)", codeOf(["session", "context", ID]) === "bad_request");

// --- reads ---------------------------------------------------------------------
console.log("\n[read-back]");
const m0 = ok(["session", "model", ID]);
const c0 = ok(["session", "context-window", ID]);
check("model read carries model + context_budget", typeof m0.model === "string" && "context_budget" in m0,
  JSON.stringify(m0));
check("context read carries model + context_budget", "model" in c0 && "context_budget" in c0, JSON.stringify(c0));
check("initial model is what the mock advertises", m0.model === "mock:fast", String(m0.model));
check("read reports available models", m0.available_models?.includes("mock:deep"), JSON.stringify(m0.available_models));

// --- model write ---------------------------------------------------------------
console.log("\n[model write]");
const m1 = ok(["session", "model", ID, "mock:deep"]);
check("switch answers the new model", m1.model === "mock:deep", JSON.stringify(m1));
check("switch is readable back through the CLI", ok(["session", "model", ID]).model === "mock:deep");
const browserPool = await api("/api/sessions");
const browserRow = (browserPool.body?.live ?? []).find((s) => s.id === ID);
check("the web/REST path sees the same model (one state machine)",
  browserRow?.models?.currentModelId === "mock:deep", String(browserRow?.models?.currentModelId));
const m2 = ok(["session", "model", ID, "mock:vision", "--remember"]);
check("--remember switch lands and reads back", m2.model === "mock:vision" && ok(["session", "model", ID]).model === "mock:vision",
  JSON.stringify(m2));
check("--remember with no pick is a bad_request", codeOf(["session", "model", ID, "--remember"]) === "bad_request");
check("unknown model is refused with a stable code", codeOf(["session", "model", ID, "mock:notthere"]) === "unknown_model");

// --- context tiers -------------------------------------------------------------
console.log("\n[context tiers]");
for (const [flag, expected] of [["--256k", 262144], ["--512k", 524288], ["--1m", 1048576]]) {
  const d = ok(["session", "context-window", ID, flag]);
  check(`${flag} sets ${expected}`, d.context_budget === expected && d.context_limit === expected, JSON.stringify(d));
  check(`${flag} is readable back`, ok(["session", "context-window", ID]).context_budget === expected);
  check(`${flag} answers model too`, typeof d.model === "string", JSON.stringify(d.model));
}
const cleared = ok(["session", "context-window", ID, "--auto"]);
check("--auto clears the session override AND the model memory",
  cleared.context_limit === null && cleared.model_context_limit === null, JSON.stringify(cleared));
check("--auto is not silently left at a tier", cleared.budget_source !== "session" && cleared.budget_source !== "model",
  String(cleared.budget_source));

// --- bad_budget (no clamp) -----------------------------------------------------
console.log("\n[bad_budget]");
for (const bad of ["--400k", "--64k", "262144", "--0"]) {
  const r = cli(["session", "context-window", ID, bad]);
  check(`${bad} => bad_budget`, r.code !== 0 && r.json?.error?.code === "bad_budget", JSON.stringify(r.json?.error));
  const msg = String(r.json?.error?.message ?? "");
  check(`${bad} message lists all three tiers`,
    ["262144", "524288", "1048576"].every((n) => msg.includes(n)), msg);
}
check("two tiers at once => bad_budget", codeOf(["session", "context-window", ID, "--256k", "--512k"]) === "bad_budget");
const rawBad = await api(`/api/cockpit/session-context`, {
  method: "POST", body: JSON.stringify({ id: ID, budget: 400000 }),
});
check("raw REST caller also gets bad_budget (server-side guard)",
  rawBad.status === 400 && rawBad.body?.error === "bad_budget", JSON.stringify(rawBad.body));
check("the refused budget did not change the session", ok(["session", "context-window", ID]).context_limit === null);

// --- busy => target_busy, no queue ---------------------------------------------
console.log("\n[busy => target_busy]");
ok(["session", "context-window", ID, "--256k"]);
const beforeBusy = ok(["session", "model", ID]);
check("pre-busy baseline is mock:vision / 262144",
  beforeBusy.model === "mock:vision" && beforeBusy.context_budget === 262144, JSON.stringify(beforeBusy));
await api(`/api/sessions/${ID}/prompt`, { method: "POST", body: JSON.stringify({ text: "[slow] 我在忙" }) });
await sleep(1400);
const busyErr = cli(["session", "model", ID, "mock:fast"]).json?.error;
check("model switch on a busy session => target_busy", busyErr?.code === "target_busy");
check("busy hint never suggests a nonexistent --interrupt flag", !/--interrupt/.test(JSON.stringify(busyErr ?? {})), JSON.stringify(busyErr));
check("context write on a busy session => target_busy", codeOf(["session", "context-window", ID, "--1m"]) === "target_busy");
const during = ok(["session", "model", ID]);
check("nothing changed while busy", during.model === "mock:vision" && during.context_budget === 262144, JSON.stringify(during));
// Explicitly settle the turn, then confirm no deferred write fired: that is the "no new queue" proof.
ok(["session", "stop", ID]);
await sleep(700);
const after = ok(["session", "model", ID]);
check("no queued write fires after the turn ends", after.model === "mock:vision" && after.context_budget === 262144,
  JSON.stringify(after));
check("idle session accepts a write again", ok(["session", "model", ID, "mock:fast"]).model === "mock:fast");

// --- existing verbs unchanged --------------------------------------------------
console.log("\n[no regression]");
check("session show still works", cli(["session", "show", ID]).json?.success === true);
check("session list still works", cli(["session", "list"]).json?.success === true);
check("unknown session id is a stable not_found", codeOf(["session", "model", "no-such-id"]) === "not_found");

// --- cold slots: the read-back half the web picker also has to agree on ---------------------
// A stopped session has no agent but keeps its last handshake snapshot. setModel on such a row
// writes pendingModelId, and setContextLimit's remembered window lives in the model store, so
// these two reads are exactly where a rail-projection shortcut used to lie.
console.log("\n[cold slot read-back]");
const coldCreated = await api("/api/sessions", {
  method: "POST",
  body: JSON.stringify({ backend: "hermes", cwd: WORK, title: "issue-125-cold" }),
});
const COLD = coldCreated.body?.id;
if (!COLD) { console.error("could not create cold probe: " + JSON.stringify(coldCreated.body)); shutdown(); process.exit(1); }
let coldRow = null;
for (let i = 0; i < 150; i++) {
  const r = await api("/api/sessions");
  coldRow = [...(r.body?.live ?? []), ...(r.body?.cold ?? [])].find((s) => s.id === COLD) ?? null;
  if (coldRow?.status === "ready") break;
  await sleep(200);
}
check("cold probe reached ready before stop", coldRow?.status === "ready", String(coldRow?.status));
// The mock only advertises models during a real turn. Without one a cold row has no handshake
// snapshot at all, which would make the "stale currentModelId" case impossible to reproduce.
await api(`/api/sessions/${COLD}/prompt`, {
  method: "POST", body: JSON.stringify({ text: "cold probe handshake" }),
});
await sleep(1600);
const snapshot = ok(["session", "model", COLD]);
check("cold probe has a handshake model snapshot", snapshot.model === "mock:fast", JSON.stringify(snapshot));
// Remember a 512k window on the model BEFORE the slot goes cold — same store write the web picker
// does, and the source #119's rail projection deliberately drops for cold rows.
const remembered = await api("/api/cockpit/session-context", {
  method: "POST", body: JSON.stringify({ id: COLD, budget: 524288, remember: true }),
});
check("raw REST seeds a remembered model window", remembered.status === 200, JSON.stringify(remembered.body));
const closed = await api("/api/cockpit/stop", { method: "POST", body: JSON.stringify({ id: COLD, close: true }) });
check("cold probe closed through the explicit close path", closed.status === 200 && closed.body?.closed === true,
  JSON.stringify(closed.body));
let isCold = false;
for (let i = 0; i < 100; i++) {
  const r = await api("/api/sessions");
  if ((r.body?.cold ?? []).some((s) => s.id === COLD)) { isCold = true; break; }
  await sleep(200);
}
check("stopped probe is now a cold row", isCold);
if (!isCold) { console.error(log.slice(-2000)); shutdown(); process.exit(1); }
const coldBefore = ok(["session", "model", COLD]);
check("cold read keeps the handshake model before any pending pick", coldBefore.model === "mock:fast", JSON.stringify(coldBefore));
const coldWrite = ok(["session", "model", COLD, "mock:deep"]);
check("cold write answers the pending model, not the stale snapshot", coldWrite.model === "mock:deep", JSON.stringify(coldWrite));
check("cold write reads back through a fresh CLI call", ok(["session", "model", COLD]).model === "mock:deep");
const coldRead = ok(["session", "model", COLD]);
check("cold read reports both current and pending ids", coldRead.model === "mock:deep" && coldRead.pending_model === "mock:deep",
  JSON.stringify(coldRead));
const coldCtx = ok(["session", "context-window", COLD]);
check("cold context uses the remembered model window (full info, not rail projection)",
  coldCtx.context_budget === 524288 && coldCtx.budget_source === "model" && coldCtx.model_context_limit === 524288,
  JSON.stringify(coldCtx));

// --- `--remember` really writes back (isolated config only) --------------------
console.log("\n[--remember write-back]");
const cfg = path.join(HOME, "config.yaml");
fs.writeFileSync(cfg, "model:\n  default: mock:fast\n");
const currentBackends = (await api("/api/backends")).body ?? [];
const hermesNow = currentBackends.find((b) => b.id === "hermes");
await api("/api/backends/hermes", {
  method: "PUT",
  body: JSON.stringify({ ...hermesNow, home: HOME }),
});
ok(["session", "model", ID, "mock:deep"]);
check("a plain pick does NOT rewrite the agent config", fs.readFileSync(cfg, "utf8").includes("mock:fast")
  && !fs.readFileSync(cfg, "utf8").includes("mock:deep"), fs.readFileSync(cfg, "utf8").trim());
ok(["session", "model", ID, "mock:vision", "--remember"]);
check("--remember writes the pick to the model default (web picker semantics)",
  fs.readFileSync(cfg, "utf8").includes("mock:vision"), fs.readFileSync(cfg, "utf8").trim());

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
shutdown();
// The port must really be free before we declare success (never guess, always verify).
let released = false;
for (let i = 0; i < 40; i++) {
  try { await fetch(`${BASE}/healthz`); } catch { released = true; break; }
  await sleep(150);
}
check("isolated port released after cleanup", released);
console.log(`== FINAL: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);

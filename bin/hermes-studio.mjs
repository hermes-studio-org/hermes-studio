#!/usr/bin/env node
/**
 * `hermes-studio` — the command an npm install gives you.
 *
 *   npx hermes-studio                 # start the cockpit on :8788
 *   npx hermes-studio --port 9000     # …somewhere else
 *   npx hermes-studio --data ~/work   # …with its state in a directory you chose
 *   npx hermes-studio --where         # print the resolved paths and exit (nothing starts)
 *
 * This file holds no product logic on purpose. It checks the one hard prerequisite
 * (Node >= 22.5 — the store is `node:sqlite`), maps flags onto the server's own
 * environment variables, and starts `packages/server/src/index.ts` through tsx. There is
 * no build step: the server runs TypeScript in place, in a checkout and in an installed
 * package alike, so `npm i -g hermes-studio` never needs a compiler on the user's machine.
 *
 * WHY `--where` RUNS THE SERVER instead of computing paths here: where the data lives is
 * decided in exactly one place (`packages/server/src/index.ts`). A second
 * implementation here would be a second answer to "where
 * did my sessions go" — the one question in this project that must never have two
 * answers. With HERMES_STUDIO_PRINT_PATHS=1 the server prints its own resolution (data dir,
 * web bundle, companion APK, node version) and exits before it opens anything.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { resolveBrand } from "../packages/shared/src/brand.mjs";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(PKG_ROOT, "packages/server/src/index.ts");
const require = createRequire(import.meta.url);

const USAGE = (brand) => `hermes-studio — ${brand.isDefault ? "" : `${brand.name}: `}multi-session web cockpit for ACP-speaking coding agents

Usage
  hermes-studio [options]

Options
  -p, --port <n>     port to listen on                 (HERMES_STUDIO_PORT, default 8788)
  -d, --data <dir>   where state lives — sqlite, login, settings
                                                       (HERMES_STUDIO_DATA, default ~/.hermes-studio)
  -o, --open         open the cockpit in your browser once it is up
      --where        print the resolved paths and exit (starts nothing)
  -h, --help         this text
  -v, --version      print the version

Commands (client side — agent verbs use the cockpit identity; OPERATOR ONLY ones use <DATA>/auth.token)
  hermes-studio backend list                     OPERATOR ONLY — backend rows + their handshake mode tiers
  hermes-studio backend mode <id> <档位|--clear>  OPERATOR ONLY — set a row's NEW-session default mode;
                                                 never overrides a session that already chose a mode
  hermes-studio voice-hotwords list [--session <id>] [--effective]
                                   manage speech recognition (ASR) voice hotwords — correct words the
                                   recogniser gets wrong; --effective shows the words the next ASR
                                   request carries (fixed always returned; CAS token for writes)
  hermes-studio voice-hotwords add <词|词=权重>… [--file <path>] [--replace] [--dry-run]
  hermes-studio voice-hotwords remove <词>… [--file <path>] [--dry-run]
  hermes-studio voice-hotwords set <词|词=权重>… [--file <path>] [--dry-run]
                                   agent-writable ASR hotwords; --dry-run never writes, writes are
                                   CAS-checked (code:conflict on a concurrent settings-page edit).
                                   Run \`voice-hotwords\` with no verb for the full command list.
  hermes-studio workflow template list|show|params|create|delete
  hermes-studio workflow instance list|start|show|watch|continue|cancel
  hermes-studio workflow node show|chat|transcript|approve|reject
                                   Agent工作流: templates, instances, DAG nodes, human gates.
                                   Run \`hermes-studio workflow\` for the full command list.
  hermes-studio session list                 who you are + every session in scope
  hermes-studio session show <id>            one session in detail + any approval it waits on
  hermes-studio session model <id> [<provider/model>] [--remember]
  hermes-studio session context-window <id> [--256k|--512k|--1m|--auto]
                                   read or set the session's model / context window (issue #125)
  hermes-studio session messages <id> [--tail N]
  hermes-studio session plan <id>
  hermes-studio session send <id> <text…>    deliver a message into another session (operator-gated);
                                       add --wake to also start a cold target
  hermes-studio session wake <id>            start a cold session's process (same switch as send)
  hermes-studio model default [<provider/model|choiceId>] [--backend <id>] [--profile <name>]
                                   read or set the profile's persisted default model — no session
                                   involved; atomic write, a refusal keeps the previous default
  hermes-studio capabilities                 the CLI's contract, self-describing
  hermes-studio skill [--path]               the CLI's manual, as shipped in the package

  Inside a session they are called as:  "$STUDIO_COCKPIT_BIN" session list
  The cockpit hands that path (this very file) plus endpoint/token/session in the environment.
  When STUDIO_COCKPIT_BIN is unset — a gateway that has not picked the Studio plugin up yet —
  use ~/.hermes-studio/bin/hermes-studio, the wrapper Studio writes at boot.

The server reads more environment variables than these (agent backends, auth,
speech). They are listed in the README, and the boot log prints the ones in play.

Requirements
  Node >= 22.5 (the store is node:sqlite) and at least one ACP agent CLI on PATH —
  "hermes acp" or "qodercli --acp". Without one the cockpit still runs; it just has no
  backend to open a session on. Check the agent side with: hermes acp --check
`;

function fail(message) {
  console.error(`hermes-studio: ${message}`);
  process.exit(1);
}

// node:sqlite landed in 22.5 — check before anything else, same bound as scripts/start.sh.
{
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj < 22 || (maj === 22 && min < 5)) {
    fail(`needs Node >= 22.5 (node:sqlite); this is ${process.versions.node}.\n`
      + `  nvm: nvm install 22 && nvm use 22   ·   homebrew: brew install node`);
  }
}

// Client subcommands, not flags: hand the rest of the argv to the CLI in its own process, so this file
// keeps holding no product logic. Top-level await keeps the dispatch from indenting the whole launcher
// into an `else` block.
//
// `session` is the noun the session-scoped verbs hang off; `workflow` is the Agent工作流 noun
// (template / instance / node); `voice-hotwords` manages ASR hotwords (words the recogniser gets
// wrong); `backend` configures a backend row's NEW-session default mode (operator-only, refused for
// in-session agents); `capabilities` and `skill` sit at the top level because they describe the CLI
// itself, not a session. `hotwords` is deliberately NOT an alias — it is a brand-new noun with no back-compat.
const CLIENT_NOUNS = new Set(["session", "model", "backend", "workflow", "voice-hotwords", "capabilities", "skill"]);
if (CLIENT_NOUNS.has(process.argv[2])) {
  const child = spawn(process.execPath, [path.join(PKG_ROOT, "bin/cli.mjs"), ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  const code = await new Promise((resolve) => child.on("exit", (c, signal) => resolve(signal ? 130 : c ?? 0)));
  process.exit(code);
}

/** The help text's description sentence follows the brand when one is configured (data dir or
 *  HERMES_STUDIO_BRAND); unconfigured → exactly the built-in sentence. Command prefixes never. */
function usageText() {
  const home = homedir();
  const dataDir = opts.data ?? (process.env.HERMES_STUDIO_DATA?.trim() || path.join(home, ".hermes-studio"));
  return USAGE(resolveBrand({ dataDir, env: process.env }));
}

const opts = { port: undefined, data: undefined, open: false, where: false };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const takeValue = (name) => {
    const inline = a.includes("=") ? a.slice(a.indexOf("=") + 1) : null;
    if (inline !== null) return inline;
    const next = argv[++i];
    if (next === undefined) fail(`${name} needs a value`);
    return next;
  };
  if (a === "-h" || a === "--help") { process.stdout.write(usageText()); process.exit(0); }
  else if (a === "-v" || a === "--version") {
    console.log(require(path.join(PKG_ROOT, "package.json")).version);
    process.exit(0);
  }
  else if (a === "-o" || a === "--open") opts.open = true;
  else if (a === "--where") opts.where = true;
  else if (a === "-p" || a === "--port" || a.startsWith("--port=")) {
    const v = takeValue("--port");
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 65535) fail(`--port wants 1-65535, got "${v}"`);
    opts.port = n;
  }
  else if (a === "-d" || a === "--data" || a.startsWith("--data=")) {
    opts.data = path.resolve(takeValue("--data"));
  }
  else fail(`unknown option "${a}" (try --help)`);
}

if (!fs.existsSync(SERVER)) {
  fail(`this package is incomplete — ${SERVER} is missing. Reinstall: npm i -g hermes-studio@latest`);
}

// tsx ships a loader entry at its package root (`exports["."] → dist/loader.mjs`); resolve
// it to an absolute file URL so `--import` works no matter which directory the user is in.
let loader = null;
try {
  loader = pathToFileURL(require.resolve("tsx")).href;
} catch { /* fall through to the bare specifier below */ }
if (loader && !fs.existsSync(fileURLToPath(loader))) loader = null;
if (!loader) loader = "tsx"; // resolvable from PKG_ROOT/node_modules in the normal install

const env = { ...process.env };
if (opts.port !== undefined) env.HERMES_STUDIO_PORT = String(opts.port);
if (opts.data !== undefined) env.HERMES_STUDIO_DATA = opts.data;
if (opts.where) env.HERMES_STUDIO_PRINT_PATHS = "1";

const port = env.HERMES_STUDIO_PORT ?? "8788";
if (!opts.where) {
  console.log(`[hermes-studio] starting — open http://localhost:${port} when it is up (Ctrl-C stops it)`);
}

const child = spawn(process.execPath, ["--import", loader, SERVER], {
  cwd: PKG_ROOT, // so a bare `tsx` specifier and the package's own node_modules both resolve
  env,
  stdio: "inherit",
});
child.on("error", (err) => fail(`could not start the server: ${err.message}`));

if (opts.open && !opts.where) {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const timer = setTimeout(() => {
    const open = spawn(opener, [`http://localhost:${port}`], { detached: true, stdio: "ignore" });
    open.on("error", () => {}); // no opener on this box is not worth a line of noise
    open.unref();
  }, 1500);
  timer.unref();
}

// Ctrl-C reaches the child through the shared process group; these handlers exist so a
// signal sent to this process alone still takes the server (and its agent children) down.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => { try { child.kill(sig); } catch { /* already gone */ } });
}
child.on("exit", (code, signal) => {
  process.exit(signal ? 130 : code ?? 0);
});

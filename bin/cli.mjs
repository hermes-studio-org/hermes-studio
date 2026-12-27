#!/usr/bin/env node
import "../packages/shared/src/env-alias.mjs"; // env-alias: mirror legacy AGENTUS_* -> HERMES_STUDIO_*
/**
 * `hermes-studio <command>` — the CLI client: sessions, their transcripts and plans, and the gated
 * cross-session `send`. Dispatched by `bin/hermes-studio.mjs`, which is also what the cockpit hands agents
 * as `HERMES_STUDIO_COCKPIT_BIN`, so there is exactly one command and one spelling everywhere.
 *
 * SHAPE: noun, then verb — `hermes-studio session list|show|model|context|messages|plan|send|wake|create|stop`
 * The five things an agent needs are all about ONE object (a session), so the noun is not decoration:
 * it keeps `list` from meaning "list what?" and leaves the top level free for the two commands that
 * are NOT about a session — `capabilities` (this CLI's contract) and `skill` (its manual). The
 * session id is a POSITIONAL argument, like `docker logs <id>` / `git show <rev>`: it is the object
 * the verb acts on, not an option, and `--tail` stays an option exactly because it is a modifier.
 *
 * IDENTITY AND SECRETS
 * The cockpit sets `HERMES_STUDIO_COCKPIT_ENDPOINT` / `_TOKEN` / `_SESSION` in the agent's own environment
 * when it spawns it; this file only reads them. NEVER echo/export/print them: one is your session, the
 * other is the key to it. Nothing here takes a token on the command line — a command line ends up in
 * `ps` and in shell history, an environment does not.
 *
 * OUTPUT CONTRACT
 * stdout carries ONE JSON document: `{ success, data, meta }`. Anything a human reads goes to stderr,
 * so a caller can pipe stdout straight into `jq`. A refusal is `{ success: false, error: { code,
 * message } }` on stdout plus a non-zero exit; the code is a STABLE string (`target_busy`,
 * `sends_disabled`, …) that a model can branch on.
 */
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { resolveBrand } from "../packages/shared/src/brand.mjs";

/** This package's root — `bin/` is one level down. Resolved from the FILE, never from cwd: the CLI is
 *  run from inside an agent's session, whose cwd is the operator's project. */
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The identity channels, in order of authority (#15, #106).
 *
 *  ① the environment — what the cockpit puts in the child it spawns. Still the correct channel for an
 *    in-process backend, and the ONLY one an agent could ever see before this file existed;
 *  ② `~/.hermes-studio/cockpit/<agent-session-id>.json` — for a runtime that owns the session in a shared
 *    gateway (Hermes 0.23+), where the turn's tool processes inherit the GATEWAY's environment and a
 *    per-session secret cannot travel that way. The file is named by the agent-side session id, which
 *    is the one per-session fact such a process does carry (`HERMES_SESSION_CHAT_ID` is byte-identical
 *    to the cockpit's `acp_session_id`), so the lookup needs nothing but what the runtime says about
 *    itself;
 *  ③ the operator credential — a HUMAN at a shell, never an agent (see `inAgentTurn()`).
 *
 *  Both ① and ② are a SESSION identity: they read and dispatch, and they may not touch history (#73). */
const AGENT_SESSION_MARKERS = ["HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE"];

/** Where the cockpit publishes a session's identity as a file (#106). */
const IDENTITY_DIR = path.join(process.env.HOME ?? "", ".hermes-studio", "cockpit");
/** How long a TOOL process waits for that file, in ms. The publisher writes it at spawn, at resume and
 *  at the start of every turn; right after a cockpit restart the write lands a moment after the agent's
 *  first tool call, which is exactly the gap this covers. `HERMES_STUDIO_IDENTITY_WAIT_MS=0` disables it. */
const IDENTITY_WAIT_MS = Math.max(0, Number(process.env.HERMES_STUDIO_IDENTITY_WAIT_MS ?? 2000) || 0);
/** The absolute paths this process actually tried, in order. `no_identity` quotes these verbatim. */
const IDENTITY_TRIED = [];

// #139: two names for the same four values, because the two channels that carry them have different
// rules. The in-process env channel emits both; the gateway-owned channel can only ever carry
// `STUDIO_COCKPIT_*` (`register_session_env` rejects `HERMES_*` — that namespace is core's). Read the
// new name first and keep the old one working, so a preset written before this change, or an env line
// a human copied out of an older message, still authenticates.
const envPair = (name, legacy) =>
  (process.env[name] ?? "").trim() || (process.env[legacy] ?? "").trim();
const ENV_ENDPOINT = envPair("STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_ENDPOINT").replace(/\/+$/, "");
const ENV_TOKEN = envPair("STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_TOKEN");
const ENV_SELF = envPair("STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_SESSION");
const FILE_IDENTITY = ENV_TOKEN && ENV_SELF ? null : await resolveIdentityFile();
const ENDPOINT = ENV_ENDPOINT || FILE_IDENTITY?.endpoint || "";
const TOKEN = ENV_TOKEN || FILE_IDENTITY?.token || "";
const SELF = ENV_SELF || FILE_IDENTITY?.session || "";
/** A session identity is in hand (from either channel) — narrow scope, and NOT the operator. */
const AGENT = Boolean(TOKEN && SELF);

const brandForUsage = resolveBrand({
  dataDir: process.env.HERMES_STUDIO_DATA?.trim() || path.join(process.env.HOME ?? "", ".hermes-studio"),
  env: process.env,
});
const USAGE = `hermes-studio — ${brandForUsage.isDefault ? "" : `${brandForUsage.name}: `}read the cockpit from inside a session, and (if the operator allowed it) talk to
another one

  hermes-studio session list [flags]        who you are + the sessions in scope that match
        --here            only MY workspace (usually what you want)
        --workspace <p>   only that workspace            --status running|ready|cold
        --waiting         only sessions with an approval outstanding (the operator's queue)
        --since <when>    activity within 30m/2h/1d/2w or 2026-10-17[T14:30]
        --created-since <when>   same grammar, measured against CREATION
        --grep <text>     title substring        --sort last|created|name
        --limit N         default 20, max 1000    --offset N   page through the rest
        --all include 已归档   --include-self   --by workspace    bucket the page by workspace (groups + sessions)
        --archived        ONLY the 已归档 ones (the default view never shows them)
        --table           print a HUMAN table instead of JSON (for people, not for pipes)
                          归档 ≠ 删除: an archived session keeps its transcript and comes back with
                          "session unarchive <id>". Only "session delete" purges anything.
  hermes-studio session rename <id> <title…> | --auto    name it (attributed to you)
  hermes-studio session show <id>           one session in detail, with any approval it is waiting on
  hermes-studio session model <id> [<provider/model|choiceId>] [--remember]
                                       no pick = read the current model; with a pick = switch THIS
                                       session only (never touches the profile default). --remember
                                       also writes the pick to the profile's model default — the web
                                       picker's plain-click semantics. A busy session is NOT refused:
                                       the pick is queued (pending_model, model_switch.pending) and
                                       takes effect at the next turn.
  hermes-studio model default [<provider/model|choiceId>] [--backend <id>] [--profile <name>]
                                       no pick = read the profile's persisted default model; with a
                                       pick = set it (atomic write; a refusal keeps the previous
                                       default). Needs NO session. Same write the picker's
                                       "Switch and set as profile default" performs.
  hermes-studio session context-window <id> [--256k|--512k|--1m|--auto]
                                       no flag = read the current window; a flag sets one of the
                                       three fixed tiers (262144 / 524288 / 1048576 tokens).
                                       --auto clears it. Anything else is refused (bad_budget),
                                       never silently clamped to the nearest tier.
  hermes-studio session messages <id> [--tail N] [--role K] [--user]
                                      the last N messages (default 40; HERMES_STUDIO_MESSAGES_TAIL_MAX
                                      moves the cap), each COMPLETE — no per-message cut.
                                      --role keeps one kind (user|agent|tool|thought|plan) and
                                      filters BEFORE taking the tail, so --user --tail 3 answers
                                      three user messages even after forty tool rows; --user is
                                      --role user. meta carries filtered (the pool read), capped
                                      (a bigger --tail would return more) and chars (the exact
                                      returned text length, for pricing the prompt). --full was a
                                      0.34.0-only flag and is gone: passing it is bad_request.
  hermes-studio session plan <id> [--clear]
                                      the plan object the operator's card renders; --clear retires
                                      the live plan card explicitly (operator only; transcript
                                      history is kept; a native ACP-frame backend keeps its card)
  hermes-studio session stage <id> <unclassified|todo|doing|done>
                                      move this session's LABEL on the operator's rail. The label is
                                      the operator's own statement and is NEVER inferred from a run,
                                      so nothing moves by itself — this command is the only way an
                                      agent may set it, and only when the operator asked.
  hermes-studio session delete <id>         OPERATOR ONLY — close it if live, PURGE the transcript if cold
  hermes-studio session archive <id>        OPERATOR ONLY — hide it from the rail (live: its process stops).
                                       NOT a delete: the transcript stays and "unarchive" brings it back.
  hermes-studio session unarchive <id>      OPERATOR ONLY — bring it back into the rail
  hermes-studio session send <id> <text…> [--wake] [--steer] [--reply-on-done]
                                       deliver a message into another session (stdin if no text);
                                       --wake also starts the target when it is cold;
                                       --steer inserts your message into the running turn when busy
                                       (Hermes steer — no cancel, the turn keeps going); idle = a
                                       plain turn. Older name --interrupt means the same.
  hermes-studio session replies list [--all] [--table]
                                       list your outstanding --reply-on-done registrations (target,
                                       state, brief, elapsed); --all is operator-only (everyone's)
  hermes-studio session replies cancel <replyId>
                                       cancel one registration (only your own, unless operator);
                                       posts a 【完成回推】(已取消) to the dispatching session
  hermes-studio session replies settle <replyId>
                                       target-side SILENT settle of a registration on your own turn
                                       (ends it, posts nothing to the origin; only target/operator)
  hermes-studio session wake <id>            start a cold session's process (same switch as send)
  hermes-studio session discard-lost-turn <id>  acknowledge a turn lost in a restart (destructive)
  hermes-studio session create <cwd> [--backend <id>] [--title <text>]
                                       open a NEW session in that directory and answer with its row
                                       (same switch as send — it costs one agent process)
  hermes-studio session stop <id> [--close]  interrupt the turn it is running; --close stops the PROCESS
                                       (the slot goes cold, the transcript stays)

  hermes-studio main-bot preset         print the shipped Main Bot AGENTS.md in full, with a
                                       # 版本 / # 日期 header so you know which default it is
        --diff                          unified diff against <data>/main-bot/AGENTS.md (empty when
                                       identical; a human hint when the file does not exist).
                                       READ-ONLY: no --write / --reset; merging is the Main Bot's job.

  hermes-studio backend list             OPERATOR ONLY — backend rows + the mode tiers each one advertised
  hermes-studio backend mode <id> <档位|--clear>
                                       OPERATOR ONLY — set ONE row's NEW-session defaultMode; a session
                                       that already chose a mode is NEVER overridden. <档位> must be in
                                       that row's handshake cache; agents are refused in-session.

  hermes-studio voice-hotwords list [--session <id>] [--effective]
                                       manage speech recognition (ASR) voice hotwords — correct words
                                       the recogniser gets wrong. "fixed" (the stored array) is always
                                       returned; --effective adds the exact words[] the next ASR request
                                       carries plus dynamic / corrected / contextTurns / context.
  hermes-studio voice-hotwords add <词|词=权重>… [--file <path>] [--replace] [--dry-run]
  hermes-studio voice-hotwords remove <词>… [--file <path>] [--dry-run]
  hermes-studio voice-hotwords set <词|词=权重>… [--file <path>] [--dry-run]
                                       add / remove / replace the fixed ASR voice hotwords — correct
                                       words the recogniser gets wrong (OPEN TO AGENTS —
                                       no operator-only gate). Words may come from args, --file (one per
                                       line), or stdin (no args, no --file); @path reads a file only if
                                       it exists, otherwise it is a literal word. Prints before -> after
                                       + added/removed/duplicates; writes use CAS (code:conflict on a
                                       concurrent settings-page edit); --dry-run never writes.

  hermes-studio capabilities                the contract: commands, fields, truncation, scope, send state
  hermes-studio watch <list|show|create|update|pause|resume|patrol|finish|stop|wake-now> …
                                       Proactive watches owned by THIS session (v0.61.0): create/list/
                                       update/pause/resume/patrol/finish. 'watch create --title … --mode
                                       supervise --session <id>' or '--json <body>'; 'watch finish <id>
                                       --outcome done|closed_no_change|failed --summary …'.
  hermes-studio workflow <template|instance|node> <verb>   Agent工作流: templates, instances, DAG nodes,
                                       human gates (approve/reject), continue/cancel, status & watch.
                                       Run \`workflow\` with no group for the full command list.
  hermes-studio skill [--path]              this CLI's manual, as shipped in the package

Operator mode: run outside a session with HERMES_STUDIO_DATA (data dir) and HERMES_STUDIO_PORT (or
HERMES_STUDIO_ENDPOINT) pointing at your cockpit — the CLI then authenticates with <data>/auth.token, the
same credential scripts already use. Inside a session it always prefers the cockpit's own variables.

Read "capabilities" first: it is self-describing, so no doc can drift from the code.
"send" is OFF unless the operator turned 驾驶舱互发消息 on. A busy target answers target_busy and saw
NOTHING — never report that as delivered, and never claim another session READ your message.
`;

function out(doc) {
  process.stdout.write(`${JSON.stringify(doc)}\n`);
}

function fail(code, message, extra = {}) {
  out({ success: false, error: { code, message }, ...extra });
  process.stderr.write(`error [${code}]: ${message}\n`);
  process.exit(1);
}

/** The environment variables a runtime stamps its tool processes with — the agent-side session ids.
 *
 *  Hermes: `HERMES_SESSION_CHAT_ID` is the session (measured byte-identical to our `acp_session_id`);
 *  `HERMES_SESSION_ID` is its chat-row id and is only used as a second chance. `HERMES_STUDIO_SESSION_ROLE`
 *  is ours (a 工作播报 observer). Names are matched EXACTLY and read only — nothing here is trusted for
 *  authorisation; the token in the file is what the server verifies. */

/** Session ids this process could be running as, most specific first. */
function agentSessionIds() {
  const ids = [];
  for (const k of AGENT_SESSION_MARKERS) {
    const v = String(process.env[k] ?? "").trim();
    if (v && !ids.includes(v)) ids.push(v);
  }
  return ids;
}

/** Is this process a TOOL SUBPROCESS of an agent's turn, rather than a human's shell?
 *
 *  This is the #106 fail-closed switch. It is not a security boundary on its own — the machine token in
 *  `<data>/auth.token` is readable by anything running as the operator, so a determined same-uid process
 *  can always bypass a client-side check. What it does stop is the case that actually happened: the
 *  cockpit lost its channel, the CLI quietly fell back to the OPERATOR credential, and an agent inside a
 *  session got to purge another session's transcript (`session delete` → `purged`) while every line of
 *  its own documentation said it had no such right. Missing identity must mean AGENT, never operator. */
function inAgentTurn() {
  return agentSessionIds().length > 0;
}

/** Which destructive verb this invocation is, or null.
 *
 *  Read straight from argv because the refusal has to be raisable BEFORE any credential branch: the
 *  operator-only door is a property of the VERB, so an agent that ran out of identity must hear
 *  `agents_may_not_delete` rather than the generic `no_identity` — a model branches on the code. */
/** Stable, branchable code for the operator-only door — a model switches on it. */
function destructiveCode(verb) {
  return verb === "delete" ? "agents_may_not_delete"
    : verb === "discard-lost-turn" ? "agents_may_not_discard"
    : "agents_may_not_archive";
}

function destructiveVerb() {
  const argv = process.argv.slice(2);
  if (argv[0] !== "session") return null;
  const verb = String(argv[1] ?? "");
  return verb === "delete" || verb === "archive" || verb === "unarchive" || verb === "discard-lost-turn" ? verb : null;
}

/** One wording for the refusal, wherever it is raised from (pre-auth or in the verb's own branch). */
function destructiveRefusal(verb) {
  return `${verb === "discard-lost-turn" ? "丢弃丢失回合是操作员的动作" : "删历史/归档是操作员的动作"}，不开放给会话内的 agent —— 请以 operator 模式在终端执行（HERMES_STUDIO_DATA 指向这个驾驶舱，身份取自 auth.token）。usage: hermes-studio session ${verb} <id>`;
}

/** Which `backend` verb this invocation is, or null — read from argv because the operator-only door
 *  has to be raisable BEFORE needAuth() picks a credential branch (same shape as destructiveVerb). */
function backendVerb() {
  const argv = process.argv.slice(2);
  if (argv[0] !== "backend") return null;
  return String(argv[1] ?? "") || null;
}

/** One wording for the backend operator-only refusal, wherever it is raised from. */
function backendRefusal() {
  return "后端配置是操作员的动作，不开放给会话内的 agent；请用 operator 模式在终端执行（HERMES_STUDIO_DATA 指向这个驾驶舱，身份取自 auth.token）。usage: hermes-studio backend list | hermes-studio backend mode <id> <档位|--clear>";
}

/** Read ONE candidate file. An identity, or why this path did not give one. */
function readIdentityCandidate(file) {
  if (!existsSync(file)) return "missing";
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    if (typeof j?.endpoint === "string" && j.endpoint
      && typeof j?.token === "string" && j.token
      && typeof j?.session === "string" && j.session) {
      return { endpoint: j.endpoint.replace(/\/+$/, ""), token: j.token, session: j.session };
    }
    return "incomplete";
  } catch { return "half-written"; }
}

/** The rendezvous the cockpit publishes for gateway-owned runtimes — see `AGENT_SESSION_MARKERS`.
 *
 *  RETRIED, not read-once. The publisher writes this file at spawn, at resume and at the start of every
 *  turn, all of which happen on the far side of a process boundary: after a cockpit restart a slot can
 *  be `ready` (and an agent already running its first tool call) a second before the write lands. The
 *  old single synchronous read turned that gap into `no_identity` for a session that was fine, so a tool
 *  process waits briefly. A half-written or incomplete file is retried for the same reason — it means
 *  "not yet", not "wrong". A HUMAN's shell has nothing racing it, so it does not wait. */
async function resolveIdentityFile() {
  const files = agentSessionIds().map((id) => path.join(IDENTITY_DIR, `${id}.json`));
  if (!files.length) return null; // not a tool process: nothing here can name us
  for (const f of files) IDENTITY_TRIED.push(f);
  const deadline = Date.now() + (inAgentTurn() ? IDENTITY_WAIT_MS : 0);
  for (;;) {
    for (const file of files) {
      const got = readIdentityCandidate(file);
      if (typeof got === "object") return got;
    }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Operator mode — a human at a shell, not an agent inside a session.
 *
 *  The cockpit already trusts `<DATA_DIR>/auth.token` as the operator credential (it is what scripts
 *  and CI use), so the same CLI works from a terminal without inventing a second door. Read from the
 *  FILE, never from argv: the token identifies the operator. Returns null when this is an agent (its
 *  own variables win) or when there is nothing to authenticate with. */
function resolveOperator() {
  if (AGENT) return null; // an agent: its identity is the cockpit's to give, or nothing at all
  // #106: a tool subprocess of a turn is NOT a human's shell. Without this line the operator fallback
  // below makes "the cockpit lost its channel" indistinguishable from "the operator is at the terminal"
  // — and hands an agent the delete/archive verbs it is documented not to have.
  if (inAgentTurn()) return null;
  const dataDir = process.env.HERMES_STUDIO_DATA || path.join(process.env.HOME ?? "", ".hermes-studio");
  const file = path.join(dataDir, "auth.token");
  if (!existsSync(file)) return null;
  const port = process.env.HERMES_STUDIO_PORT || "8788";
  const endpoint = (process.env.HERMES_STUDIO_ENDPOINT || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  const token = readFileSync(file, "utf8").trim();
  return token ? { endpoint, token } : null;
}

const OPERATOR = resolveOperator();
const EP = ENDPOINT || OPERATOR?.endpoint || "";

function headers(json = false) {
  const h = {};
  if (json) h["content-type"] = "application/json";
  if (TOKEN) h["x-hermes-studio-cockpit-token"] = TOKEN;
  else if (OPERATOR) h.authorization = `Bearer ${OPERATOR.token}`;
  return h;
}

/** What `no_identity` tells the caller. It names the files this process REALLY tried (a template path
 *  told nobody which file was missing), and ends with a next step that can be pasted and run. The old
 *  wording ended with advice to "keep your own notes", which is not something a caller can act on. */
function noIdentityMessage() {
  if (!IDENTITY_TRIED.length) {
    return "no cockpit to talk to: this process carries none of HERMES_SESSION_CHAT_ID / HERMES_SESSION_ID, "
      + "so there is no session whose identity could be looked up. Run this from inside a Studio "
      + "session, or from a shell with HERMES_STUDIO_DATA pointing at a cockpit whose auth.token you own.";
  }
  const first = IDENTITY_TRIED[0];
  // Quoting matters here: this line is meant to be pasted into a shell as-is. The JS lives in single
  // quotes (so the shell does not touch it), the path and the keys live in double quotes inside it.
  const handoff = `eval "$(node -e 'const j=require("${first}");console.log("export `
    + "HERMES_STUDIO_COCKPIT_ENDPOINT=" + '"' + `+j.endpoint+` + '" ' + "HERMES_STUDIO_COCKPIT_TOKEN=" + '"'
    + `+j.token+` + '" ' + "HERMES_STUDIO_COCKPIT_SESSION=" + '"' + `+j.session)')"`;
  return `no cockpit to talk to. Looked for this session's identity file${IDENTITY_WAIT_MS ? ` (waiting up to ${IDENTITY_WAIT_MS}ms for it)` : ""}: `
    + `${IDENTITY_TRIED.join(", ")}. `
    + "The cockpit writes that file at spawn, at resume and at the start of every turn — right after a "
    + "restart it can be a moment behind this process, so rerunning the same command is usually enough. "
    + `To use the file by hand, run this and then repeat the command: ${handoff} `
    + "From a plain shell instead: export HERMES_STUDIO_DATA=<the cockpit's data dir, the one holding "
    + "auth.token> — no session identity is needed there.";
}

function needAuth() {
  if (!EP || (!TOKEN && !OPERATOR)) {
    // #106: an agent that lost its identity asking for a destructive verb must hear the REAL reason.
    // backend config is an operator action too: an in-session agent must hear the REAL reason, not
    // the generic "no_identity". This is raised here (before any credential branch) just like the
    // destructive verbs, so the stable code is the same whether or not a token is in hand.
    if (backendVerb() && (AGENT || inAgentTurn())) {
      fail("agents_may_not_configure_backend", backendRefusal());
    }
    const verb = destructiveVerb();
    if (verb && (AGENT || inAgentTurn())) {
      fail(destructiveCode(verb), destructiveRefusal(verb));
    }
    fail("no_identity", noIdentityMessage());
  }
}

async function call(pathname) {
  let res;
  try {
    res = await fetch(`${EP}${pathname}`, { headers: headers() });
  } catch (e) {
    fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
  }
  const body = await res.json().catch(() => null);
  // `error` is the stable code a model branches on; `message` is the explanation a human reads. Doing
  // both from `error` printed 「bad_request: bad_request」 and threw away which argument was wrong.
  if (!res.ok) fail(String(body?.error ?? `http_${res.status}`),
    String(body?.message ?? body?.error ?? `the cockpit answered HTTP ${res.status}`));
  return body;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8").trim();
}

/** POST JSON to a cockpit route. Same error contract as `call`: the stable code is `error`, the
 *  human explanation is `message`, and the body is never mistaken for success on a non-2xx. */
async function postJSON(pathname, body) {
  let res;
  try {
    res = await fetch(`${EP}${pathname}`, { method: "POST", headers: headers(true), body: JSON.stringify(body) });
  } catch (e) {
    fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
  }
  const b = await res.json().catch(() => null);
  if (!res.ok) fail(String(b?.error ?? `http_${res.status}`), String(b?.message ?? b?.error ?? `the cockpit answered HTTP ${res.status}`));
  return b;
}

/** PUT JSON to a cockpit route — the whole-table write the voice-hotwords verbs use, carrying the
 *  compare-and-swap token. Same error contract as `call` / `postJSON`. */
async function putJSON(pathname, body) {
  let res;
  try {
    res = await fetch(`${EP}${pathname}`, { method: "PUT", headers: headers(true), body: JSON.stringify(body) });
  } catch (e) {
    fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
  }
  const b = await res.json().catch(() => null);
  if (!res.ok) {
    const code = String(b?.error ?? b?.code ?? `http_${res.status}`);
    const message = String(b?.message ?? b?.error ?? b?.code ?? `the cockpit answered HTTP ${res.status}`);
    // Surface the server's `field` (e.g. words[2]) INSIDE the branchable error, so a model can tell
    // which entry of its batch was bad instead of guessing from a generic failure.
    out({ success: false, error: { code, message, ...(typeof b?.field === "string" ? { field: b.field } : {}) } });
    process.stderr.write(`error [${code}]: ${message}\n`);
    process.exit(1);
  }
  return b;
}

/** DELETE a cockpit route. */
async function deleteAt(pathname) {
  let res;
  try {
    res = await fetch(`${EP}${pathname}`, { method: "DELETE", headers: headers() });
  } catch (e) {
    fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
  }
  const b = await res.json().catch(() => null);
  if (!res.ok) fail(String(b?.error ?? `http_${res.status}`), String(b?.message ?? b?.error ?? `the cockpit answered HTTP ${res.status}`));
  return b;
}

/** Resolve a text-ish argument: `@file` reads a file when that file exists; an `@` prefix that does
 *  NOT name a file is literal text (@mentions in prompts are common). A bare value is itself, and an
 *  absent value (or `-`) reads stdin. Used by `--input` and node `chat` so a long prompt never has to
 *  sit in argv. */
async function resolveText(value) {
  let raw = value;
  if (raw === undefined || raw === "-") raw = await readStdin();
  else if (raw.startsWith("@")) {
    const file = raw.slice(1);
    if (existsSync(file)) raw = readFileSync(file, "utf8");
    else if (/[/.]/.test(file) && /\.(md|txt|json|yaml|yml|csv|log|prompts?)$/i.test(file)) {
      process.stderr.write(`warning: @file "${file}" does not exist; treating it as literal text\n`);
    }
  }
  return String(raw ?? "").trim();
}

/** Set a single-value flag once: a repeat is an error, never a silent last-wins. */
function setOnce(flags, key, value, flag) {
  if (key in flags) fail("bad_request", `${flag} given more than once`);
  flags[key] = value;
}

/** Resolve a JSON-ish argument for `--nodes` / `--edges` / `--attachment`: inline JSON or @file. */
function resolveJson(value, label) {
  if (value === undefined) fail("bad_request", `${label} needs inline JSON or @file`);
  let raw = value;
  if (raw.startsWith("@")) {
    if (!existsSync(raw.slice(1))) fail("bad_request", `no such file: ${raw.slice(1)}`);
    raw = readFileSync(raw.slice(1), "utf8");
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    fail("bad_request", `${label} is not valid JSON: ${e?.message ?? e}`);
  }
}

/** Parse `id=value` for --config. */
function splitKeyValue(value, label) {
  const i = String(value).indexOf("=");
  if (i <= 0) fail("bad_request", `${label} wants id=value, got "${value}"`);
  return { id: value.slice(0, i), value: value.slice(i + 1) };
}

/** Human table for workflow lists. Labels come from the server (shared source) — never a local copy. */
function renderWorkflowTable(data, kind) {
  const labels = data?.labels ?? {};
  const now = Date.now();
  const ageLocal = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.round(s / 60)}m`;
    if (s < 86400) return `${Math.round(s / 3600)}h`;
    return `${Math.round(s / 86400)}d`;
  };
  const lines = [];
  if (kind === "template") {
    lines.push(`${(data?.defs ?? []).length} template(s)`);
    lines.push("");
    for (const d of data?.defs ?? []) {
      const gates = (d.nodes ?? []).filter((n) => n.kind === "human").length;
      lines.push(`${d.id}  ${String(d.name).slice(0, 40)}  ${(d.nodes ?? []).length} nodes · ${gates} gates${d.builtin ? " · builtin" : ""}`);
    }
  } else {
    const il = labels.instance ?? {};
    lines.push(`${(data?.instances ?? []).length} instance(s)${data?.meta?.applied ? "  filters: " + JSON.stringify(data.meta.applied) : ""}`);
    lines.push("");
    for (const i of data?.instances ?? []) {
      const status = il[i.status] ?? i.status;
      const gates = (i.nodes ?? []).filter((n) => n.status === "awaiting_gate");
      const flag = gates.length ? `  ⏸ gate: ${gates.map((n) => n.nodeId).join(",")}` : "";
      lines.push(`${ageLocal(now - (i.updatedAt ?? i.createdAt ?? now)).padStart(4)}  ${String(status).padEnd(8)} ${i.id}  ${String(i.title).slice(0, 36)}${flag}`);
    }
    lines.push("");
    lines.push("⏸ = awaiting a human decision (node approve/reject)");
  }
  return `${lines.join("\n")}\n`;
}

/** Stable error codes + semantics for the workflow noun, mirrored from capabilities(). */
const WORKFLOW_META = (body, note) => ({
  schema_version: 1,
  labels: body?.labels,
  ...(note ? { note } : {}),
});

/** Age in the smallest unit that still reads: 12s / 7m / 3h / 5d. Stale-but-live is the case this is
 *  for — a session waiting on an approval shows an old age and that is the signal, not a bug. */
function age(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function tableRow(s, now) {
  // `▩` outranks cold: an archived session may still have a process-less row, and "archived" is the
  // fact that decides whether the operator can still see it.
  const dot = s.archived ? "▩" : s.cold ? "○" : "●";
  const flags = [s.permissions ? `⏸${s.permissions}` : "", s.plan ? `▶${s.plan.done ?? ""}` : "", s.self ? "self" : ""]
    .filter(Boolean)
    .join(" ");
  const name = String(s.name ?? "").slice(0, 44);
  const stage = { unclassified: "未分类", todo: "待办", doing: "进行中", done: "已完成" }[s.stage] ?? "未分类";
  return `${dot} ${age(now - (s.lastAt ?? now)).padStart(4)}  ${stage.padEnd(6)} ${flags.padEnd(8)} ${s.id}  ${name}`;
}

/** Grouped when the answer has groups, flat otherwise — one renderer, so `--table` never disagrees with
 *  `--by workspace` about what the shape of the answer is. */
function renderTable(data) {
  const now = Date.now();
  const self = data?.self;
  const head = [
    self ? `you: ${self.id}  ${self.name ?? ""}` : "you: (operator — no session identity)",
    `${data?.meta?.returned ?? 0}/${data?.meta?.total ?? 0} session(s)${data?.meta?.capped ? (data?.meta?.next != null ? `, more at ${data.meta.next}` : ", capped") : ""}`,
    data?.meta?.applied ? `filters: ${JSON.stringify(data.meta.applied)}` : "",
  ].filter(Boolean).join("   ·   ");
  const lines = [head, ""];
  const groups = data?.groups;
  if (groups) {
    for (const g of groups) {
      lines.push(`${g.key}   (${g.sessions.length})`);
      for (const s of g.sessions) lines.push(`  ${tableRow(s, now)}`);
      lines.push("");
    }
  } else {
    for (const s of data?.sessions ?? []) lines.push(tableRow(s, now));
    lines.push("");
  }
  lines.push("● live  ○ cold  ▩ archived  ⏸ waiting on approval  ▶ plan");
  return `${lines.join("\n")}\n`;
}

// ---- backend: operator-only configuration of a backend row's NEW-session permission mode ----
const BACKEND_USAGE = `backend — OPERATOR ONLY: configure a backend row's NEW-session default mode
usage: hermes-studio backend list
   hermes-studio backend mode <id> <档位|--clear>
档位只能来自该行握手缓存 handshake.modes.available（名字来自 modes.names）；CLI 不写死任何档位，也不写 default/accept_edits/dont_ask。
只改从这个后端【新建会话】时的默认权限模式，不覆盖已经选过模式的会话；
会话内 agent 一律拒绝（code: agents_may_not_configure_backend）——请用 operator 模式在终端执行。`;

// ---- voice-hotwords: speech-recognition (ASR) hotwords that correct words the recogniser gets wrong ----
const VOICE_HOTWORDS_USAGE = `manage speech recognition (ASR) voice hotwords — correct words the recogniser gets wrong
usage: hermes-studio voice-hotwords list [--session <id>] [--effective]
   hermes-studio voice-hotwords add <词|词=权重>… [--file <path>] [--replace] [--dry-run]
   hermes-studio voice-hotwords remove <词>… [--file <path>] [--dry-run]
   hermes-studio voice-hotwords set <词|词=权重>… [--file <path>] [--dry-run]`;

function voiceHotwordsUsage(msg) {
  process.stderr.write(`${VOICE_HOTWORDS_USAGE}\n`);
  fail("bad_request", msg);
}

/** Case-insensitive identity: the word part before any `=weight`. */
function hotwordKey(entry) {
  return String(entry).split("=")[0].trim().toLowerCase();
}

/** Parse one verb's flags. Unknown flags, repeats, missing values and a value that looks like the
 *  next flag are ALL bad_request — nothing is silently last-wins or swallowed. */
function parseVoiceHotwordsArgs(verb, args) {
  const VALUE = new Set(["--file", "--session"]);
  const BOOL = new Set(["--dry-run", "--replace", "--effective"]);
  const allowedValue = verb === "list" ? new Set(["--session"]) : new Set(["--file"]);
  const allowedBool = verb === "list" ? new Set(["--effective"])
    : verb === "add" ? new Set(["--dry-run", "--replace"]) : new Set(["--dry-run"]);
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith("--")) {
      if (!VALUE.has(a) && !BOOL.has(a)) voiceHotwordsUsage(`unknown flag ${a}`);
      if (!allowedValue.has(a) && !allowedBool.has(a)) voiceHotwordsUsage(`${a} is not valid for voice-hotwords ${verb}`);
      if (BOOL.has(a)) {
        if (a.slice(2) in flags) voiceHotwordsUsage(`${a} given more than once`);
        flags[a.slice(2)] = true;
      } else {
        const v = args[++i];
        if (v === undefined || v.startsWith("--")) voiceHotwordsUsage(`${a} needs a value`);
        setOnce(flags, a.slice(2), v, a);
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

/** Append words from text, one per line (the settings-page shape); blanks are ignored. */
function pushWordLines(words, text) {
  for (const line of String(text).split(/[\r\n]+/)) {
    const w = line.trim();
    if (w) words.push(w);
  }
}

/** Batch sources: positional words (@path reads a file ONLY when it exists, else a literal word),
 *  --file lines, or stdin when neither is given. */
async function collectVoiceHotwords(positional, flags) {
  const words = [];
  for (const a of positional) {
    if (a.startsWith("@") && existsSync(a.slice(1))) pushWordLines(words, readFileSync(a.slice(1), "utf8"));
    else words.push(a);
  }
  if (flags.file) {
    if (!existsSync(flags.file)) voiceHotwordsUsage(`--file not found: ${flags.file}`);
    pushWordLines(words, readFileSync(flags.file, "utf8"));
  }
  if (!words.length && !flags.file) pushWordLines(words, await readStdin());
  return words;
}

/** added / removed counts from before -> after, matched on case-insensitive word identity. */
function hotwordDiff(before, after) {
  const beforeKeys = new Set(before.map(hotwordKey));
  const afterKeys = new Set(after.map(hotwordKey));
  return {
    added: after.filter((w) => !beforeKeys.has(hotwordKey(w))).length,
    removed: before.filter((w) => !afterKeys.has(hotwordKey(w))).length,
  };
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
  process.stderr.write(USAGE);
  process.exit(cmd ? 0 : 2);
}

// `skill` answers from the package, with no cockpit involved: the document ships next to this file
// (`skills/hermes-studio-cockpit/SKILL.md`), so an agent whose backend has no native skill discovery can still
// read it on demand instead of having it pasted into every prompt. Keep it OUTSIDE the auth gate —
// needing a token to learn how to use the token would be a locked door with the key behind it.
if (cmd === "skill") {
  const doc = path.join(PKG_ROOT, "skills/hermes-studio-cockpit/SKILL.md");
  if (rest.includes("--path")) {
    process.stdout.write(`${doc}\n`);
    process.exit(0);
  }
  if (!existsSync(doc)) fail("no_skill", `the skill document is missing from this install (expected ${doc})`);
  process.stdout.write(readFileSync(doc, "utf8"));
  process.exit(0);
}

// A bare `backend` is pure usage — print it BEFORE the auth gate so it always exits 0 (the
// operator-only door belongs to the actual verbs, raised in needAuth() / the backend branch).
if (cmd === "backend" && rest.length === 0) {
  process.stderr.write(`${BACKEND_USAGE}\n`);
  process.exit(0);
}

needAuth();
const q = (s) => encodeURIComponent(s);
const meta = (data) => ({ schema_version: data?.schema_version ?? 1, ...(data?.meta ?? {}) });

async function watchJson(method, pathname, body) {
  let res;
  try {
    res = await fetch(`${EP}${pathname}`, {
      method,
      headers: body === undefined ? headers() : headers(true),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (e) { fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`); }
  const outBody = await res.json().catch(() => null);
  if (!res.ok) fail(String(outBody?.error ?? outBody?.message ?? `http_${res.status}`), String(outBody?.message ?? outBody?.error ?? `the cockpit answered HTTP ${res.status}`));
  return outBody;
}

if (cmd === "capabilities") {
  const data = await call("/api/cockpit/capabilities");
  out({ success: true, data, meta: meta(data) });
} else if (cmd === "watch") {
  const [verb, ...wargs] = rest;
  const W = `/api/cockpit/watches`;
  const parseFlags = (arr, valueFlags, boolFlags) => {
    const flags = {}; const pos = [];
    for (let i = 0; i < arr.length; i++) {
      const a = arr[i];
      if (a.startsWith("--")) {
        const k = a.slice(2);
        if (boolFlags.has(k)) { flags[k] = true; continue; }
        if (!valueFlags.has(k)) fail("bad_request", `unknown flag ${a} (watch ${verb})`);
        const v = arr[++i];
        if (v === undefined) fail("bad_request", `${a} needs a value`);
        flags[k] = v;
      } else pos.push(a);
    }
    return { flags, pos };
  };
  if (!verb || verb === "list") {
    const data = await watchJson("GET", W);
    out({ success: true, data, meta: { schema_version: 1, count: data?.watches?.length ?? 0 } });
  } else if (verb === "show") {
    const id = wargs[0];
    if (!id) fail("bad_request", "usage: hermes-studio watch show <id>");
    const data = await watchJson("GET", `${W}/${q(id)}`);
    out({ success: true, data, meta: { schema_version: 1 } });
  } else if (verb === "create") {
    const { flags } = parseFlags(wargs, new Set(["title", "goal", "instruction", "mode", "session", "session-id", "owner", "level", "every", "at", "cron", "timezone", "patrol-interval-ms", "patrol-idle-backoff-ms", "patrol-max-checks", "no-change-after", "stale-after-ms", "wake-mode", "cooldown-ms", "merge-ms", "max-per-hour", "max-per-day", "depends-on", "deadline", "until", "key", "json"]), new Set(["no-patrol", "continue-on-failure"]));
    let body = {};
    if (flags.json) { try { body = JSON.parse(flags.json); } catch { fail("bad_request", "--json must be valid JSON"); } }
    if (flags.title) body.title = flags.title;
    if (flags.goal) body.goal = flags.goal;
    if (flags.instruction) body.instruction = flags.instruction;
    if (flags.mode) body.mode = flags.mode;
    if (flags.owner) body.ownerSessionId = flags.owner;
    // `--session` is the watched TARGET, never the owner. An agent's default owner is its own
    // session; an operator without a session identity leaves the owner unset (or passes --owner).
    else if (!body.ownerSessionId && SELF) body.ownerSessionId = SELF;
    if (flags.level) body.level = flags.level;
    if (flags.key) body.key = flags.key;
    if (flags.session || flags["session-id"]) body.sessionId = flags.session || flags["session-id"];
    if (flags.until) body.until = flags.until;
    if (flags.deadline) body.deadline = Number(flags.deadline);
    if (flags["stale-after-ms"] !== undefined) body.staleAfterMs = Number(flags["stale-after-ms"]);
    if (flags["depends-on"]) body.dependsOn = String(flags["depends-on"]).split(",").map((s) => s.trim()).filter(Boolean);
    if (flags["continue-on-failure"]) body.continueOnFailure = true;
    if (flags.every || flags.at || flags.cron) {
      body.schedule = {};
      if (flags.every) body.schedule.intervalMs = Number(flags.every);
      if (flags.at) { const n = Number(flags.at); body.schedule.onceAt = Number.isFinite(n) ? n : flags.at; }
      if (flags.cron) body.schedule.cron = flags.cron;
      if (flags.timezone) body.schedule.timezone = flags.timezone;
    }
    if (flags["no-patrol"]) body.patrol = { enabled: false };
    else if (flags["patrol-interval-ms"] || flags["patrol-idle-backoff-ms"] || flags["patrol-max-checks"] || flags["no-change-after"]) {
      body.patrol = {
        enabled: true,
        ...(flags["patrol-interval-ms"] ? { intervalMs: Number(flags["patrol-interval-ms"]) } : {}),
        ...(flags["patrol-idle-backoff-ms"] ? { idleBackoffMs: Number(flags["patrol-idle-backoff-ms"]) } : {}),
        ...(flags["patrol-max-checks"] ? { maxChecks: Number(flags["patrol-max-checks"]) } : {}),
        ...(flags["no-change-after"] ? { noChangeAfterChecks: Number(flags["no-change-after"]) } : {}),
      };
    }
    if (flags["wake-mode"] || flags["cooldown-ms"] || flags["merge-ms"] || flags["max-per-hour"] || flags["max-per-day"]) {
      body.wakePolicy = {
        mode: flags["wake-mode"] || "both",
        ...(flags["cooldown-ms"] ? { cooldownMs: Number(flags["cooldown-ms"]) } : {}),
        ...(flags["merge-ms"] ? { mergeWindowMs: Number(flags["merge-ms"]) } : {}),
        ...(flags["max-per-hour"] ? { maxPerHour: Number(flags["max-per-hour"]) } : {}),
        ...(flags["max-per-day"] ? { maxPerDay: Number(flags["max-per-day"]) } : {}),
      };
    }
    const data = await watchJson("POST", W, body);
    out({ success: true, data, meta: { schema_version: 1, created: data?.created !== false, watchId: data?.watch?.id } });
  } else if (verb === "update") {
    const id = wargs[0];
    if (!id) fail("bad_request", "usage: hermes-studio watch update <id> --json <body> | --title … --instruction …");
    const { flags } = parseFlags(wargs.slice(1), new Set(["title", "goal", "instruction", "wake-mode", "json", "next-run-at", "stale-after-ms"]), new Set([]));
    let body = {};
    if (flags.json) { try { body = JSON.parse(flags.json); } catch { fail("bad_request", "--json must be valid JSON"); } }
    if (flags.title) body.title = flags.title;
    if (flags.goal) body.goal = flags.goal;
    if (flags.instruction) body.instruction = flags.instruction;
    if (flags["wake-mode"]) body.wakePolicy = { mode: flags["wake-mode"] };
    if (flags["next-run-at"]) body.nextRunAt = Number(flags["next-run-at"]);
    if (flags["stale-after-ms"] !== undefined) body.staleAfterMs = Number(flags["stale-after-ms"]);
    const data = await watchJson("PATCH", `${W}/${q(id)}`, body);
    out({ success: true, data, meta: { schema_version: 1 } });
  } else if (verb === "pause" || verb === "resume" || verb === "stop") {
    const id = wargs[0];
    if (!id) fail("bad_request", `usage: hermes-studio watch ${verb} <id>`);
    const data = await watchJson("POST", `${W}/${q(id)}/${verb}`, {});
    out({ success: true, data, meta: { schema_version: 1 } });
  } else if (verb === "patrol") {
    const id = wargs[0];
    if (!id) fail("bad_request", "usage: hermes-studio watch patrol <id> [--at <epochMs>]");
    const { flags } = parseFlags(wargs.slice(1), new Set(["at"]), new Set([]));
    const data = await watchJson("POST", `${W}/${q(id)}/patrol`, flags.at ? { at: Number(flags.at) } : {});
    out({ success: true, data, meta: { schema_version: 1 } });
  } else if (verb === "finish") {
    const id = wargs[0];
    if (!id) fail("bad_request", "usage: hermes-studio watch finish <id> --outcome done|closed_no_change|failed --summary …");
    const { flags } = parseFlags(wargs.slice(1), new Set(["outcome", "summary", "evidence"]), new Set([]));
    const data = await watchJson("POST", `${W}/${q(id)}/finish`, { outcome: flags.outcome || "done", summary: flags.summary || "", evidence: flags.evidence || "" });
    out({ success: true, data, meta: { schema_version: 1 } });
  } else if (verb === "wake-now") {
    const id = wargs[0];
    if (!id) fail("bad_request", "usage: hermes-studio watch wake-now <id> [--summary …]");
    const { flags } = parseFlags(wargs.slice(1), new Set(["summary", "reason"]), new Set([]));
    const data = await watchJson("POST", `${W}/${q(id)}/wake-now`, { summary: flags.summary, reason: flags.reason });
    out({ success: true, data, meta: { schema_version: 1 } });
  } else {
    fail("bad_request", `unknown watch verb: ${verb} (want list|show|create|update|pause|resume|patrol|finish|stop|wake-now)`);
  }
} else if (cmd === "main-bot") {
  const [verb, ...args] = rest;
  if (verb !== "preset") fail("bad_request", "usage: hermes-studio main-bot preset [--diff]");
  let wantDiff = false;
  for (const a of args) {
    if (a === "--diff") wantDiff = true;
    else fail("bad_request", `unknown flag ${a} (usage: hermes-studio main-bot preset [--diff]; this command is READ-ONLY)`);
  }
  const data = await call(`/api/cockpit/main-bot-preset${wantDiff ? "?diff=1" : ""}`);
  if (wantDiff) {
    if (!data.currentExists) {
      process.stderr.write(`提示：${data.currentPath} 尚未创建；下面是官方预设，不会替你创建或覆盖文件。运行 hermes-studio main-bot preset 查看全文。\n`);
      process.exit(0);
    }
    if (data.diff) process.stdout.write(data.diff.endsWith("\n") ? data.diff : `${data.diff}\n`);
    // #139: an operator-edited copy is never rewritten — that is the point — so a copy that still
    // spells the old variable would keep teaching a command that expands to nothing in a
    // gateway-owned session. Point it out here, once, and leave the merge to the operator/Main Bot:
    // this command stays read-only.
    if (data.current && data.current.includes("HERMES_STUDIO_COCKPIT_BIN")) {
      process.stderr.write(
        "提示：" + data.currentPath + " 里还写着旧变量名 $HERMES_STUDIO_COCKPIT_BIN。"
        + "0.49.9 起预设用 \"" + "${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}\""
        + "（共享 gateway 里旧名取不到值，见 issue #139）。本命令不会替你改文件——照上面的 diff 自己合进去。\n",
      );
    }
    process.exit(0);
  }
  process.stdout.write(`# Studio 官方 Main Bot 预设\n# 版本: ${data.version}\n# 日期: ${data.date}\n\n${data.preset}`);
  process.exit(0);
} else if (cmd === "session") {
  const [verb, ...args] = rest;
  const id = args[0];
  // `hermes-studio session stop --close`（漏了 id）曾经被当成 id="--close" 打到服务端，回一个 404
  // out_of_scope —— 调用方以为"被拒"，其实是自己打错了（#73）。这一类在解析阶段就拒。
  const TAKES_ID = new Set(["show", "model", "context-window", "messages", "plan", "send", "wake", "stop", "rename", "delete", "archive", "unarchive", "stage", "discard-lost-turn"]);
  if (id && id.startsWith("--") && TAKES_ID.has(verb)) {
    fail("bad_request", `expected a session id, got the flag "${id}" — flags come after the id (hermes-studio session ${verb} <id> …)`);
  }

  if (verb === "list") {
    // Flags only after the verb, and the id-less list is the one command where that is the whole
    // surface: everything here narrows WHICH sessions answer, nothing changes them.
    const params = new URLSearchParams();
    // `by` and `table` are display choices: `by` changes the JSON shape (the server buckets), `table`
    // only changes what this process prints — it never travels as a query the server could act on.
    const VALUE_FLAGS = ["workspace", "status", "since", "created-since", "grep", "sort", "limit", "offset", "by"];
    const BOOL_FLAGS = ["here", "waiting", "all", "archived", "include-self", "table"];
    // flags start at 0 here: `session list` takes no positional id (unlike show/messages/plan)
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (!a.startsWith("--")) fail("bad_request", `unexpected argument "${a}" (session list takes flags only)`);
      const name = a.slice(2);
      if (BOOL_FLAGS.includes(name)) {
        // `--archived` already means "archived only"; `--all` means "everything, archived included".
        // Passing both is not a superset, it is two different questions — refuse instead of guessing.
        if (name === "archived" && params.get("all") === "1") {
          fail("bad_request", "--archived already means archived ONLY; drop --all");
        }
        if (name === "all" && params.get("archived") === "1") {
          fail("bad_request", "--archived already means archived ONLY; drop --all");
        }
        params.set(name.replaceAll("-", "_"), "1");
      } else if (VALUE_FLAGS.includes(name)) {
        const v = args[++i];
        if (v === undefined) fail("bad_request", `--${name} needs a value`);
        if (name === "limit" && !/^\d+$/.test(v)) fail("bad_request", `--limit wants a number, got "${v}"`);
        if (name === "offset" && !/^\d+$/.test(v)) fail("bad_request", `--offset wants a number, got "${v}"`);
        if (name === "by" && v !== "workspace") fail("bad_request", `--by wants workspace, got "${v}"`);
        params.set(name.replaceAll("-", "_"), v);
      } else {
        fail("bad_request", `unknown flag --${name} (see hermes-studio capabilities)`);
      }
    }
    const wantTable = params.get("table") === "1";
    params.delete("table");
    const qs = params.toString();
    const data = await call(`/api/cockpit/context${qs ? `?${qs}` : ""}`);
    if (wantTable) {
      // Human output REPLACES the JSON document on stdout (documented in `capabilities`). Mixing the
      // two would break both readers: a pipe wants one JSON document, an eye wants columns.
      process.stdout.write(renderTable(data));
    } else {
      out({ success: true, data, meta: meta(data) });
    }
  } else if (verb === "rename") {
    if (!id) fail("bad_request", "usage: hermes-studio session rename <id> <new title…> | --auto");
    const auto = args.includes("--auto");
    const title = args.slice(1).filter((a) => a !== "--auto").join(" ").trim();
    if (!auto && !title) fail("bad_request", "nothing to name it: pass the title after the id, or --auto to clear it");
    if (auto && title) fail("bad_request", "--auto clears the name; do not also pass a title");
    let res;
    try {
      res = await fetch(`${EP}/api/cockpit/rename`, {
        method: "POST",
        headers: headers(true),
        body: JSON.stringify(auto ? { id, auto: true } : { id, title }),
      });
    } catch (e) {
      fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
    }
    const body = await res.json().catch(() => null);
    // `message` is the human half (a route that refuses a bad argument explains WHICH one); `error`
    // is the stable code. Reading only `error` for both threw the explanation away.
    if (!res.ok) fail(String(body?.error ?? `http_${res.status}`),
      String(body?.message ?? body?.error ?? `the cockpit answered HTTP ${res.status}`));
    out({ success: true, data: body, meta: meta(body) });
  } else if (verb === "show") {
    if (!id) fail("bad_request", "usage: hermes-studio session show <id>");
    // Nothing here ignores a stray argument: `show a b` is a typo, and a CLI that silently drops half
    // of its input is a CLI whose answers you cannot trust (AionUi's parser skips non-flag tokens;
    // that is fine for its flag-only surface, wrong for one that takes ids).
    if (args.length > 1) fail("bad_request", `unexpected argument "${args[1]}" (usage: hermes-studio session show <id>)`);
    const data = await call(`/api/cockpit/session?id=${q(id)}`);
    out({ success: true, data, meta: meta(data) });
  } else if (verb === "model") {
    // #125: one verb, read when no pick is given and write when one is. Both answers carry `model`
    // and `context_budget` so a script can read back what it just set without a second command.
    // #176: the pick is SESSION-ONLY by default; --remember opts into the profile default write
    // (scope:"global"). A busy session answers model_switch.pending:true instead of target_busy.
    const usage = "usage: hermes-studio session model <id> [<provider/model|choiceId>] [--remember]";
    if (!id) fail("bad_request", usage);
    const restArgs = args.slice(1);
    const remember = restArgs.includes("--remember");
    const picks = restArgs.filter((a) => a !== "--remember");
    for (const a of picks) if (a.startsWith("--")) fail("bad_request", `unknown flag ${a} (${usage})`);
    if (picks.length > 1) fail("bad_request", `unexpected argument "${picks[1]}" (${usage})`);
    const modelId = picks[0];
    if (modelId === undefined && remember) fail("bad_request", `--remember needs a model id to pick (${usage})`);
    const data = modelId === undefined
      ? await call(`/api/cockpit/session-model?id=${q(id)}`)
      : await postJSON("/api/cockpit/session-model", { id, modelId, scope: remember ? "global" : "session" });
    out({ success: true, data, meta: meta(data) });
  } else if (verb === "context-window") {
    const usage = "usage: hermes-studio session context-window <id> [--256k|--512k|--1m|--auto]";
    if (!id) fail("bad_request", usage);
    const restArgs = args.slice(1);
    const TIERS = { "--256k": 262144, "--512k": 524288, "--1m": 1048576, "--auto": null };
    // Anything other than the three fixed tiers (or --auto) is a REFUSAL, not a clamp to the nearest
    // one. The same rule is enforced server-side for a raw REST caller (#125).
    const badBudget = (got) => fail("bad_budget",
      `context budget must be --256k (262144), --512k (524288), --1m (1048576) or --auto; got ${JSON.stringify(got)} (${usage})`);
    for (const a of restArgs) if (!Object.hasOwn(TIERS, a)) badBudget(a);
    if (restArgs.length > 1) badBudget(restArgs);
    const flag = restArgs[0];
    const data = flag === undefined
      ? await call(`/api/cockpit/session-context?id=${q(id)}`)
      : await postJSON("/api/cockpit/session-context", { id, budget: TIERS[flag] });
    out({ success: true, data, meta: meta(data) });
  } else if (verb === "messages") {
    const USAGE = "usage: hermes-studio session messages <id> [--tail N] [--role user|agent|tool|thought|plan] [--user]";
    if (!id) fail("bad_request", USAGE);
    const at = args.indexOf("--tail");
    const tail = at >= 0 ? args[at + 1] : undefined;
    if (at >= 0 && tail === undefined) fail("bad_request", "--tail needs a number");
    const roleAt = args.indexOf("--role");
    const role = roleAt >= 0 ? args[roleAt + 1] : undefined;
    if (roleAt >= 0 && role === undefined) fail("bad_request", "--role needs a value (one of user, agent, tool, thought, plan)");
    // `--user` is nothing but a shorter `--role user` — the observer's contract writes it, so it is
    // worth the three lines. Both at once is a caller who is guessing: say so instead of picking one.
    const wantUser = args.includes("--user");
    if (wantUser && role !== undefined && role !== "user") {
      fail("bad_request", `--user and --role ${role} contradict each other`);
    }
    const consumed = new Set([0, at, at + 1, roleAt, roleAt + 1].filter((i) => i >= 0));
    if (wantUser) consumed.add(args.indexOf("--user"));
    const leftovers = args.filter((_, i) => !consumed.has(i));
    if (leftovers.length) fail("bad_request", `unexpected argument "${leftovers[0]}" (${USAGE})`);
    const roleQ = role ?? (wantUser ? "user" : undefined);
    const data = await call(
      `/api/cockpit/messages?id=${q(id)}${tail ? `&tail=${q(tail)}` : ""}${roleQ ? `&role=${q(roleQ)}` : ""}`,
    );
    out({ success: true, data, meta: meta(data) });
  } else if (verb === "plan") {
    const USAGE = "usage: hermes-studio session plan <id> [--clear]";
    if (!id) fail("bad_request", USAGE);
    const leftovers = args.slice(1).filter((a) => a !== "--clear");
    if (leftovers.length) fail("bad_request", `unexpected argument "${leftovers[0]}" (${USAGE})`);
    if (args.includes("--clear")) {
      // Operator-only, like delete/archive: clearing retires the live plan card, and a session-
      // scoped agent already has the explicit MCP verb (studio_plan clear_plan).
      if (!OPERATOR) {
        fail("no_identity", "clearing a plan card is an operator action — set HERMES_STUDIO_DATA so the CLI can read auth.token; inside a session use the studio_plan clear_plan tool. " + USAGE);
      }
      let res;
      try {
        res = await fetch(`${EP}/api/sessions/${q(id)}/plan`, { method: "DELETE", headers: headers(true) });
      } catch (e) {
        fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
      }
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        fail(String(body?.error ?? `http_${res.status}`),
          String(body?.message ?? body?.error ?? `the cockpit answered HTTP ${res.status}`));
      }
      out({ success: true, data: body, meta: meta(body) });
    } else {
      const data = await call(`/api/cockpit/plan?id=${q(id)}`);
      out({ success: true, data, meta: meta(data) });
    }
  } else if (verb === "send") {
    if (!id) fail("bad_request", "usage: hermes-studio session send <id> <text…>");
    // The text is the plain words after the id — an agent writing a sentence should not have to
    // build JSON to say it. With no words, stdin is accepted: either a JSON `{"message": "…"}` (what
    // older callers sent) or the raw text.
    const wantWake = args.includes("--wake");
    const wantSteer = args.includes("--steer") || args.includes("--interrupt");
    // #59：`--reply-on-done` 不是"抢话头"，是"回我一声"。现在两种 send 都立即返回（不再等目标
    // 回合跑完）；带这个标志时额外让服务端在目标回合结束时往本会话投一条【完成回推】。
    // 派活给一个要跑十分钟的会话时，用这个标志才拿得到"跑完了"的信号。
    const wantReply = args.includes("--reply-on-done");
    // #133: `--done-when "<完成判据>"` — what the caller will judge the job by. It takes a VALUE, so
    // it is consumed as a pair; leaving it in the text would inject the flag into the target's prompt.
    const FLAGS = new Set(["--wake", "--steer", "--interrupt", "--reply-on-done", "--done-when"]);
    const straySend = args.slice(1).filter((a) => a.startsWith("--") && !FLAGS.has(a));
    if (straySend.length) fail("bad_request", `unknown flag ${straySend[0]} (usage: hermes-studio session send <id> <text…> [--wake] [--steer] [--reply-on-done] [--done-when "<判据>"])`);
    let doneWhen = "";
    const words = [];
    for (let i = 1; i < args.length; i += 1) {
      const a = args[i];
      if (a === "--done-when") { doneWhen = String(args[i + 1] ?? "").trim(); i += 1; continue; }
      if (FLAGS.has(a)) continue;
      words.push(a);
    }
    if (doneWhen.length > 200) fail("bad_request", "--done-when is capped at 200 characters: it is a human判据, not a spec");
    if (args.includes("--done-when") && !doneWhen) fail("bad_request", "--done-when needs a value, e.g. --done-when \"三个 sweep 全绿且 lint 干净\"");
    let message = words.join(" ").trim();
    if (!message) {
      const raw = await readStdin();
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          message = String(parsed?.message ?? parsed?.text ?? "").trim();
        } catch {
          message = raw.trim();
        }
      }
    }
    if (!message) fail("bad_request", "nothing to send: pass the text after the id, or pipe it on stdin");
    let res;
    try {
      res = await fetch(`${EP}/api/cockpit/send`, {
        method: "POST",
        headers: headers(true),
        body: JSON.stringify({ to: id, message, ...(wantWake ? { wake: true } : {}), ...(wantSteer ? { steer: true } : {}), ...(wantReply ? { replyOnDone: true } : {}), ...(doneWhen ? { doneWhen } : {}) }),
      });
    } catch (e) {
      fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      // The refusal meanings a model must not blur (see `capabilities.discipline`): none of these is
      // "delivered", and target_busy specifically means the target saw NOTHING.
      // The refusal's MESSAGE is the part a model can act on (it names --wake, or that a box is
      // archived); the code stays the stable token. Dropping the message made `target_cold` a dead
      // end that looked identical to a true prohibition.
      // #122: a lost-turn refusal carries a stable `code` but a long human message in `error`;
      // keep the code as the token so callers can branch on it without parsing prose.
      const refusalCode = body?.code === "lost_turn" ? "lost_turn" : null;
      fail(String(refusalCode ?? body?.error ?? `http_${res.status}`),
        String(body?.message ?? body?.error ?? `the cockpit answered HTTP ${res.status}`));
    }
    out({
      success: true,
      data: body,
      meta: {
        schema_version: 1,
        note: [
          body?.delivered_after_wake
            ? "the target was COLD: this call woke it (a process now exists) and then delivered."
            : null,
          body?.steered
            ? "the target was BUSY: your message was steered INTO its running turn (Hermes steer — nothing was cancelled, no new turn was started); the answer will include it."
            : null,
          wantReply && body?.reply_on_done
            ? "reply-on-done: this call returned as soon as the target's turn STARTED. The cockpit now posts a 【完成回推】 only when the WHOLE dispatch chain goes idle (not merely when one turn ends) — a delegation that spawns subagents reports when they finish, not the 29-second 'i dispatched them' turn. The first fallback notice that carries a body includes it (default 5000 chars; a later status change for the same job never repeats the same body, and a body the target already pushed back to you itself is replaced by a one-line status notice) — read `session messages <target>` for the full transcript. Track/end it with `session replies list` / `session replies cancel <id>`, or target-side silent `session replies settle <id>`. Do NOT poll or repeatedly check the target session: the completion notice is posted back into THIS session automatically and wakes you, so end your turn right after sending."
            : "delivered means the target agent received it and started a turn — it does NOT mean it read or agreed. Only the operator sees the reply.",
        ].filter(Boolean).join(" "),
      },
    });
  } else if (verb === "replies") {
    // 0.39.0: 查/取消跨会话 --reply-on-done 的挂起登记。回执代表整条派活链收尾，不再仅仅回合结束。
    // `session replies list [--all] [--table]`  /  `session replies cancel <replyId>`
    const sub = args[0];
    if (sub === "list") {
      const flags = args.slice(1);
      const wantAll = flags.includes("--all");
      const table = flags.includes("--table");
      const stray = flags.filter((f) => f !== "--all" && f !== "--table");
      if (stray.length) fail("bad_request", `unknown flag ${stray[0]} (usage: hermes-studio session replies list [--all] [--table])`);
      const data = await call(`/api/cockpit/replies${wantAll ? "?all=1" : ""}`);
      if (table) {
        const rows = data?.replies ?? [];
        const head = "ID  TARGET  STATE  BRIEF  ELAPSED";
        const lines = rows.map((r) => [r.id, r.target, r.state, String(r.brief).slice(0, 30),
          `${Math.round(Number(r.elapsedMs ?? 0) / 1000)}s`].join("  "));
        process.stdout.write([head, ...lines].join("\n") + "\n");
      } else {
        out({ success: true, data, meta: meta(data) });
      }
    } else if (sub === "cancel") {
      const replyId = args[1];
      if (!replyId) fail("bad_request", "usage: hermes-studio session replies cancel <replyId>  (run `session replies list` first)");
      if (args.length > 2) fail("bad_request", `unexpected argument "${args[2]}" (usage: hermes-studio session replies cancel <replyId>)`);
      const data = await postJSON("/api/cockpit/replies", { id: replyId });
      out({
        success: true,
        data,
        meta: meta(data),
        note: data?.already
          ? "already settled or unknown — nothing was cancelled (idempotent, no duplicate receipt)"
          : "cancelled: a 【完成回推】(已取消) notice was posted to the dispatching session; work already produced stays in the target's transcript",
      });
    } else if (sub === "settle") {
      const replyId = args[1];
      if (!replyId) fail("bad_request", "usage: hermes-studio session replies settle <replyId>  (run `session replies list` first)");
      if (args.length > 2) fail("bad_request", `unexpected argument "${args[2]}" (usage: hermes-studio session replies settle <replyId>)`);
      const data = await postJSON("/api/cockpit/replies", { id: replyId, settle: true });
      out({
        success: true,
        data,
        meta: meta(data),
        note: data?.already
          ? "already settled or unknown — nothing changed (idempotent, no receipt)"
          : "silently settled: the registration is ended and NOTHING is posted to the origin (use this when the target already delivered the result itself)",
      });
    } else {
      fail("bad_request", "usage: hermes-studio session replies list [--all] [--table] | replies cancel <replyId> | replies settle <replyId>");
    }
  } else if (verb === "wake") {
    // #41: the explicit, gated version of what opening a cold session in the rail does. Kept separate
    // from send because it is a DECISION with a cost (a process, its memory) — an agent must be able
    // to say 「I woke it」 without also having said something.
    if (!id) fail("bad_request", "usage: hermes-studio session wake <id>");
    if (args.length > 1) fail("bad_request", `unexpected argument "${args[1]}" (usage: hermes-studio session wake <id>)`);
    let res;
    try {
      res = await fetch(`${EP}/api/cockpit/wake`, { method: "POST", headers: headers(true), body: JSON.stringify({ id }) });
    } catch (e) {
      fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      fail(String(body?.error ?? `http_${res.status}`), String(body?.message ?? body?.error ?? `the cockpit answered HTTP ${res.status}`));
    }
    out({
      success: true,
      data: body,
      meta: {
        schema_version: 1,
        note: body?.woke
          ? "the target now has a process and accepts send. Waking costs one process — do it for work you actually need."
          : "the target was already live: nothing was started.",
      },
    });
  } else if (verb === "discard-lost-turn") {
    // #123: the no-UI escape hatch, same destructive acknowledgement the editor's Discard button
    // uses (server-side POST /api/sessions/<id>/discard-lost-turn → the agent's own `sessions discard
    // --yes`). A lost turn is now usually settled automatically; this is the explicit, scriptable
    // form for the cases where the operator wants to decide, and for troubleshooting.
    if (!id) fail("bad_request", "usage: hermes-studio session discard-lost-turn <id>");
    if (args.length > 1) fail("bad_request", `unexpected argument "${args[1]}" (usage: hermes-studio session discard-lost-turn <id>)`);
    // #123 review: same operator-only door as delete/archive — an agent inside a turn gets a stable,
    // branchable code, never a bare 401 from the generic auth gate.
    if (AGENT || inAgentTurn()) fail(destructiveCode("discard-lost-turn"), destructiveRefusal("discard-lost-turn"));
    if (!OPERATOR) fail("no_identity", destructiveRefusal("discard-lost-turn"));
    // #123 review N4: use the operator credential and endpoint explicitly, exactly like delete/archive —
    // a leftover HERMES_STUDIO_COCKPIT_TOKEN in the operator's shell must not make headers() send a
    // session token to a machine-token-only route and get a bare 401.
    const opHeaders = { "content-type": "application/json", authorization: `Bearer ${OPERATOR.token}` };
    let res;
    try {
      res = await fetch(`${OPERATOR.endpoint}/api/sessions/${encodeURIComponent(id)}/discard-lost-turn`, {
        method: "POST", headers: opHeaders, body: "{}",
      });
    } catch (e) {
      fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      fail(String(body?.error ?? `http_${res.status}`), String(body?.message ?? body?.error ?? `the cockpit answered HTTP ${res.status}`));
    }
    out({ success: true, data: body, meta: { schema_version: 1 } });
  } else if (verb === "create") {
    // The FIRST positional is the directory, not an id: this is the one verb that makes an object
    // instead of acting on one. `~` is expanded HERE as well as server-side so the error a caller
    // reads names the path it actually meant.
    // Walk argv once, skipping each flag's VALUE — otherwise `create --backend hermes /tmp/x`
    // reads "hermes" as the directory and then rejects the real path as an extra argument.
    const VALUE_FLAGS = new Set(["--backend", "--title", "--profile", "--model"]);
    let cwdArg;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a.startsWith("--")) { if (VALUE_FLAGS.has(a)) i++; continue; }
      cwdArg = a;
      break;
    }
    if (!cwdArg) fail("bad_request", "usage: hermes-studio session create <cwd> [--backend <id>] [--title <text>]");
    const flags = { backend: undefined, title: undefined };
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === cwdArg) continue;
      if (a === "--backend" || a === "--title") {
        const v = args[++i];
        if (v === undefined) fail("bad_request", `${a} needs a value`);
        flags[a.slice(2)] = v;
      } else fail("bad_request", `unexpected argument "${a}" (usage: hermes-studio session create <cwd> [--backend <id>] [--title <text>])`);
    }
    let res;
    try {
      res = await fetch(`${EP}/api/cockpit/create`, {
        method: "POST",
        headers: headers(true),
        body: JSON.stringify({ cwd: cwdArg, ...flags }),
      });
    } catch (e) {
      fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      // An unknown backend is only actionable if the caller is told WHICH ones exist — the same reason
      // `target_cold` names `--wake` instead of being a bare prohibition.
      fail(String(body?.error ?? `http_${res.status}`),
        String(body?.message ?? body?.error ?? `the cockpit answered HTTP ${res.status}`),
        Array.isArray(body?.backends) ? { details: { backends: body.backends } } : {});
    }
    out({
      success: true,
      data: body,
      meta: {
        schema_version: 1,
        note: "the session exists and is starting. Read its id from data.session and send into it at once; a slot with no process yet answers cold_target unless you pass --wake.",
      },
    });
  } else if (verb === "stop") {
    if (!id) fail("bad_request", "usage: hermes-studio session stop <id> [--close]");
    const close = args.includes("--close");
    const leftovers = args.slice(1).filter((a) => a !== "--close");
    if (leftovers.length) fail("bad_request", `unexpected argument "${leftovers[0]}" (usage: hermes-studio session stop <id> [--close])`);
    let res;
    try {
      res = await fetch(`${EP}/api/cockpit/stop`, {
        method: "POST",
        headers: headers(true),
        body: JSON.stringify(close ? { id, close: true } : { id }),
      });
    } catch (e) {
      fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) fail(String(body?.error ?? `http_${res.status}`), String(body?.message ?? body?.error ?? `the cockpit answered HTTP ${res.status}`));
    out({
      success: true,
      data: body,
      meta: {
        schema_version: 1,
        note: close
          ? (body?.closed ? "its agent process is stopped and the slot is cold; the transcript is untouched." : "nothing was running: the slot was already cold.")
          : body?.stopped
            ? `the turn was cancelled${body?.woke ? " (the slot had to be woken first)" : ""}; the words it had already produced stay in the transcript.`
            // #109: 送达了但还没走到回合边界（硬中断要等当前这一步返回，实测 ~9s）。这不是失败，
            // 也不能写成「还在跑」—— 那样操作者会再点几次，每次都在同一个窗口里被判负。
            : body?.code === "cancel_pending"
              ? "the stop was delivered; the turn ends as soon as the step it is in finishes. Nothing more to do."
              // #108: 「发出去了」不是「停了」。这条回执必须和服务器说的是同一件事 —— 以前这里一律说
              // 「没有回合在跑」，而真实情况是那一轮还在 agent 里跑。
              : body?.code === "cancel_unconfirmed"
              ? "the stop could NOT be delivered to the agent — the turn is still running. Retry, or close the slot."
              : "no turn was running — nothing was interrupted.",
      },
    });
  } else if (verb === "stage") {
    // 会话标签 —— 唯一一个 agent 也能改的写入口，因为「把本会话归到哪一组」不是破坏性动作，
    // 而且用户明确要求：只允许人拖 / 人显式叫工具改，绝不允许从运行状态隐式推断。
    const usage = "usage: hermes-studio session stage <id> <unclassified|todo|doing|done>";
    if (!id) fail("bad_request", usage);
    if (args.length !== 2) fail("bad_request", `expected a stage after the id (${usage})`);
    const stage = args[1];
    if (!["unclassified", "todo", "doing", "done"].includes(stage)) {
      fail("bad_request", `stage wants unclassified|todo|doing|done, got "${stage}" (${usage})`);
    }
    let res;
    try {
      res = await fetch(`${EP}/api/cockpit/stage`, {
        method: "POST",
        headers: headers(true),
        body: JSON.stringify({ id, stage }),
      });
    } catch (e) {
      fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) fail(String(body?.error ?? `http_${res.status}`),
      String(body?.message ?? body?.error ?? `the cockpit answered HTTP ${res.status}`));
    out({
      success: true,
      data: body,
      meta: {
        schema_version: body?.schema_version ?? 1,
        note: "LABEL only — the session's process and transcript were not touched. Nothing moves a label automatically; this call is the explicit move.",
      },
    });
  } else if (verb === "delete" || verb === "archive" || verb === "unarchive") {
    // 只对 operator 身份开放（#73）。这道边界是刻意的：cockpit 通道 "Deliberately NOT
    // DELETE /api/sessions/:id"（server index.ts 的注释），因为没有任何跨会话调用方该动操作员的
    // 历史。CLI 是操作员的工具，不是 agent 的 —— 所以这里用 <data>/auth.token 直连 operator 路由，
    // 并且在 agent 身份（HERMES_STUDIO_COCKPIT_TOKEN/_SESSION 都在）时**一律拒绝**。
    const usage = `usage: hermes-studio session ${verb} <id>`;
    if (!id) fail("bad_request", usage);
    const leftover = args.slice(1);
    if (leftover.length) fail("bad_request", `unexpected argument "${leftover[0]}" (${usage})`);
    if (AGENT || inAgentTurn()) {
      fail(verb === "delete" ? "agents_may_not_delete" : "agents_may_not_archive", destructiveRefusal(verb));
    }
    if (!OPERATOR) {
      fail("no_identity", `this needs the operator credential: set HERMES_STUDIO_DATA to the cockpit's data dir so ${verb} can read auth.token. ${usage}`);
    }
    const opHeaders = { authorization: `Bearer ${OPERATOR.token}` };
    const url = verb === "delete"
      ? `${OPERATOR.endpoint}/api/sessions/${q(id)}`
      : `${OPERATOR.endpoint}/api/sessions/${q(id)}/${verb}`;
    let res;
    try {
      res = await fetch(url, { method: verb === "delete" ? "DELETE" : "POST", headers: opHeaders });
    } catch (e) {
      fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      // operator 路由把稳定码放 `code`、人话放 `error`：按码分支，别把整句英文当码用。
      fail(String(body?.code ?? body?.error ?? `http_${res.status}`), String(body?.message ?? body?.error ?? `the cockpit answered HTTP ${res.status}`));
    }
    out({
      success: true,
      data: body,
      meta: {
        schema_version: 1,
        note: verb === "delete"
          // 这个不对称必须用大白话说清：执行过了 ≠ 彻底删掉了。
          ? (body && "purged" in body
            ? "PURGED — the transcript is gone from the store. Nothing left to recover."
            : "CLOSED, not purged — its agent process is stopped but the record and the transcript are still there. Run delete again to purge a cold session.")
          : (verb === "archive"
            ? "hidden from the rail; run `session delete` to purge it for real, or `session unarchive` to bring it back."
            : "back in the rail."),
      },
    });
  } else {
    process.stderr.write(USAGE);
    fail("bad_request", `unknown session command: ${verb ?? "(none)"}`);
  }
} else if (cmd === "model") {
  // #176: the profile's GLOBAL default model, with no session involved. `model default` reads it;
  // `model default <id>` sets it through the same atomic write the picker's global action uses.
  const [verb, ...margs] = rest;
  const usage = "usage: hermes-studio model default [<provider/model|choiceId>] [--backend <id>] [--profile <name>]";
  if (verb !== "default") {
    process.stderr.write(`${usage}\n`);
    fail("bad_request", `unknown model verb: ${verb ?? "(none)"}`);
  }
  let backend = "";
  let profile;
  const pos = [];
  for (let i = 0; i < margs.length; i++) {
    const a = margs[i];
    if (a === "--backend") { backend = margs[++i] ?? ""; if (!backend) fail("bad_request", `--backend needs a value (${usage})`); }
    else if (a.startsWith("--backend=")) backend = a.slice("--backend=".length);
    else if (a === "--profile") { profile = margs[++i]; if (profile === undefined) fail("bad_request", `--profile needs a value (${usage})`); }
    else if (a.startsWith("--profile=")) profile = a.slice("--profile=".length);
    else if (a.startsWith("--")) fail("bad_request", `unknown flag ${a} (${usage})`);
    else pos.push(a);
  }
  if (pos.length > 1) fail("bad_request", `unexpected argument "${pos[1]}" (${usage})`);
  const params = new URLSearchParams();
  if (backend) params.set("backend", backend);
  if (profile !== undefined) params.set("profile", profile);
  if (pos[0] === undefined) {
    const qs = params.toString();
    const data = await call(`/api/cockpit/model-default${qs ? `?${qs}` : ""}`);
    out({ success: true, data, meta: meta(data) });
  } else {
    const body = { modelId: pos[0], ...(backend ? { backend } : {}), ...(profile !== undefined ? { profile } : {}) };
    const data = await postJSON("/api/cockpit/model-default", body);
    out({ success: true, data, meta: meta(data) });
  }
} else if (cmd === "backend") {
  // BACKEND_ROUTES is operator-only: /api/backends is NOT in the /api/cockpit/* whitelist, so a
  // cockpit session token cannot authenticate there. Like session delete/archive, use <data>/auth.token.
  const [verb, ...args] = rest;
  // Gate the whole noun, not just the two known verbs: a model that mistypes `backend list` must
  // still hear the branchable operator-only code instead of a generic bad_request.
  if (AGENT || inAgentTurn()) fail("agents_may_not_configure_backend", backendRefusal());
  if (!OPERATOR) {
    fail("no_identity", `backend config needs the operator credential: set HERMES_STUDIO_DATA to the cockpit's data dir so this can read auth.token. ${BACKEND_USAGE}`);
  }
  if (verb !== "list" && verb !== "mode") {
    process.stderr.write(BACKEND_USAGE);
    fail("bad_request", `unknown backend verb: ${verb}`);
  }
  const opHeaders = (json = false) => ({
    ...(json ? { "content-type": "application/json" } : {}),
    authorization: `Bearer ${OPERATOR.token}`,
  });
  /** One fetch helper for the two operator routes, with the same error contract as call()/postJSON. */
  const backendFetch = async (pathname, init = {}) => {
    let res;
    try {
      res = await fetch(`${OPERATOR.endpoint}${pathname}`, { ...init, headers: opHeaders(Boolean(init.body)) });
    } catch (e) {
      fail("unreachable", `the cockpit did not answer: ${e?.message ?? e}`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      // /api/backends is not a cockpit route: its `{ error: "unknown backend: X" }` is a HUMAN
      // sentence, not a stable code. Never promote it into `error.code`; map by status instead and
      // keep the original text in `message`.
      const code = String(body?.code ?? (res.status === 404 ? "backend_not_found"
        : res.status === 409 ? "conflict" : res.status === 400 ? "bad_request" : `http_${res.status}`));
      const message = String(body?.message ?? body?.error ?? `the cockpit answered HTTP ${res.status}`);
      fail(code, message);
    }
    return body;
  };
  /** The ONLY tier source: this row's OWN handshake cache. Never hard-code default/accept_edits/dont_ask. */
  const tiersOf = (row) => {
    const modes = row?.handshake?.modes ?? null;
    const available = Array.isArray(modes?.available) ? modes.available.filter((m) => typeof m === "string" && m) : [];
    const names = modes && typeof modes.names === "object" && modes.names ? modes.names : {};
    return { available, names };
  };
  const tierLabel = (id, names) => (names[id] ? `${id} (${names[id]})` : id);

  if (verb === "list") {
    if (args.length) fail("bad_request", `unexpected argument "${args[0]}" (usage: hermes-studio backend list)`);
    const rows = await backendFetch("/api/backends");
    if (!Array.isArray(rows)) fail("bad_response", "GET /api/backends did not return an array");
    const backends = rows.map((row) => {
      const { available, names } = tiersOf(row);
      return {
        id: row.id,
        label: row.label,
        kind: row.kind,
        defaultMode: row.defaultMode ?? null,
        availableModes: available.map((id) => ({ id, name: names[id] ?? null })),
      };
    });
    process.stderr.write(`backend list: ${backends.length} row(s)\n`);
    out({
      success: true,
      data: { backends },
      meta: {
        schema_version: 1,
        note: "availableModes come ONLY from each row's handshake.modes cache (available = ids, names = human names); an empty array means that backend has not handshaken yet. Never a hard-coded tier list.",
      },
    });
  } else { // verb === "mode"
    const usage = "usage: hermes-studio backend mode <id> <档位|--clear>";
    const id = args[0];
    const pick = args[1];
    if (!id || id.startsWith("--")) fail("bad_request", `${usage} — expected a backend id`);
    if (pick === undefined) fail("bad_request", `${usage} — expected a 档位 or --clear`);
    if (args.length !== 2) fail("bad_request", `unexpected argument "${args[2]}" (${usage})`);
    const clearing = pick === "--clear";
    if (!clearing && pick.startsWith("--")) fail("bad_request", `unknown flag ${pick} (${usage})`);
    // before = the WHOLE row from GET /api/backends/:id. That route projects `home` to plan.home —
    // we only READ it; never send it back (the PATCH body carries defaultMode and nothing else).
    const before = await backendFetch(`/api/backends/${encodeURIComponent(id)}`);
    const { available, names } = tiersOf(before);
    let next;
    if (clearing) {
      next = null;
    } else {
      if (!available.includes(pick)) {
        fail("invalid_mode",
          `档位 "${pick}" 不在这个后端握手缓存报出的可用档位里：${available.length ? available.map((m) => tierLabel(m, names)).join(", ") : "(空 — 该后端还没有握手缓存，无法校验；可先用 --clear 清空)"}。可用档位只来自 handshake.modes.available，CLI 不写死任何档位。 (${usage})`,
          { details: { available, names } });
      }
      next = pick;
    }
    // POST /api/backends is create-only (409 on an existing id); PATCH merges onto the existing row
    // via coerceRow({...body,id}, existing), so cmd/args/env/home/profile/cwd/notes/builtin/health/
    // handshake all survive. Sending the GET row back would also write plan.home as `home`.
    await backendFetch(`/api/backends/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ defaultMode: next }),
    });
    // Receipt: read back, never claim success on an unverified write.
    const after = await backendFetch(`/api/backends/${encodeURIComponent(id)}`);
    if ((after.defaultMode ?? null) !== next) {
      fail("verify_failed", `回读的 defaultMode=${JSON.stringify(after.defaultMode ?? null)} 与请求写入的 ${JSON.stringify(next)} 不一致（id=${id}）；请重新 GET 确认实际状态。`,
        { details: { id, requested: next, actual: after.defaultMode ?? null } });
    }
    process.stderr.write(`backend mode ${id}: ${JSON.stringify(before.defaultMode ?? null)} -> ${JSON.stringify(next)}\n`);
    out({
      success: true,
      data: {
        id,
        before: before.defaultMode ?? null,
        after: after.defaultMode ?? null,
        availableModes: available.map((m) => ({ id: m, name: names[m] ?? null })),
      },
      meta: {
        schema_version: 1,
        note: "只改从这个后端【新建会话】时的默认权限模式；已经选过模式的会话不受影响、不会被覆盖。档位只来自该行 handshake.modes 缓存，CLI 从不写死 default/accept_edits/dont_ask。",
      },
    });
  }
} else if (cmd === "workflow") {
  const WORKFLOW_USAGE = `hermes-studio workflow <template|instance|node> <verb> [args] — Agent工作流 CLI

workflow template list [--table]
workflow template show <defId>
workflow template params <defId>          # 发起所需参数（与网页一一对应）
workflow template create <name> --nodes <json|@file> --edges <json|@file>
                                [--description <text>] [--backend <id>] [--id <id>]
workflow template delete <defId>

workflow instance list [--status <s>] [--limit N] [--table]
workflow instance start <defId> --input <text|@file|stdin>
                                [--cwd <path>] [--backend <id>] [--model <id>] [--mode <id>]
                                [--config id=value]… [--attachment <json|@file>]…
workflow instance show <instanceId> [--node <nodeId>]
workflow instance watch <instanceId> [--interval <ms>] [--timeout <ms>]
workflow instance continue <instanceId>
workflow instance cancel <instanceId>

workflow node show <instanceId> <nodeId>
workflow node chat <instanceId> <nodeId> <text|stdin>
workflow node transcript <instanceId> [--tail N]
workflow node approve <instanceId> <nodeId> [--comment <text>] [--decision-id <id>]
workflow node reject <instanceId> <nodeId> [--reason <text>] [--mode rerun|terminate] [--decision-id <id>]

Every command prints one JSON document on stdout: { success, data, meta }. Human text goes to
stderr. Errors are { success:false, error:{code,message} } with a non-zero exit; the code is stable
(instance_not_found / not_awaiting_gate / gate_bypass / …). Run \`hermes-studio capabilities\` for
the full contract, and \`workflow template params <defId>\` before \`instance start\`.
`;
  const W = "/api/cockpit/workflow";
  const [group, verb, ...args] = rest;
  const usage = (msg) => { process.stderr.write(WORKFLOW_USAGE); fail("bad_request", msg); };
  if (!group) usage("workflow needs a group: template | instance | node");
  if (!verb) usage(`workflow ${group} needs a verb`);

  // ---------- template ----------
  if (group === "template") {
    if (verb === "list") {
      const wantTable = args.includes("--table");
      const leftovers = args.filter((a) => a !== "--table");
      if (leftovers.length) usage(`unexpected argument "${leftovers[0]}" (workflow template list [--table])`);
      const data = await call(`${W}/defs`);
      if (wantTable) process.stdout.write(renderWorkflowTable(data, "template"));
      else out({ success: true, data, meta: WORKFLOW_META(data, "run `workflow template params <defId>` to see what a template needs to start") });
    } else if (verb === "show" || verb === "params") {
      const id = args[0];
      if (!id || id.startsWith("--")) usage(`usage: hermes-studio workflow template ${verb} <defId>`);
      if (args.length > 1) usage(`unexpected argument "${args[1]}" (workflow template ${verb} <defId>)`);
      const data = await call(`${W}/defs/${q(id)}`);
      // labels live inside `launch` (the server's launch projection), not at the top level.
      // Keep both the payload and meta pointing at that one server-owned map — never a local copy.
      const metaBody = verb === "params" ? { ...data, labels: data.launch?.labels } : data;
      const payload = verb === "params" ? { defId: data.def.id, ...data.launch, labels: data.launch?.labels } : data;
      out({ success: true, data: payload, meta: WORKFLOW_META(metaBody) });
    } else if (verb === "create") {
      const name = args[0];
      if (!name || name.startsWith("--")) usage("usage: hermes-studio workflow template create <name> --nodes <json|@file> --edges <json|@file> [--description <text>] [--backend <id>] [--id <id>]");
      const VALUE = new Set(["--nodes", "--edges", "--description", "--backend", "--id"]);
      const flags = {};
      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (!VALUE.has(a)) usage(`unexpected argument "${a}"`);
        const v = args[++i];
        if (v === undefined || v.startsWith("--")) usage(`${a} needs a value`);
        setOnce(flags, a.slice(2), v, a);
      }
      const def = {
        id: flags.id ?? `custom_${randomUUID()}`,
        name,
        description: flags.description ?? "",
        nodes: resolveJson(flags.nodes, "--nodes"),
        edges: resolveJson(flags.edges, "--edges"),
        backend: flags.backend ?? "mock",
      };
      if (!Array.isArray(def.nodes) || !Array.isArray(def.edges)) usage("--nodes and --edges must be JSON arrays");
      const data = await postJSON(`${W}/defs`, { def });
      out({ success: true, data, meta: WORKFLOW_META(data, "template saved; builtin ids are auto-copied to a new custom_<uuid> def") });
    } else if (verb === "delete") {
      const id = args[0];
      if (!id || id.startsWith("--")) usage("usage: hermes-studio workflow template delete <defId>");
      if (args.length > 1) usage(`unexpected argument "${args[1]}"`);
      const data = await deleteAt(`${W}/defs/${q(id)}`);
      out({ success: true, data, meta: WORKFLOW_META(data) });
    } else usage(`unknown template verb: ${verb}`);
  }

  // ---------- instance ----------
  else if (group === "instance") {
    if (verb === "list") {
      const params = new URLSearchParams();
      const VALUE = new Set(["--status", "--limit"]);
      const BOOL = new Set(["--table"]);
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (BOOL.has(a)) { params.set("table", "1"); continue; }
        if (!VALUE.has(a)) usage(`unexpected argument "${a}" (workflow instance list [--status <s>] [--limit N] [--table])`);
        const v = args[++i];
        if (v === undefined) usage(`${a} needs a value`);
        if (a === "--limit" && !/^\d+$/.test(v)) usage(`--limit wants a number, got "${v}"`);
        params.set(a.slice(2), v);
      }
      const wantTable = params.get("table") === "1";
      params.delete("table");
      const qs = params.toString();
      const data = await call(`${W}/instances${qs ? `?${qs}` : ""}`);
      if (wantTable) process.stdout.write(renderWorkflowTable(data, "instance"));
      else out({ success: true, data, meta: { ...WORKFLOW_META(data), applied: Object.fromEntries(params) } });
    } else if (verb === "start") {
      const defId = args[0];
      if (!defId || defId.startsWith("--")) usage("usage: hermes-studio workflow instance start <defId> --input <text|@file|stdin> [flags]");
      const VALUE = new Set(["--input", "--cwd", "--backend", "--model", "--mode", "--config", "--attachment"]);
      const flags = { config: [], attachment: [] };
      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (!VALUE.has(a)) usage(`unexpected argument "${a}" (flags come after the defId)`);
        if (a === "--config") {
          const v = args[++i];
          if (v === undefined || v.startsWith("--")) usage("--config needs a value (id=value)");
          flags.config.push(splitKeyValue(v, "--config"));
          continue;
        }
        if (a === "--attachment") {
          const v = args[++i];
          if (v === undefined || v.startsWith("--")) usage("--attachment needs a value");
          flags.attachment.push(resolveJson(v, "--attachment"));
          continue;
        }
        if (a === "--input") {
          // `--input` may be followed by text, @file, or nothing (stdin). A following token that
          // is a flag means "read stdin", NOT "the flag is the input" (same guard as session stop).
          const next = args[i + 1];
          if (next !== undefined && !next.startsWith("--")) { setOnce(flags, "input", next, a); i++; }
          else setOnce(flags, "input", undefined, a);
          continue;
        }
        const v = args[++i];
        if (v === undefined || v.startsWith("--")) usage(`${a} needs a value`);
        setOnce(flags, a.slice(2), v, a);
      }
      const input = await resolveText(flags.input);
      if (!input) usage("--input is empty: pass the text, @file, or pipe it on stdin");
      const setup = [];
      if (flags.model) setup.push({ kind: "model", value: flags.model });
      if (flags.mode) setup.push({ kind: "mode", value: flags.mode });
      for (const c of flags.config) setup.push({ kind: "config", id: c.id, value: c.value });
      // Leave the default to the server, which applies the SAME availability guard as the web
      // panel (hermes when it is installed, otherwise the template's own backend). Hard-coding
      // hermes here would break mock-only setups and silently override the template backend.
      const body = { defId, input, setup, attachments: flags.attachment };
      if (flags.cwd) body.cwd = flags.cwd;
      if (flags.backend) body.backend = flags.backend;
      const data = await postJSON(`${W}/instances`, body);
      out({
        success: true,
        data,
        meta: WORKFLOW_META(data, "the instance is created and the engine is driving it asynchronously; poll `workflow instance show <id>` or use `workflow instance watch <id>`"),
      });
    } else if (verb === "show") {
      const id = args[0];
      if (!id || id.startsWith("--")) usage("usage: hermes-studio workflow instance show <instanceId> [--node <nodeId>]");
      const nodeAt = args.indexOf("--node");
      if (nodeAt >= 0) {
        const nodeId = args[nodeAt + 1];
        if (!nodeId) usage("--node needs a value");
        const consumed = new Set([0, nodeAt, nodeAt + 1]);
        const leftovers = args.filter((_, i) => !consumed.has(i));
        if (leftovers.length) usage(`unexpected argument "${leftovers[0]}"`);
        const data = await call(`${W}/instances/${q(id)}/nodes/${q(nodeId)}`);
        out({ success: true, data, meta: WORKFLOW_META(data) });
      } else {
        if (args.length > 1) usage(`unexpected argument "${args[1]}"`);
        const data = await call(`${W}/instances/${q(id)}`);
        out({ success: true, data, meta: WORKFLOW_META(data) });
      }
    } else if (verb === "watch") {
      const id = args[0];
      if (!id || id.startsWith("--")) usage("usage: hermes-studio workflow instance watch <instanceId> [--interval <ms>] [--timeout <ms>]");
      const VALUE = new Set(["--interval", "--timeout"]);
      let interval = 900, timeout = 300000;
      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (!VALUE.has(a)) usage(`unexpected argument "${a}"`);
        const v = args[++i];
        if (v === undefined || !/^\d+$/.test(v)) usage(`${a} needs a number`);
        if (a === "--interval") interval = Math.max(100, Number(v));
        else timeout = Math.max(1000, Number(v));
      }
      const terminal = new Set(["completed", "rejected", "failed", "cancelled"]);
      const deadline = Date.now() + timeout;
      let inst = (await call(`${W}/instances/${q(id)}`)).instance;
      let printed = inst.status;
      process.stderr.write(`watching ${id} — ${inst.status}\n`);
      let timedOut = false;
      while (!terminal.has(inst.status) && inst.status !== "awaiting_gate") {
        if (Date.now() >= deadline) { timedOut = true; break; }
        await new Promise((r) => setTimeout(r, interval));
        inst = (await call(`${W}/instances/${q(id)}`)).instance;
        if (inst.status !== printed) { process.stderr.write(`  → ${inst.status}\n`); printed = inst.status; }
      }
      let note;
      if (timedOut) note = `watch timed out after ${timeout}ms; the instance is still ${inst.status}`;
      else if (inst.status === "awaiting_gate") {
        const gates = (inst.nodes ?? []).filter((n) => n.status === "awaiting_gate").map((n) => n.nodeId);
        note = `instance is waiting for a human decision at node(s): ${gates.join(", ") || "(unknown)"}. Resolve with \`workflow node approve|reject <instanceId> <nodeId>\`.`;
      } else note = `instance reached terminal status: ${inst.status}`;
      out({ success: !timedOut, data: { instance: inst }, meta: { ...WORKFLOW_META({}, note), timed_out: timedOut } });
      if (timedOut) process.exit(1);
    } else if (verb === "continue" || verb === "cancel") {
      const id = args[0];
      if (!id || id.startsWith("--")) usage(`usage: hermes-studio workflow instance ${verb} <instanceId>`);
      if (args.length > 1) usage(`unexpected argument "${args[1]}"`);
      const data = await postJSON(`${W}/instances/${q(id)}/${verb}`, {});
      out({ success: true, data, meta: WORKFLOW_META(data, verb === "continue" ? "resumed from the first not-done node in the SAME instance" : "instance cancelled; pending/running/awaiting-gate nodes skipped") });
    } else usage(`unknown instance verb: ${verb}`);
  }

  // ---------- node ----------
  else if (group === "node") {
    const id = args[0];
    const nodeId = args[1];
    if (["show", "chat", "approve", "reject"].includes(verb)) {
      if (!id || id.startsWith("--") || !nodeId || nodeId.startsWith("--")) {
        usage(`usage: hermes-studio workflow node ${verb} <instanceId> <nodeId> …`);
      }
    }
    if (verb === "show") {
      if (args.length > 2) usage(`unexpected argument "${args[2]}"`);
      const data = await call(`${W}/instances/${q(id)}/nodes/${q(nodeId)}`);
      out({ success: true, data, meta: WORKFLOW_META(data) });
    } else if (verb === "chat") {
      const text = await resolveText(args[2]);
      if (!text) usage("nothing to say: pass text after the nodeId, or pipe it on stdin");
      if (args.length > 3) usage(`unexpected argument "${args[3]}"`);
      const data = await postJSON(`${W}/instances/${q(id)}/nodes/${q(nodeId)}/chat`, { text });
      out({ success: true, data, meta: WORKFLOW_META(data, "appended to the node's chat[] only — output is unchanged") });
    } else if (verb === "transcript") {
      if (!id || id.startsWith("--")) usage("usage: hermes-studio workflow node transcript <instanceId> [--tail N]");
      const params = new URLSearchParams();
      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (a !== "--tail") usage(`unexpected argument "${a}"`);
        const v = args[++i];
        if (v === undefined || !/^\d+$/.test(v)) usage("--tail needs a number");
        params.set("tail", v);
      }
      const qs = params.toString();
      const data = await call(`${W}/instances/${q(id)}/transcript${qs ? `?${qs}` : ""}`);
      out({ success: true, data, meta: { ...WORKFLOW_META(data), note: `${(data.messages ?? []).length} message(s); hasOlder=${data.hasOlder}` } });
    } else if (verb === "approve" || verb === "reject") {
      const VALUE = new Set(verb === "approve" ? ["--comment", "--decision-id"] : ["--reason", "--mode", "--decision-id"]);
      const flags = {};
      for (let i = 2; i < args.length; i++) {
        const a = args[i];
        if (!VALUE.has(a)) usage(`unexpected argument "${a}" (workflow node ${verb} <instanceId> <nodeId> …)`);
        const v = args[++i];
        if (v === undefined || v.startsWith("--")) usage(`${a} needs a value`);
        setOnce(flags, a.slice(2), v, a);
      }
      if (verb === "reject" && flags.mode && !["rerun", "terminate"].includes(flags.mode)) {
        usage(`--mode wants rerun|terminate, got "${flags.mode}"`);
      }
      // A caller that must be able to retry safely after a timeout passes --decision-id; the
      // value is echoed in the response so it can be recorded and replayed verbatim.
      if (flags["decision-id"] !== undefined && !String(flags["decision-id"]).trim()) {
        usage("--decision-id must be non-empty");
      }
      const decisionId = flags["decision-id"] ?? `cli_${randomUUID()}`;
      const body = {
        decision: verb,
        decisionId,
        comment: String(flags.comment ?? flags.reason ?? ""),
        ...(verb === "reject" ? { mode: flags.mode ?? "rerun" } : {}),
      };
      const data = await postJSON(`${W}/instances/${q(id)}/nodes/${q(nodeId)}/decide`, body);
      out({
        success: true,
        data,
        meta: WORKFLOW_META(data, verb === "approve"
          ? "node passed; the instance continues automatically. Retry with the SAME --decision-id to get an idempotent answer; a new id on an already-decided node answers not_awaiting_gate"
          : (flags.mode === "terminate" ? "instance rejected and ended; all pending nodes skipped" : "reason fed back into this node; it re-runs within the same instance")),
      });
    } else usage(`unknown node verb: ${verb}`);
  } else usage(`unknown workflow group: ${group} (want template | instance | node)`);
} else if (cmd === "voice-hotwords") {
  const [verb, ...args] = rest;
  if (!verb) {
    process.stderr.write(`${VOICE_HOTWORDS_USAGE}\n`);
    process.exit(0);
  }
  if (!["list", "add", "remove", "set"].includes(verb)) {
    process.stderr.write(VOICE_HOTWORDS_USAGE);
    fail("bad_request", `unknown voice-hotwords verb: ${verb}`);
  }
  const { positional, flags } = parseVoiceHotwordsArgs(verb, args);
  if (verb === "list") {
    const params = new URLSearchParams();
    if (flags.session) params.set("sessionId", flags.session);
    if (flags.effective) params.set("effective", "1");
    const qs = params.toString();
    const data = await call(`/api/cockpit/voice-hotwords${qs ? `?${qs}` : ""}`);
    out({ success: true, data, meta: { schema_version: data?.schema_version ?? 1 } });
  } else {
    const words = await collectVoiceHotwords(positional, flags);
    if (!words.length) voiceHotwordsUsage("pass at least one hotword, --file <path>, or pipe words on stdin");
    // Read first: `fixed` is the CAS token the server compares against, so a concurrent
    // settings-page write is refused with code:conflict instead of being silently overwritten.
    const current = await call("/api/cockpit/voice-hotwords");
    const before = current.fixed ?? [];
    let next;
    if (verb === "set") {
      next = words;
    } else if (verb === "add") {
      const existing = new Set(before.map(hotwordKey));
      if (flags.replace) {
        const newKeys = new Set(words.map(hotwordKey));
        next = [...before.filter((w) => !newKeys.has(hotwordKey(w))), ...words];
      } else {
        next = [...before, ...words.filter((w) => !existing.has(hotwordKey(w)))];
      }
    } else { // remove by word (weight ignored)
      const kill = new Set(words.map(hotwordKey));
      next = before.filter((w) => !kill.has(hotwordKey(w)));
    }
    const written = await putJSON("/api/cockpit/voice-hotwords", {
      words: next,
      expected: before,
      ...(flags["dry-run"] ? { dry_run: true } : {}),
    });
    const after = written.after ?? next;
    const { added, removed } = hotwordDiff(before, after);
    // before -> after is the receipt a model reads; the server's `duplicates` is reported verbatim.
    process.stderr.write(`voice hotwords: ${JSON.stringify(before)} -> ${JSON.stringify(after)}\n`);
    out({
      success: true,
      data: { ...written, added, removed },
      meta: {
        schema_version: written?.schema_version ?? 1,
        ...(flags["dry-run"] ? { note: "dry run — nothing was written" } : {}),
      },
    });
  }
} else {
  process.stderr.write(USAGE);
  fail("bad_request", `unknown command: ${cmd}`);
}

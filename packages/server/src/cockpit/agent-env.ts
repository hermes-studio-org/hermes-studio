/**
 * The cockpit's identity, delivered to a **gateway-owned** session's tool children (#139).
 *
 * The problem this solves: `HERMES_STUDIO_COCKPIT_*` is handed to the agent over the env channel a
 * slot spawns with, so it reaches an in-process backend — but a gateway-owned session's *tool*
 * children are spawned by the gateway process, which never saw those variables. The Main Bot
 * preset's very first command (`"$HERMES_STUDIO_COCKPIT_BIN" session list`) therefore expanded to
 * `"" session list` and the agent concluded, correctly-looking but wrongly, that it was not in a
 * cockpit session at all.
 *
 * The fix is not more text: Hermes already has a per-session env channel for plugins
 * (`ctx.register_session_env`, `hermes_cli/plugins_session_env.py`) whose resolver runs **in the
 * gateway** at spawn time and whose values are scoped to the one session being spawned. So Studio
 * ships a one-file plugin that registers `STUDIO_COCKPIT_*` and resolves them from the identity
 * file it already publishes (#106). Verified end to end in a throwaway HERMES_HOME
 * (`scripts/qa/agent-env-plugin.mts`): the four variables land in the child env, the token survives
 * the credential scrub, and a session with no identity file gets nothing at all.
 *
 * Two things this deliberately does NOT do:
 *  - it never writes into the operator's `config.yaml` itself. Enabling goes through
 *    `hermes plugins enable`, the supported path, so the scan/consent policy stays where it is.
 *  - it never fails the boot. A home we cannot write leaves the cockpit where it was — the docs'
 *    `~/.hermes-studio/bin/hermes-studio` fallback still resolves, which is the pre-#139 state.
 *    That fallback covers the **CLI** channel only. The skill roots (#142) are registered by this
 *    plugin and by nothing else, so a home where the enable step never lands has no skill channel
 *    at all — `skill_view` answers "not found" and the CLI keeps working, which is how a shipped
 *    feature goes dark silently. #143 therefore makes the enable step converge (a backoff retry
 *    instead of one attempt) and reports the state on `/healthz`, rather than trusting a boot log
 *    line nobody reads.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const AGENT_ENV_PLUGIN_ID = "hermes-studio-cockpit";

/**
 * `HERMES_*` is core's namespace and `register_session_env` rejects it outright
 * (`plugins_session_env.py`: "session env names must be valid environment variable names outside
 * HERMES_*"), so the delivered names drop the prefix. The old names keep working everywhere else —
 * the CLI reads both, and the in-process env channel still emits both.
 */
export const AGENT_ENV_NAMES = [
  "STUDIO_COCKPIT_BIN",
  "STUDIO_COCKPIT_ENDPOINT",
  "STUDIO_COCKPIT_TOKEN",
  "STUDIO_COCKPIT_SESSION",
] as const;

/** Where #106 publishes a session's identity; the resolver reads exactly this. */
const IDENTITY_DIR = path.join(os.homedir(), ".hermes-studio", "cockpit");

const PLUGIN_PY = `"""Hermes Studio: hand a session's cockpit identity to its own tool children.

Registered through \`ctx.register_session_env\`, so Hermes resolves these names per session at
spawn time and nothing outside that session ever sees them. The values come from the identity file
Hermes Studio publishes at spawn/resume/turn start (#106) — no second credential store, and a
session whose file is gone simply gets nothing.
"""

import json
import os
import pathlib

NAMES = [
    "STUDIO_COCKPIT_BIN",
    "STUDIO_COCKPIT_ENDPOINT",
    "STUDIO_COCKPIT_TOKEN",
    "STUDIO_COCKPIT_SESSION",
]

FIELDS = {
    "STUDIO_COCKPIT_BIN": "bin",
    "STUDIO_COCKPIT_ENDPOINT": "endpoint",
    "STUDIO_COCKPIT_TOKEN": "token",
    "STUDIO_COCKPIT_SESSION": "session",
}


def _identity_dir() -> pathlib.Path:
    override = os.environ.get("HERMES_STUDIO_IDENTITY_DIR")
    return pathlib.Path(override) if override else pathlib.Path(
        os.path.expanduser("~/.hermes-studio/cockpit"))


def _resolve(session_id: str):
    # The resolver is called with HERMES_SESSION_ID, which on a gateway-owned turn is the TURN id,
    # not the session the identity file is named by. The ContextVars are authoritative here (we run
    # in the gateway, at spawn), so read the chat id from there and keep the argument as a fallback.
    chat = session_id
    try:
        from gateway.session_context import get_session_env
        chat = get_session_env("HERMES_SESSION_CHAT_ID") or session_id
    except Exception:
        pass
    if not chat:
        return {}
    file = _identity_dir() / f"{chat}.json"
    try:
        data = json.loads(file.read_text())
    except Exception:
        # No file, unreadable, half-written: contribute nothing rather than a wrong identity.
        return {}
    out = {}
    for name, field in FIELDS.items():
        value = data.get(field)
        out[name] = str(value) if value else None
    return out


def _resolve_skill_dirs(session_id: str):
    # Same session lookup as _resolve: the chat id identifies the identity file; a session without
    # one (not spawned by Studio) contributes no extra skill root.
    chat = session_id
    try:
        from gateway.session_context import get_session_env
        chat = get_session_env("HERMES_SESSION_CHAT_ID") or session_id
    except Exception:
        pass
    if not chat:
        return []
    file = _identity_dir() / f"{chat}.json"
    try:
        data = json.loads(file.read_text())
    except Exception:
        return []
    root = data.get("skills")
    if isinstance(root, str) and root and os.path.isdir(root):
        return [root]
    return []


def register(ctx) -> None:
    ctx.register_session_env(NAMES, _resolve)
    # Older Hermes builds have no session-skill hook; keep delivering the identity env there.
    if hasattr(ctx, "register_session_skill_dirs"):
        ctx.register_session_skill_dirs(_resolve_skill_dirs)
`;

const PLUGIN_YAML = `name: ${AGENT_ENV_PLUGIN_ID}
version: 1.1.0
description: "Hands a Hermes Studio session's cockpit identity and bundled skill root to its own session, so the agent can call the cockpit CLI and load the cockpit skill from a gateway-owned session."
author: "Hermes Studio"
`;

export interface AgentEnvPluginResult {
  /** the plugin tree is in place (written now, or already current) */
  present: boolean;
  /** we wrote at least one file this call */
  changed: boolean;
  /** the allow-list carries the plugin id — it already did, or we enabled it */
  enabled: boolean;
  /** we ran `hermes plugins enable` (false when it was already enabled) */
  enableAttempted: boolean;
  /** why nothing happened, when something did not */
  reason?: string;
}

function pluginDir(hermesHome: string): string {
  return path.join(hermesHome, "plugins", AGENT_ENV_PLUGIN_ID);
}

/** Write a file only when its content differs, so a restart never rewrites the operator's tree. */
function writeIfChanged(file: string, content: string): boolean {
  try {
    if (fs.readFileSync(file, "utf8") === content) return false;
  } catch { /* absent: write it */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o644 });
  return true;
}

/** Is the id in `plugins.enabled`? Read-only, best effort — a config we cannot parse reads as no. */
function isEnabledInConfig(hermesHome: string): boolean {
  try {
    const cfg = fs.readFileSync(path.join(hermesHome, "config.yaml"), "utf8");
    const section = cfg.match(/^plugins:[^\n]*\n((?:[ \t]+[^\n]*\n?)*)/m);
    if (!section) return false;
    const list = section[1].match(/^\s+enabled:\s*\n((?:\s+-[^\n]*\n?)*)/m);
    if (list) return new RegExp(`-\\s*["']?${AGENT_ENV_PLUGIN_ID}["']?\\s*$`, "m").test(list[1]);
    const inline = section[1].match(/^\s+enabled:\s*\[([^\]]*)\]/m);
    return Boolean(inline && inline[1].includes(AGENT_ENV_PLUGIN_ID));
  } catch {
    return false;
  }
}

/** #143: the failure reason has to survive long enough to diagnose. 「最后一行 + 120 字符」is
 *  exactly the wrong slice for a dependency-resolution failure — it lands inside a `hint:` fragment
 *  and the actual cause is gone, while the caller already holds thousands of characters. Keep the
 *  TAIL (that is where the cause sits) with a bound, so the log stays readable. */
const REASON_TAIL_CHARS = 600;
function tailOf(out: string, status: number | null): string {
  const t = out.trim();
  if (!t) return `exit ${status}`;
  return t.length <= REASON_TAIL_CHARS ? t : `…${t.slice(-REASON_TAIL_CHARS)}`;
}

/**
 * Hermes CLIs worth trying, best first.
 *
 * `hermes` on PATH is the obvious one and usually right, but it is not always the tree that is
 * actually running: on a box with an old checkout ahead of the live one on PATH, the PATH binary
 * imports a tree that no longer matches and dies before it can edit anything. The trial venv the
 * gateway runs from is the next thing to try. Every candidate is optional — the loop simply moves
 * on when one fails.
 */
function hermesBinCandidates(explicit?: string): string[] {
  const out: string[] = [];
  const push = (p?: string | null) => { if (p && !out.includes(p)) out.push(p); };
  push(explicit);
  push(process.env.HERMES_STUDIO_HERMES_BIN);
  const trials = path.join(os.homedir(), ".hermes-trials");
  try {
    const venvs = fs.readdirSync(trials)
      .map((d) => path.join(trials, d, "venv", "bin", "hermes"))
      .filter((p) => fs.existsSync(p))
      .sort();
    // newest trial first: that is the tree most likely to be the one running
    for (const p of [...venvs].reverse()) push(p);
  } catch { /* no trials dir: fine */ }
  push("hermes");
  return out;
}

/**
 * Put the plugin in `<hermes home>/plugins/` and make sure it is enabled.
 *
 * Idempotent and best effort by construction: every failure returns a reason instead of throwing,
 * because a cockpit that cannot install its own helper must still boot. Enabling shells out to the
 * Hermes CLI rather than editing `config.yaml` — that is the supported path, and it keeps the
 * install/consent policy (and the scan) in Hermes where it belongs.
 */
export function installAgentEnvPlugin(
  hermesHome: string,
  opts: { hermesBin?: string; candidates?: string[]; timeoutMs?: number } = {},
): AgentEnvPluginResult {
  const out: AgentEnvPluginResult = { present: false, changed: false, enabled: false, enableAttempted: false };
  if (!hermesHome) {
    out.reason = "no hermes home";
    return out;
  }
  try {
    const dir = pluginDir(hermesHome);
    const before = fs.existsSync(dir);
    // Both files, always: `a || b` would short-circuit and skip __init__.py whenever plugin.yaml was
    // the one that changed — i.e. exactly on a fresh install.
    const changedYaml = writeIfChanged(path.join(dir, "plugin.yaml"), PLUGIN_YAML);
    const changedInit = writeIfChanged(path.join(dir, "__init__.py"), PLUGIN_PY);
    out.changed = changedYaml || changedInit;
    out.present = fs.existsSync(path.join(dir, "__init__.py"));
    if (!out.present) {
      out.reason = `could not write ${dir}`;
      return out;
    }
    if (isEnabledInConfig(hermesHome)) {
      out.enabled = true;
      return out;
    }
    out.enableAttempted = true;
    const candidates = opts.candidates ?? hermesBinCandidates(opts.hermesBin);
    const failures: string[] = [];
    for (const bin of candidates) {
      const r = spawnSync(bin, ["plugins", "enable", AGENT_ENV_PLUGIN_ID], {
        encoding: "utf8",
        timeout: opts.timeoutMs ?? 20_000,
        env: { ...process.env, HERMES_HOME: hermesHome },
      });
      if (r.status === 0) {
        out.enabled = true;
        return out;
      }
      failures.push(`${bin}: ${tailOf(r.stderr || r.stdout || "", r.status)}`);
    }
    out.reason = `${before ? "already installed, " : ""}enable failed — ${failures.join(" | ")}`;
  } catch (e) {
    out.reason = e instanceof Error ? e.message : String(e);
  }
  return out;
}

/**
 * A cockpit CLI path that survives the install moving: `~/.hermes-studio/bin/hermes-studio`,
 * rewritten whenever the tree it points at changes.
 *
 * This is the FALLBACK, not the fix — with the plugin installed the agent gets `STUDIO_COCKPIT_BIN`
 * and never needs it. It exists so the documented command still resolves during the window between
 * installing the plugin and the gateway picking it up (a gateway restart), and on a box where the
 * enable step was never taken.
 */
export function ensureCliWrapper(cockpitBin: string): { written: boolean; reason?: string } {
  const target = path.join(os.homedir(), ".hermes-studio", "bin", "hermes-studio");
  const body = `#!/bin/sh
# Written by Hermes Studio at boot; points at the tree this install runs from. Do not edit —
# a restart rewrites it whenever the install moves. (#139)
exec "${process.execPath}" "${cockpitBin}" "$@"
`;
  try {
    // The idempotency read must not be what decides: a first install has no file, and letting that
    // ENOENT reach the catch below would skip the write entirely (it did, in the first QA run).
    let current: string | null = null;
    try {
      current = fs.readFileSync(target, "utf8");
    } catch { /* absent: that is the case we have to handle */ }
    if (current === body) return { written: false };
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body, { mode: 0o755 });
    fs.chmodSync(target, 0o755);
    return { written: true };
  } catch (e) {
    return { written: false, reason: e instanceof Error ? e.message : String(e) };
  }
}
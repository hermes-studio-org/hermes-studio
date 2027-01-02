import "../../shared/src/env-alias.mjs"; // env-alias: mirror legacy AGENTUS_* -> HERMES_STUDIO_*
// Hermes Studio server entry: HTTP (REST + static web build) + WebSocket relay.
// The browser never talks to CLI subprocesses directly (design.md §1).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import { WebSocketServer, WebSocket } from "ws";
import { Store, textOf } from "./store/store.js";
import { createLiveGrant, historyBriefOf, LiveError } from "./realtime.js";
import { routeForModel, routeForProviderModel, speechCatalog, type SpeechRoute } from "./speech/route.js";
import { createGatewayController } from "./gateway.js";
import { createAccountUsageService, ACCOUNT_USAGE_PROVIDERS, type AccountUsageTarget } from "./account-usage.js";
import { readIncidents, readJobs, readRuns, isCronVerb, runCronVerb, type CronTarget } from "./cron/jobs.js";
import { exportFilename, renderJson, renderMarkdown, type ExportSessionHeader } from "./store/export.js";
import { IMAGE_UNSUPPORTED, SURFACE_UNSUPPORTED, SessionManager, SessionUnavailable, briefOf, COCKPIT_BIN, MAIN_BOT_AGENTS_MD, MAIN_BOT_PRESET_DATE, MAIN_BOT_PRESET_VERSION } from "./acp/session-manager.js";
import { unifiedDiff } from "./cockpit/preset-diff.js";
import { describeAcpError, explainAcpError } from "./acp/errors.js";
import { dispatchSurface } from "./acp/surface.js";
import { WorkflowEngine } from "./workflow/engine.js";
import { createJudgeOps } from "./workflow/judge.js";
import { BACKENDS } from "./acp/backends.js";
import { HERMES_DEFAULT_HOME, classifyError, checkedHealth, coerceRow, inspectRow, planFor, rowWarnings, seedRows, startupCheck } from "./acp/registry.js";
import { ChangedOnDiskError, FsError, listDirs, readTextFile, statFile, writeTextFile } from "./fs.js";
import { skillsApi, skillContent, scopeForSession, SkillsError } from "./skills.js";
import {
  RECALL_WINDOW_DAYS, attachRecall, buildRecallIndex, clampDays, clampLimit, clampOffset, clampTz,
  fetchList, fetchOverview, resolveTarget,
} from "./memory/hindsight.js";
import { diskFileName, maxUploadBytes, parseMultipart, safeUploadName, uploadDir } from "./upload.js";
import { acquireInstanceLock, humanAge } from "./instance-lock.js";
import { repairMisTieredTitles } from "./title-repair.js";
import { sweepStaleIdentities } from "./cockpit/identity-file.js";
import { AGENT_ENV_PLUGIN_ID, ensureCliWrapper, installAgentEnvPlugin } from "./cockpit/agent-env.js";
import { createFrameGate } from "./ws-order.js";
import * as ide from "./ide/proxy.js";
import { terms } from "./term.js";
import { VoiceError, listVoiceModels, setHotwordSource, synthesize, transcribe, voiceCapabilities } from "./voice.js";
import { dictationContext, forgetCorrectedHotword, hotwordsFor, learnFromCorrection, normalizeFixedHotwords, vocabularyOf } from "./hotwords.js";
import { DashscopeTtsConnection, openDashscopeStream, summarizeForSpeech, summaryReasoningEffort } from "./dashscope.js";
import { bridgeTitle, buildBridgeEnvelope } from "./bridge.js";
import {
  SUMMARY_CHARS_RANGE, SUMMARY_MODEL_DEFAULT, SUMMARY_PROMPT_DEFAULT,
  SUMMARY_FULL_PROMPT_DEFAULT, SUMMARY_MAX_INPUT_CHARS, SUMMARY_THINKING_BUDGET,
  agentSettings, getSettings, initSettings, observerSettings, planHintSettings, publicSettings,
  saveAgent, saveCall, saveMic, saveObserver, savePrefs, saveProactivity, saveSettings, saveSummary, saveTheme, summarySettings,
  modelUsage,
} from "./settings.js";
import { ObserverHub } from "./observer/hub.js";
import { WatchService } from "./watch/service.js";
import { ObserverEngine, OBSERVER_STALL_DEFAULT_MS, OBSERVER_HARD_DEFAULT_MS, type ObserverInput, type ObserverRunner } from "./watch/observer.js";
import { PatrolObserverSessions, type PatrolObserverManager } from "./watch/patrol-observer.js";
import { GoalLedger } from "./watch/ledger.js";
import { WatchRuntime, type CronSync } from "./watch/runtime.js";
import {
  SPEAK_INTERVAL_MAX, allSessionSpeak, clearSessionSpeak, initSessionSpeak, resolveSpeak, setSessionSpeak,
} from "./session-speak.js";
import * as auth from "./auth.js";
import { NotifyCenter } from "./notify/center.js";
import type {
  BackendId, ClientCommand, PermissionDecision, PromptAttachment, ProactivitySettings, QuestionDecision, ServerEvent, SessionInfo, TopologyEdge, TopologyNode, TopologyView,
  WorkflowChatMessage, WorkflowDefView, WorkflowInstanceView, NodeRunStatus, InstanceStatus, JudgeVerdict,
} from "../../shared/src/index.js";
import {
  COCKPIT_ERRORS, COCKPIT_SCHEMA_VERSION, LIST_LIMIT_MAX, MESSAGES_TAIL_DEFAULT, MESSAGE_ROLES,
  capabilities, isMessageRole, listSessions, messagesTailMax, modelContextOf, parseSince, sendAllowed, sessionRow, tailMessages,
  type ListQuery,
} from "./cockpit/api.js";
import {
  NODE_STATUS_LABEL, INSTANCE_STATUS_LABEL, JUDGE_VERDICT_LABEL,
} from "../../shared/src/index.js";
import { isSessionStage, GOAL_CONTROL_ACTIONS } from "../../shared/src/index.js";
import { relayEchoKey, voiceTurnId } from "./live-echo.js";
import { wireSessions } from "./session-wire.js";
import { resolveBrand, setBrand, getBrand } from "./brand.js";

const PORT = Number(process.env.HERMES_STUDIO_PORT ?? 8788);

// Data + web build resolve against THIS FILE, not the shell's cwd: `scripts/start.sh`
// launches from the repo root while the dev server runs from packages/server, and a
// cwd-relative path would silently open a second database (the operator's slots would
// "disappear"). Both entry points must land on the same store.
const HERE = path.dirname(fileURLToPath(import.meta.url)); // …/packages/server/src
// WHERE STATE LIVES — sqlite, credentials.json, auth.token, settings.json.
//   1. `HERMES_STUDIO_DATA` when it is set. Every launcher and dev/QA instance pins it, so the
//      rules below can never move a running install's data out from under it.
//   2. `~/.agentus` once it holds something, or when there is no repo-side data yet.
//   3. the in-repo `<repo>/packages/server/.data`, if it exists and ~/.agentus does not —
//      an existing checkout keeps its sessions instead of silently starting empty (that
//      failure mode looks exactly like "all my sessions vanished"; the boot log says which
//      directory won and how to move).
// NOTHING may write inside node_modules: for an installed package
// `<pkg>/packages/server/.data` is deleted by the next `npm i -g hermes-studio`, taking the
// transcript and the login with it.
const NEW_DEFAULT_DATA_DIR = path.join(homedir(), ".hermes-studio");
const LEGACY_DEFAULT_DATA_DIR = path.join(homedir(), ".agentus");
const REPO_DATA_DIR = path.resolve(HERE, "../.data");
const hasData = (dir: string): boolean => {
  try { return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0; } catch { return false; }
};
// An empty HERMES_STUDIO_DATA counts as unset (a launcher that clears a variable writes
// `HERMES_STUDIO_DATA=`), otherwise it would resolve to the shell's cwd.
const ENV_DATA_DIR = process.env.HERMES_STUDIO_DATA?.trim() || null;
// ONE-TIME MIGRATION (Agentus -> Hermes Studio): an existing default-directory install keeps its
// sessions/credentials under ~/.agentus. The new default is ~/.hermes-studio. When the new one is
// absent and the legacy one holds data, rename the whole directory BEFORE resolving DATA_DIR so an
// upgrade keeps every session/login instead of silently starting empty. An explicit
// HERMES_STUDIO_DATA pin (launcher/launchd/dev) owns its own directory and is never migrated.
let migratedFromLegacy = false;
if (!ENV_DATA_DIR && !fs.existsSync(NEW_DEFAULT_DATA_DIR) && hasData(LEGACY_DEFAULT_DATA_DIR)) {
  try {
    // COPY, never move: the legacy ~/.agentus is the rollback path if the renamed build fails.
    fs.cpSync(LEGACY_DEFAULT_DATA_DIR, NEW_DEFAULT_DATA_DIR, { recursive: true, force: false });
    migratedFromLegacy = true;
  } catch (e) {
    console.error(`[hermes-studio] could not migrate ${LEGACY_DEFAULT_DATA_DIR} -> ${NEW_DEFAULT_DATA_DIR}:`, e);
  }
}
const DEFAULT_DATA_DIR = NEW_DEFAULT_DATA_DIR;
const DATA_DIR = ENV_DATA_DIR
  ?? (hasData(DEFAULT_DATA_DIR) || !hasData(REPO_DATA_DIR) ? DEFAULT_DATA_DIR : REPO_DATA_DIR);
const DATA_DIR_SOURCE = ENV_DATA_DIR
  ? "from HERMES_STUDIO_DATA"
  : DATA_DIR === REPO_DATA_DIR
    ? "in-repo packages/server/.data"
    : migratedFromLegacy ? "migrated from ~/.agentus" : hasData(DEFAULT_DATA_DIR) ? "existing ~/.hermes-studio" : "default ~/.hermes-studio (created on this boot)";

// ---- BRAND (display identity) ----------------------------------------------------------------
// The INSTANCE's own name (issue #19) grew into the white-label layer: one record read from
// HERMES_STUDIO_BRAND or <DATA_DIR>/brand.json, with HERMES_STUDIO_TITLE still a name shorthand.
// It is resolved ONCE, here, because <DATA_DIR>/brand.json is a source and DATA_DIR is a boot fact.
// Display only: HTML title, manifest, sw shell, icons, page chrome, notification and 401 wording.
// Nothing that a CLI, path, env var, header, cookie, db file or agent/skill id depends on is
// derived from it — the frozen list lives at the top of brand.ts. Unconfigured → isDefault, and
// every surface below serves the built files byte for byte as before.
const BRAND = resolveBrand({ dataDir: DATA_DIR, env: process.env });
setBrand(BRAND);
// WHICH CODE THIS PROCESS IS RUNNING — resolved once, at boot, on purpose.
//
// The live server has no watcher, so the only thing that decides "is this release live?" is what
// this process loaded. A promote used to compare the live tree's previous checkout with the new
// tip, which stops being true the moment anything moves the tree first (an earlier promote that
// died after checkout, a manual `git checkout`, a re-run): every later promote then saw a zero
// diff, printed "no server-side change" and left the old process serving — the release looked
// green while the code was a commit behind. This is that fact, from the process itself: promote
// asks the server what it booted, and restarts because the answer is not the target commit.
const BOOT_COMMIT = (() => {
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: path.resolve(HERE, "../.."), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch { return null; } // a published install has no .git — nothing to name
})();
// The RELEASE this code belongs to (root package.json). `commit` answers "which tree", this answers
// "which version", and the settings page needs the second one in words an operator recognises.
// Read once at boot: the tree can be moved under a running server, and a version that changes
// mid-flight would describe neither the code that booted nor the code on disk.
const STUDIO_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(HERE, "../../../package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : null;
  } catch { return null; }
})();
const WEB_DIST = process.env.HERMES_STUDIO_WEB_DIST ?? path.resolve(HERE, "../../web/dist");
// The Android companion artifact (/notify links to it, /hermes-studio-companion.apk streams it;
// the pre-rename path /agentus-companion.apk stays an alias so an old page or bookmark keeps
// working). The canonical NAME is `hermes-studio-companion.apk` — what scripts/build-apk.sh
// produces and what the notify panel advertises; a checkout that still holds the old
// `agentus-companion.apk` file is picked up too. Missing file is not fatal — the routes answer
// 404 and the panel says 尚未构建.
const APK_NAME = "hermes-studio-companion.apk";
const APK_LEGACY_NAME = "agentus-companion.apk";
const APK_FILE = process.env.HERMES_STUDIO_APK
  ?? [
    path.resolve(HERE, `../../../android/artifacts/${APK_NAME}`),
    path.resolve(HERE, `../../../android/artifacts/${APK_LEGACY_NAME}`),
    path.join(DATA_DIR, APK_NAME),
    path.join(DATA_DIR, APK_LEGACY_NAME),
  ].find((p) => fs.existsSync(p))
  ?? path.resolve(HERE, `../../../android/artifacts/${APK_NAME}`);
// The root CA this instance's HTTPS is signed by, served to logged-in operators so a phone can
// trust the tunnel's self-signed cert once instead of tapping through a warning forever. Same
// reasoning as the APK: an artifact you install on a device belongs behind the operator login, and
// a page that invites you to install a TRUST ANCHOR especially so. Public half only — `ca.key` is
// never read here, and the file this points at holds the certificate alone.
// Candidates: an explicit pin (a Caddy/safe-nat root lives outside any checkout), then the data
// dir for a self-contained install, then the Caddy default. Absent is not fatal: the card says so.
const CA_FILE = process.env.HERMES_STUDIO_CA_FILE
  ?? [
    path.join(DATA_DIR, "tls", "ca.pem"),
    path.join(homedir(), ".config", "caddy", "tls", "ca.pem"),
  ].find((p) => fs.existsSync(p))
  ?? path.join(DATA_DIR, "tls", "ca.pem");
// `hermes-studio --where` (bin/hermes-studio.mjs) asks the ONE place that decides these paths to say
// what it decided, then exits — before any listener, store or subprocess exists. Print and
// exit here rather than re-deriving the same rules in the CLI: "where is my data" must not
// have two answers.
if (process.env.HERMES_STUDIO_PRINT_PATHS) {
  const has = (p: string) => (fs.existsSync(p) ? "present" : "MISSING");
  console.log(`[hermes-studio] node          ${process.versions.node}`);
  console.log(`[hermes-studio] data dir      ${DATA_DIR}  (${DATA_DIR_SOURCE})`);
  console.log(`[hermes-studio] web bundle    ${WEB_DIST}  (${has(path.join(WEB_DIST, "index.html"))})`);
  console.log(`[hermes-studio] companion apk ${APK_FILE}  (${has(APK_FILE)})`);
  console.log(`[hermes-studio] http port     ${PORT}`);
  console.log(`[hermes-studio] brand         ${BRAND.name}  (${BRAND.source})`);
  console.log(`[hermes-studio] instance name ${BRAND.name}`);
  process.exit(0);
}

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 }); // 0700: credentials live here

// ---- one data directory, ONE server (incident 2026-10-22, incident-20261022-orphan-reclaim.md §7) ----
// Claimed BEFORE the store is opened and long before anything reclaims or listens. The reclaim below
// kills the agent processes this database remembers, so a second instance on the same data dir is not
// a "port conflict" — it is the destruction of a running cockpit. Refuse, and touch nothing.
// A dead owner (crash, SIGKILL, reboot) is replaced, so a stale claim never bricks an install.
const instanceLock = acquireInstanceLock(DATA_DIR, { port: PORT });
if (!instanceLock.ok) {
  const h = instanceLock.holder;
  console.error(`[hermes-studio] refusing to start: this data directory already has an owner`);
  console.error(`[hermes-studio]   data dir: ${DATA_DIR}  (${DATA_DIR_SOURCE})`);
  if (h) {
    console.error(`[hermes-studio]   owner:    pid ${h.pid}${h.port ? ` on port ${h.port}` : ""}, up ${humanAge(Date.now() - h.startedAt)}`);
  }
  console.error(`[hermes-studio]   reason:   ${instanceLock.why}`);
  console.error(`[hermes-studio]   two servers on one data dir reclaim each other's agents — stop that instance first,`);
  console.error(`[hermes-studio]   or give this one its own directory:  HERMES_STUDIO_DATA=/some/other/dir`);
  process.exit(1);
}
if (instanceLock.tookOver) {
  const prev = instanceLock.tookOver;
  console.log(
    `[hermes-studio] instance lock: took over ${DATA_DIR} from pid ${prev.pid}`
    + ` (gone or recycled; up ${humanAge(Date.now() - (prev.startedAt || Date.now()))})`,
  );
}

// ONE-TIME MIGRATION: COPY the sqlite file (and WAL/SHM/JOURNAL siblings) to the new name before
// the store opens. Idempotent — after the first boot the new names exist and nothing is recopied.
// COPY, never move: the legacy agentus.sqlite* stays as the rollback path.
for (const suffix of ["", "-wal", "-shm", "-journal"]) {
  const from = path.join(DATA_DIR, "agentus.sqlite" + suffix);
  const to = path.join(DATA_DIR, "hermes-studio.sqlite" + suffix);
  if (fs.existsSync(from) && !fs.existsSync(to)) {
    try { fs.copyFileSync(from, to); } catch (e) { console.error(`[hermes-studio] sqlite migration ${from} -> ${to}:`, e); }
  }
}
const store = new Store(path.join(DATA_DIR, "hermes-studio.sqlite"));

// 记忆页的「可能被召回过」索引：最近 7 天的 recall 行，60s 一次。扫 messages 表 ~60ms
// （173k 行、1.3k 条 note），比每次翻页都扫便宜；operator 很少在一分钟内翻很多页。
let recallCache: { at: number; index: Map<string, number> } | null = null;
function recallIndex(): Map<string, number> {
  const now = Date.now();
  if (recallCache && now - recallCache.at < 60_000) return recallCache.index;
  const notes = store.recentRecallNotes(now - RECALL_WINDOW_DAYS * 86_400_000, 800);
  const index = buildRecallIndex(notes);
  recallCache = { at: now, index };
  return index;
}
// M6: an existing cockpit must behave exactly as before, so the registry starts as a copy of
// the builtin (env-driven) rows and the operator edits from there. Seeding is one-shot: an
// empty registry means "first boot", a non-empty one means the operator owns those rows.
{
  const seeded = store.seedBackendsIfEmpty(seedRows());
  if (seeded) console.log(`[hermes-studio] backend registry seeded with ${seeded} row(s)`);
}

// Issue #105: rows whose name was LOCKED to a slice of the operator's own message get one shot at
// the model title the agent still holds, before any slot is resumed and can write the row back.
// One-time (its own `repairs` row), never touches a manual rename, never invents a name.
try {
  const rep = repairMisTieredTitles(store, { log: (line) => console.log(`[hermes-studio] ${line}`) });
  if (rep.checked) {
    console.log(
      `[hermes-studio] title repair: ${rep.checked} candidate(s) → ${rep.repaired} renamed,`
      + ` ${rep.refiled} re-filed, ${rep.skipped} left alone, ${rep.unreadable} unreadable`
      + (rep.complete ? "" : " (not recorded, will retry)"),
    );
  }
} catch (e) {
  console.warn(`[hermes-studio] title repair skipped: ${e instanceof Error ? e.message : e}`);
}
// #106: identity files are only valid while the slot that minted them is in the live map, so anything
// this process did not write is already worthless — a cheap sweep keeps a home from filling up with
// credentials that only ever answer 401.
sweepStaleIdentities();
/** #143: what `/healthz` reports about the skill channel. Written at boot and after every retry,
 *  so a health probe never re-reads the operator's config.yaml. */
let agentEnvHealth = "unknown";
function agentEnvLabel(plug: { present: boolean; enabled: boolean }): string {
  return plug.enabled ? "enabled" : plug.present ? "installed-not-enabled" : "absent";
}

/**
 * #143: enabling is idempotent and cheap once it has landed (the config read short-circuits), so
 * 「试一次就放弃」 was the wrong shape — a first attempt that hit a dependency resolver, an
 * unreachable package mirror or a launcher-managed refusal left the skill channel dead for the life
 * of the install, with no second chance and nothing but a boot log line to say so. Re-check on a
 * widening backoff until it lands. Every round logs, and `/healthz` reports the current state
 * whether or not it ever does.
 */
const AGENT_ENV_RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000];
function scheduleAgentEnvRetry(hermesHome: string, attempt: number): void {
  const delay = AGENT_ENV_RETRY_DELAYS_MS[attempt];
  if (delay === undefined) return; // ladder spent: /healthz keeps saying so from here on
  const timer = setTimeout(() => {
    let plug: ReturnType<typeof installAgentEnvPlugin>;
    try {
      plug = installAgentEnvPlugin(hermesHome);
    } catch (e) {
      console.warn(`[hermes-studio] #143 agent env retry ${attempt + 1} threw: ${e instanceof Error ? e.message : e}`);
      scheduleAgentEnvRetry(hermesHome, attempt + 1);
      return;
    }
    agentEnvHealth = agentEnvLabel(plug);
    if (plug.enabled) {
      console.log(`[hermes-studio] #143 agent env: enabled on retry ${attempt + 1} — 技能通道恢复`);
      return;
    }
    console.warn(`[hermes-studio] #143 agent env: still not enabled after retry ${attempt + 1}`
      + `${plug.reason ? ` (${plug.reason})` : ""}`);
    scheduleAgentEnvRetry(hermesHome, attempt + 1);
  }, delay);
  timer.unref(); // a pending retry must not be the reason the process stays up
}

// #139: the identity channel has to reach a gateway-owned session's TOOL children as well, and the
// only per-session channel that exists there is a Hermes plugin (`ctx.register_session_env`, whose
// resolver runs in the gateway at spawn). Install it and make sure it is enabled. Both steps are
// idempotent and best effort: a home we cannot write leaves the cockpit exactly where it was, and
// the documented `~/.hermes-studio/bin/hermes-studio` fallback still resolves — the pre-#139 state,
// not a failed boot. `HERMES_STUDIO_AGENT_ENV_PLUGIN=0` turns the whole thing off.
if ((process.env.HERMES_STUDIO_AGENT_ENV_PLUGIN ?? "1") !== "0") {
  try {
    const plug = installAgentEnvPlugin(HERMES_DEFAULT_HOME);
    const wrap = ensureCliWrapper(COCKPIT_BIN);
    console.log("[hermes-studio] #139 agent env: " + [
      plug.present ? (plug.changed ? "plugin installed" : "plugin current")
        : `plugin NOT installed${plug.reason ? ` (${plug.reason})` : ""}`,
      plug.enabled ? "enabled"
        : plug.enableAttempted ? `enable FAILED${plug.reason ? ` (${plug.reason})` : ""}` : "not enabled",
      wrap.written ? "cli wrapper written" : "cli wrapper current",
    ].join(", "));
    agentEnvHealth = agentEnvLabel(plug);
    // #143: two channels, and only ONE of them has a fallback. Saying 「走兜底」 without that
    // distinction is what made this read as "degraded but working" while the skill channel was in
    // fact completely dark — the CLI keeps answering, the skills simply do not exist.
    if (plug.present && !plug.enabled) {
      console.warn("[hermes-studio] #143: 插件已就位但没启用，两条通道要分开看 ——"
        + "① CLI 通道有兜底，会话里 \"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}\" 照样能跑；"
        + "② 技能通道没有兜底：技能根只由这个插件注册（#142），没启用就是彻底看不见，skill_view 会回 not found。"
        + ` remedy：在 launcher 外面跑 HERMES_HOME=${HERMES_DEFAULT_HOME} hermes plugins enable ${AGENT_ENV_PLUGIN_ID}，`
        + "然后重启 gateway。Studio 会按退避自动重试；当前状态见 /healthz 的 agentEnv。");
    }
    scheduleAgentEnvRetry(HERMES_DEFAULT_HOME, 0);
  } catch (e) {
    console.warn(`[hermes-studio] #139 agent env skipped: ${e instanceof Error ? e.message : e}`);
  }
}
// Boot sweep (M6.1): one cheap, side-effect-free pass (does the command resolve?) behind the
// first tick, so the list never opens with every row "unchecked". It deliberately does NOT
// spawn anything: a real check belongs to 探测 (kind=manual) and, for proof, to a session
// (kind=session). One bad row must not take the cockpit down, hence the per-row catch.
setTimeout(() => {
  for (const row of store.listBackends()) {
    try {
      store.recordBackendCheck(row.id, startupCheck(row));
    } catch (e) {
      console.warn(`[hermes-studio] startup check failed for ${row.id}: ${e instanceof Error ? e.message : e}`);
    }
  }
}, 1200);

// Auth key material next to the store: a restart must NOT log the operator out,
// and the machine token has to stay stable for scripts/CI.
const authStatus = auth.initAuth(DATA_DIR);

function clientIp(req: IncomingMessage): string {
  const fwd = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
  return fwd || req.socket.remoteAddress || "unknown";
}

/** Addresses the plan MCP tool will answer to. It has its own per-session token (see the route),
 *  so this is the second lock, not the only one: a token that leaked out of `ps` still has to be
 *  used from this machine. */
const LOOPBACK_IPS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]);

// ---- event fan-out to all WS clients + per-client replay tracking ----
const clients = new Map<string, { ws: WebSocket; lastSeen: Map<string, number> }>();

/** `~/x` and relative paths from the UI land on absolute ones, same as the picker. */
function expandUserPath(input: string): string {
  const raw = input.trim();
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return path.join(homedir(), raw.slice(2));
  return path.resolve(raw);
}

/** The directory a slot's panels (files, terminal) start from: the workspace the
 *  operator picked, falling back to the cwd the slot was spawned in. */
function sessionRoot(sessionId: string): { path: string; workspace: string | null } | null {
  const live = mgr.list().find((s) => s.id === sessionId);
  const row = live ?? store.getSession(sessionId);
  if (!row) return null;
  return { path: row.workspace || row.cwd, workspace: row.workspace ?? null };
}

/** `/api/fs/*` resolves a relative path against the session workspace (or explicit base),
 *  never the Studio server's own cwd. Unknown sessions are a typed bad_path, not a silent miss. */
function fsBaseFrom(sessionId: string | null | undefined, base: string | null | undefined): string | null {
  const rawBase = String(base ?? "").trim();
  if (rawBase) {
    if (rawBase === "~") return homedir();
    if (rawBase.startsWith("~/")) return path.resolve(path.join(homedir(), rawBase.slice(2)));
    if (!path.isAbsolute(rawBase)) throw new FsError(`base must be an absolute path or ~: ${rawBase}`, "bad_path");
    return path.resolve(rawBase);
  }
  if (sessionId) {
    const root = sessionRoot(sessionId);
    if (!root) throw new FsError(`unknown session: ${sessionId}`, "bad_path");
    return root.path;
  }
  return null;
}

/** v0.61.0 Watch Runtime (Sensors/Patrol/Wake). Declared before emit so the event stream can feed
 *  the deterministic Sensor; assigned after the WatchService/ObserverEngine are constructed. */
const runtimeRef: { current: WatchRuntime | null } = { current: null };

function emit(evt: ServerEvent): void {
  // Older builds below get the plain fan-out. The hub reads the SAME frames the page reads, and may
  // emit a `speak` of its own — which lands back here one level deep and is then broadcast normally.
  if (evt.t !== "speak") { hub?.onEvent(evt); runtimeRef.current?.onServerEvent(evt); }
  const wire = JSON.stringify(evt);
  for (const { ws } of clients.values()) {
    if (ws.readyState === WebSocket.OPEN) ws.send(wire);
  }
  // The same event stream that feeds the browser feeds the notify channel: turn-start/end,
  // permission requests and errors become activities. One source of truth, no second
  // observation path that could drift from what the operator sees.
  notify.observe(evt);
}

/** 同一目标的转交串行执行（按 targetId 排队）。见 /api/bridge 里的说明。 */
const bridgeDeliveries = new Map<string, Promise<unknown>>();

// The data dir and this run's instance id travel into the manager: they are what lets a reclaim tell
// "an agent of THIS directory from a previous run" from "some pid the database still remembers".
const mgr = new SessionManager(store, emit, {
  dataDir: DATA_DIR,
  instanceId: instanceLock.holder.instanceId,
});

/** 工作播报 (issue #16). Constructed AFTER the manager so it can spawn observers through it, and
 *  wired into `emit` above through this mutable handle — the hub itself is not in the broadcast
 *  path, it only OBSERVES the same event stream the browser sees (one source of truth). */
let hub: ObserverHub | null = null;

/** The session list every client stays current with: the rows PLUS what is already waiting for
 *  an answer. Pending approvals are STATE, not just an event — a page that connects or refreshes
 *  after the request was raised still has to be able to show it.
 *
 *  Three buckets, because the rail has three answers to 「这个会话在哪」 and one field cannot carry
 *  them: `sessions` = live (a process is attached), `cold` = on disk with no process and NOT
 *  archived (they belong in 工作空间 too — a crashed slot must not look archived), `archived` = the
 *  operator put it away. Each row also carries `cold`/`archivedAt`, so a client never has to infer
 *  state from which list a row arrived in (that inference is exactly what merged 已归档 with 死了). */
const sessionsEvent = (): ServerEvent => ({
  t: "sessions",
  sessions: mgr.list(),
  cold: wireSessions(mgr.scopeCold()),
  archived: wireSessions(mgr.archived()),
  pending: mgr.pendingPermissions(),
  questions: mgr.pendingQuestions(),
  // Background snapshots (issue #22) ride this frame for the same reason pending approvals do: they are
  // STATE, and a page that connects or refreshes after the agent last spoke still has to be current.
  background: mgr.backgroundSnapshots(),
  // Structured compaction statuses (issue #179) are STATE too: a page that refreshes mid-wait must
  // still show the one status that is current instead of an empty history.
  compactions: mgr.compactionSnapshots(),
  // Native Hermes goal snapshots (issue #186) are STATE too: a refresh or reconnect gets the
  // one current goal (or its explicit null) without waiting for another owner event.
  goals: mgr.goalSnapshots(),
});

const TOPO_WINDOW_DEFAULT = 3 * 86400_000;

/**
 * 会话拓扑（面板的数据面）：窗口内的会话 + 它们之间的关系。
 *
 * 三个刻意的取舍：
 *
 *  · **关系只来自库里那张 `edges` 表**，而 edges 只由真实投递与 `cockpit create` 写入 —— 不按
 *    「时间相近」「同目录」「标题像」推父子。图上一条线就是一个事实。
 *  · **窗口按「最后一次动静」**（`lastAt`），不是创建时间：一个 5 天前开、今天还在用的会话必须
 *    留在 3 天窗里，否则面板会在它最活跃的时候把它藏掉。
 *  · **`system` 会话不出现**（工作播报的观察员是驾驶舱自己的，不是操作者的活），和 rail 一致。
 */
function topologyView(since: number, includeArchived: boolean): TopologyView {
  const rows: SessionInfo[] = includeArchived
    ? [...mgr.list(), ...mgr.cold(), ...mgr.archived()]
    : [...mgr.list(), ...mgr.cold()];
  const nodes: TopologyNode[] = [];
  const seen = new Set<string>();
  const waitingOn = new Map<string, string[]>();
  // 「谁在等我」：dispatched 是 live-only 的（内存登记），反过来正好是节点上的 ↑ 箭头。
  for (const s of mgr.list()) {
    for (const target of s.dispatched ?? []) {
      waitingOn.set(target, [...(waitingOn.get(target) ?? []), s.id]);
    }
  }
  for (const s of rows) {
    if (s.system || seen.has(s.id)) continue;
    seen.add(s.id);
    const lastAt = s.lastAt ?? s.createdAt;
    if (lastAt < since) continue;
    const plan = store.getPlan(s.id);
    const done = plan ? plan.items.filter((i) => i.status === "completed").length : 0;
    nodes.push({
      id: s.id,
      title: s.title,
      backend: s.backend,
      workspace: s.workspace || s.cwd,
      role: s.role === "main" ? "main" : null,
      status: s.status,
      cold: Boolean(s.cold),
      archived: Boolean(s.archivedAt),
      lastAt,
      createdAt: s.createdAt,
      plan: plan && plan.items.length ? { done, total: plan.items.length } : null,
      ...(waitingOn.has(s.id) ? { waitingOn: waitingOn.get(s.id) } : {}),
      ...(s.dispatched?.length ? { dispatched: s.dispatched } : {}),
    });
  }
  const ids = new Set(nodes.map((n) => n.id));
  const edges: TopologyEdge[] = store
    .listEdges(since)
    .filter((e) => ids.has(e.origin) && ids.has(e.target))
    .map((e) => ({
      from: e.origin,
      to: e.target,
      kind: e.kind,
      n: e.n,
      firstAt: e.firstAt,
      lastAt: e.lastAt,
      // 「此刻还在跑」只认内存里那批登记：这是唯一不会被陈旧数据骗的来源。
      ...(nodes.some((n) => n.id === e.origin && n.dispatched?.includes(e.target)) ? { live: true } : {}),
    }));
  return { since, nodes, edges };
}

// 工作播报 (issue #16): one long-lived observer per watched session, in its own scratch home under
// `~/.hermes/agentus/observers/<sid>` — never the observed session's cwd (an observer that can write
// into the project is an observer that changes what it is watching, and the rail groups by cwd: the
// ghost row next to the real one is issue #13 all over again).
hub = new ObserverHub({
  home: path.join(homedir(), ".hermes", "hermes-studio"),
  settings: observerSettings,
  // 工作播报 is the operator's third speaker position; in the other two the cockpit says nothing, so
  // no observer is spawned and no tokens are spent.
  //
  // Per SESSION since #68: the horn belongs to the conversation it was switched on in, and the
  // global `prefs.speakMode` is only the DEFAULT for sessions that were never given their own value.
  // Resolved in one place (`resolveSpeak`) so the horn, the hub and the diagnostic endpoint can
  // never disagree about what a session is set to.
  speakOf: (id) => resolveSpeak(id, {
    mode: getSettings().prefs.speakMode,
    intervalSec: getSettings().observer.intervalSec,
  }),
  createSession: async (backend, cwd, title) => (await mgr.create(backend, cwd, title, { system: true })).id,
  prompt: (id, text) => mgr.prompt(id, text, []).then(() => undefined),
  waitReady: (id, ms) => mgr.awaitReady(id, ms).then(() => undefined),
  titleOf: (id) => store.getSession(id)?.title ?? null,
  backendOf: (id) => store.getSession(id)?.backend ?? null,
  planTitleOf: (id) => store.getPlan(id)?.title?.trim() || null,
  // Read-only is a SECOND line of defence behind the scratch directory: a runtime that offers a
  // read-only (or plan) mode should not be able to accept a write from an observer at all. Modes
  // arrive with the handshake, so this is a bounded poll; if the backend offers nothing matching,
  // the observer simply runs in its default mode — inside a directory that holds nothing.
  preferReadonly: (id) => {
    const started = Date.now();
    const pick = (): void => {
      const modes = mgr.modesOf(id);
      const options = modes?.availableModes ?? [];
      if (!options.length && Date.now() - started < 20_000) {
        setTimeout(pick, 500).unref?.();
        return;
      }
      const wanted = options.find((m) => /read[-_ ]?only|readonly|plan/i.test(m.id) || /只读|规划/.test(m.name));
      if (wanted) {
        void mgr.setMode(id, wanted.id).catch((e: unknown) =>
          console.warn(`[hermes-studio] observer ${id}: could not switch to the read-only mode "${wanted.id}": ${String((e as Error)?.message ?? e)}`),
        );
        return;
      }
      // Say it out loud when the fallback does not exist (#76 E). A silent promise is worse than no
      // promise: the observer then runs in whatever mode the runtime defaults to — on an ACP backend
      // that is `accept_edits` with the full tool set — and 「只读兜底」 reads as done in the code
      // while being a no-op in production.
      console.warn(
        `[hermes-studio] observer ${id}: this runtime offers no read-only/plan mode ` +
        `(${options.map((m) => m.id).join(", ") || "none advertised"}); the observer keeps its default mode. ` +
        "Its only containment is the scratch directory it runs in.",
      );
    };
    pick();
  },
  // 工作播报 的作用域与生命周期 (issues #23/#24, 2026-10-18).
  // `watching` is the SAME presence the notification rules use: 「他在看哪个会话」 has one answer in
  // this process, and a second, quieter definition of it is how a feature starts talking about the
  // wrong session. `notify` is a `const` declared below — this closure only ever runs from an event
  // handler, never during construction.
  watching: (id) => notify.operatorWatching(id),
  // 播报的「他在看这个会话」是另一件事 (issue #69 §5): broadcasting exists so he can look AWAY, so it
  // asks only whether this is the session he is on, not whether he touched the keyboard recently.
  onSession: (id) => notify.operatorOnSession(id),
  // The reaped-observer fix: a `system` session the idle reaper took no longer accepts prompts, and
  // trusting its id forever is what made the brief say 「播报失败：no such session」 until a restart.
  // `hasSession` (not `list()`) on purpose: `list()` is the RAIL's view and excludes system sessions,
  // so asking it about an observer answers 「no」 every single time — which would re-spawn a fresh
  // observer on every turn and throw away the context continuity the whole design is for.
  alive: (id) => mgr.hasSession(id),
  // 切走即关 / 关掉收听即关: closing the PROCESS is the point — an idle observer is a whole ACP
  // runtime, and the reaper's five minutes are five minutes of paying for nothing.
  disposeSession: (id) => mgr.closeSession(id),
  emit,
});

// ---- notify channel (docs/android-notify-contract.md) ----------------------------
// Owns pairing, the device websocket, the activity lifecycle and the button callbacks.
// It holds no agent logic: what an event MEANS is decided in notify/center.ts §ACP mapping,
// and everything it sends goes through one wire format.
const notify = new NotifyCenter({
  dataDir: DATA_DIR,
  log: (line: string) => console.log(line),
  sessionTitle: (id: string) => mgr.list().find((s) => s.id === id)?.title ?? store.getSession(id)?.title ?? null,
  // The completion card's task line (#11). Read straight from the plan OBJECT — the same row the
  // card renders — so the notification and the screen can never disagree about what finished.
  sessionPlan: (id: string) => store.getPlan(id),
  // Operator credential = whatever already unlocks the cockpit (session cookie or machine token).
  operator: (req, url) => Boolean(auth.authenticate(req.headers, url)),
  // The companion artifact, so the phone panel in 设置 can show its size without a second request.
  apkPath: APK_FILE,
  // The page reporting which session it is showing is also the idle reaper's clock: opening a slot
  // (and staying in it) counts as USED, so switching away gives it a full threshold instead of
  // reaping it on the next tick because its last MESSAGE was days ago.
  // ...and it is also the 工作播报 scope switch (issue #23): the observer follows the session on
  // screen, and the previous one is CLOSED rather than left warming. Two consumers, one fact.
  onFocus: (sessionId: string) => {
    mgr.touch(sessionId);
    hub?.focusChanged(sessionId);
  },
  // Username+password pairing: the phone types the same login the browser uses. The check and
  // its rate limit stay here, in auth.ts, so a phone cannot have a laxer door than the UI.
  credentials: (username, password, ip) => {
    const gate = auth.loginAllowed(ip);
    if (!gate.allowed) {
      return { ok: false, reason: `too many attempts, retry in ${Math.ceil(gate.retryAfterMs / 1000)}s` };
    }
    if (!auth.verifyCredentials(username, password)) {
      auth.recordLoginFailure(ip);
      return { ok: false, reason: "wrong username or password" };
    }
    auth.recordLoginSuccess(ip);
    return { ok: true };
  },
});

// The beat starts here, and not at construction: `tick()` reads `notify`'s presence, and a timer
// started before that `const` exists would be the one thing in this file able to throw a TDZ error
// at runtime. 15s is finer than the smallest beat the menu offers (1 minute).
hub?.start();

// ---- Agent工作流 2.0 引擎 ---------------------------------------------------------------
// 节点会话是隐藏会话（system:true），不进 rail；产出从会话消息里读；续聊即再 prompt 一轮。
const workflowDb = new DatabaseSync(path.join(DATA_DIR, "workflow.sqlite"));
// 把一条 store 消息映射成节点详情「执行过程回放」用的一条消息：user/agent 正文、工具调用、
// 思考、状态行都保留，前端按 kind 分别渲染（像会话页一样从初始指令看到结束）。
const wfToolDetail = (p: Record<string, unknown>): string => {
  const raw = p.rawOutput;
  if (typeof raw === "string" && raw.trim()) return raw.slice(0, 1500);
  if (raw && typeof raw === "object") { try { return JSON.stringify(raw, null, 1).slice(0, 1500); } catch { /* fall through */ } }
  const items = p.content;
  if (Array.isArray(items)) {
    const parts: string[] = [];
    for (const it of items as Record<string, unknown>[]) {
      const c = it?.content as { type?: string; text?: string } | undefined;
      if (String(it?.type ?? "") === "content" && c?.type === "text" && c.text) parts.push(String(c.text));
      else if (typeof (it as { output?: string }).output === "string") parts.push(String((it as { output: string }).output));
    }
    if (parts.length) return parts.join("\n").slice(0, 1500);
  }
  return "";
};
const wfChatMsg = (m: { kind: string; payload: unknown; createdAt: number; toolCallId?: string }): WorkflowChatMessage => {
  const p = (m.payload ?? {}) as Record<string, unknown>;
  const at = m.createdAt;
  if (m.kind === "user") return { role: "user", kind: "user", text: textOf(m.payload), at };
  if (m.kind === "agent") return { role: "agent", kind: "agent", text: textOf(m.payload), at };
  if (m.kind === "thought") return { role: "agent", kind: "thought", text: textOf(m.payload), at };
  if (m.kind === "tool") return {
    role: "agent", kind: "tool", at,
    title: String(p.title ?? "tool call"), status: String(p.status ?? ""),
    detail: wfToolDetail(p), text: String(p.title ?? "tool call"),
  };
  if (m.kind === "note") return { role: "agent", kind: "note", at, title: String(p.category ?? "note"), text: String(p.text ?? "") };
  if (m.kind === "plan") return { role: "agent", kind: "plan", at, text: textOf(m.payload) || String(p.explanation ?? "") };
  if (m.kind === "meta" || m.kind === "approval" || m.kind === "project-skills" || m.kind === "turn-usage") {
    return { role: "agent", kind: "other", at, text: String(p.text ?? "") };
  }
  return { role: "agent", kind: "other", at, text: textOf(m.payload) || String(p.text ?? "") };
};
/** 设置页「重启 gateway」：控制器在进程内保持 30s 节流与 CLI 探测缓存。 */
const gateway = createGatewayController();

const workflow = new WorkflowEngine(workflowDb, emit, {
  createHidden: async (backend, title, cwd) => mgr.create(backend as never, cwd, title, { system: true }),
  awaitReady: async (id) => { await mgr.awaitReady(id); },
  wake: async (id) => {
    // 冷会话（服务重启后）先 resume；live 的 #need 会直接给出，awaitReady 即可。
    await mgr.resume(id, { takeover: true });
    await mgr.awaitReady(id);
  },
  prompt: async (id, text, attachments) => mgr.prompt(id, text, attachments ?? []),
  applySetup: async (id, setup) => {
    // 新建会话后应用发起时选的模型/模式/思考深度；单项失败不影响流程。
    for (const pick of setup) {
      try {
        if (pick.kind === "model") await mgr.setModel(id, pick.value, { fromReplay: true });
        else if (pick.kind === "mode") await mgr.setMode(id, pick.value);
        else if (pick.kind === "config" && pick.id) await mgr.setConfig(id, pick.id, pick.value);
      } catch (e) {
        console.warn(`[hermes-studio] workflow setup ${pick.kind} failed: ${String((e as Error)?.message ?? e)}`);
      }
    }
  },
  lastSeq: (id) => store.messagesTail(id, 1).messages[0]?.seq ?? 0,
  finalAgentText: (id, afterSeq) => {
    // 按 kind 直查本轮最新 agent 正文，不受 messagesAfter 行数上限截断（审查 A-H2）。
    // 取最近若干条 agent 里 seq 仍大于 afterSeq 的最后一条（即本节点回合的收尾正文）。
    const rows = store.messagesLastKinds(id, ["agent"], 8);
    const mine = rows.filter((m) => m.seq > afterSeq);
    return mine.length ? textOf(mine[mine.length - 1].payload) : "";
  },
  chatSince: (id, afterSeq) => {
    // messagesAfter(id,0) 只给最早 500 条；这里只取本轮 seq 之后的窗口，天然避开历史截断。
    const rows = store.messagesAfter(id, afterSeq, 400);
    return {
      // 全量 kinds 都进回放；只有 user/agent 会被引擎挑成节点产出（见 isAgentText）。
      messages: rows.map(wfChatMsg),
      lastSeq: rows.reduce((mx, m) => Math.max(mx, m.seq), afterSeq),
    };
  },
  close: async (id) => { await mgr.closeSession(id); },
  // 隐藏会话被 mgr.list()（只列非 system）过滤，live 分支对它们恒空；用 fullInfo 直读（含 system + 冷会话），
  // 再退回 store 行。会话标题由 #autoTitleFrom / agent 的 session_info_update 写入并落库。
  sessionTitle: (id) => mgr.fullInfo(id)?.title || store.getSession(id)?.title || "",
}, createJudgeOps({ home: HERMES_DEFAULT_HOME }));
workflow.recover(); // in-flight 实例标 failed，可人工续跑；必须在 notify 初始化之后（emit 会 observe）。
console.log("[hermes-studio] workflow 2.0 engine ready · " + workflow.listDefs().length + " templates");

// ---- Activity / watches (issue #157) ---------------------------------------------------------
// Watches are STATE objects fed by external watcher/cron ticks (`POST /api/watches/:id/events`).
// This service never wakes an agent and never schedules a watcher: its only timer is housekeeping
// (folding progress digests, releasing deliveries held by quiet hours/snooze, due reminders).
let observerEngine: ObserverEngine | null = null;
// v0.62.0: patrol observers are warm, hidden forks of the watched session; non-fork backends (and
// non-patrol reactive looks) use the fresh scratch observer path inside the same runner.
const patrolSessions = new PatrolObserverSessions({
  store,
  sessions: mgr as unknown as PatrolObserverManager,
  observerBackend: () => (process.env.HERMES_STUDIO_WATCH_OBSERVER_BACKEND || "hermes") as BackendId,
  scratchRoot: () => path.join(DATA_DIR, "watch-observer"),
  readApiHint,
  log: (line) => console.log(line),
});
const watchService = new WatchService({
  store,
  emit,
  observerNotify: (id, _w, kind, summary) => { observerEngine?.notify(id, kind, summary); },
  runtimeAvailable: () => process.env.HERMES_STUDIO_WATCH_RUNTIME !== "0",
  observerAvailable: () => process.env.HERMES_STUDIO_WATCH_OBSERVER !== "0" && process.env.HERMES_STUDIO_WATCH_OBSERVER_BACKEND !== "none",
  onAttention: (watch, attention) => { runtimeRef.current?.onAttention(watch, attention); },
  onTerminal: (watch) => { runtimeRef.current?.onTerminal(watch); },
  onWatchEnded: (watch) => {
    // Terminal/stopped/finished: release the watch's hidden observer fork (pause keeps it warm).
    void patrolSessions.release(watch.id).catch((e: unknown) => console.log(`[watch-observer] release failed: ${String((e as Error)?.message ?? e)}`));
  },
  onWatchChanged: (watch, kind) => { runtimeRef.current?.onWatchChanged(watch, kind); },
  getObserverView: () => observerEngine?.stateView(),
  getProactivity: () => getSettings().proactivity,
  isSessionBusy: (sid) => { try { return Boolean(sid && mgr.isBusy(sid)); } catch { return false; } },
  isWatching: (sid) => notify.operatorWatching(sid),
  inCall: () => Boolean(notify.callLiveSession()),
  publishNotice: (n) => {
    const urgent = n.kind === "watch_attention" || n.kind === "watch_terminal";
    notify.publishWatch(
      {
        schema: 1, op: "upsert", activityId: n.activityId, revision: 1,
        kind: n.kind, priority: urgent ? "high" : "default", ongoing: false,
        title: n.title, body: n.body,
        open: { url: "/?view=activity", prefer: "app" },
      },
      {
        op: "upsert", noticeId: n.activityId, title: n.title, body: n.body,
        open: "/?view=activity", sticky: n.kind === "watch_attention",
      },
      n.kind,
    );
  },
  dismissNotice: (activityId) => notify.dismissWatch(activityId),
  log: (line: string) => console.log(line),
});
watchService.start();

// ---- Watch observer (issue #157 §7.3 #13-14): isolated system session, structured verdict ----
// Patrol runs as a real read-only agent session with real read tools; the read-only API token file
// is copied to a stable 0600 path the prompt can point at (no credential is ever put in prompt text).
const patrolReadOnlyFile = path.join(DATA_DIR, "watch-patrol", "readonly.token");
function ensurePatrolTokenFile(): string | null {
  try {
    const st = auth.status();
    let value = "";
    if (st.readOnlyTokenFile && fs.existsSync(st.readOnlyTokenFile)) value = fs.readFileSync(st.readOnlyTokenFile, "utf8").trim();
    else if (process.env.HERMES_STUDIO_READONLY_TOKEN) value = process.env.HERMES_STUDIO_READONLY_TOKEN.trim();
    if (!value) return null;
    fs.mkdirSync(path.dirname(patrolReadOnlyFile), { recursive: true });
    fs.writeFileSync(patrolReadOnlyFile, `${value}\n`, { mode: 0o600 });
    try { fs.chmodSync(patrolReadOnlyFile, 0o600); } catch { /* best effort */ }
    return patrolReadOnlyFile;
  } catch { return null; }
}
function readApiHint(): string {
  const tokenPath = ensurePatrolTokenFile();
  const base = `http://127.0.0.1:${PORT}`;
  return tokenPath
    ? `read token file ${tokenPath} (0600, 只读). Read-only API examples (all mutations with this token return 403): TOK=$(cat ${tokenPath}); curl --noproxy '*' -s -H "Authorization: Bearer $TOK" ${base}/api/watches ; ${base}/api/watches/<watchId> ; ${base}/api/sessions/<id>/messages ; ${base}/api/cron . Use these real read tools (files/logs/git + the read-only API) to judge whether there is genuine progress vs a bare heartbeat.`
    : `read-only token is configured via environment; use it with Authorization: Bearer against ${base}/api/watches, /api/sessions/<id>/messages, /api/cron. All writes with it return 403.`;
}
// Enabled by default OFF unless HERMES_STUDIO_WATCH_OBSERVER=1 or toggled via /api/observer.
const observerRunner: ObserverRunner = (input, opts) => patrolSessions.run(input, opts);
const observerEnabled = (): boolean => {
  if (process.env.HERMES_STUDIO_WATCH_OBSERVER === "1") return true;
  return Number(store.getObserverState().budget.enabled ?? 0) === 1;
};
const observerEnvMs = (name: string): number | undefined => {
  const raw = process.env[name];
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
const observerStallMs = observerEnvMs("HERMES_STUDIO_WATCH_OBSERVER_STALL_MS");
const observerHardMs = observerEnvMs("HERMES_STUDIO_WATCH_OBSERVER_HARD_MS");
for (const legacyEnv of ["HERMES_STUDIO_WATCH_OBSERVER_TIMEOUT_MS", "HERMES_STUDIO_WATCH_OBSERVER_COLD_START_MS"]) {
  if (process.env[legacyEnv]) {
    console.log(`[watch] ${legacyEnv} is deprecated since v0.62.4 and ignored: patrol looks no longer have 15s/45s wall-clock timeouts; use HERMES_STUDIO_WATCH_OBSERVER_STALL_MS and HERMES_STUDIO_WATCH_OBSERVER_HARD_MS`);
  }
}
observerEngine = new ObserverEngine({
  store,
  runner: observerRunner,
  enabled: observerEnabled,
  patrolEnabled: () => process.env.HERMES_STUDIO_WATCH_OBSERVER !== "0" && process.env.HERMES_STUDIO_WATCH_OBSERVER_BACKEND !== "none",
  // v0.62.4: no short cold/warm wall-clock timeout. The observer runs tools until it emits a
  // verdict; a no-progress watchdog kills a stuck busy observer and a wide hard cap bounds hangs.
  stallMs: observerStallMs ?? OBSERVER_STALL_DEFAULT_MS,
  hardMs: observerHardMs ?? OBSERVER_HARD_DEFAULT_MS,
  log: (line) => console.log(line),
  onVerdict: (watchId, verdict) => {
    if (verdict.verdict === "quiet") return;
    watchService.emitEvent(watchId, {
      kind: verdict.verdict,
      summary: verdict.summary,
      sourceKey: `observer:${randomUUID().slice(0, 12)}`,
      fingerprint: verdict.verdict === "attention" ? `observer:${verdict.summary.slice(0, 24)}` : undefined,
    });
  },
});
const goalLedger = new GoalLedger({ store });

// ---- Watch Runtime v2: deterministic Sensor + scheduled Patrol + durable WakeDispatcher --------
// WatchService still owns routing/outbox/quiet hours; this owns timing/execution and never bypasses
// the service's single voice.
runtimeRef.current = new WatchRuntime({
  store,
  service: watchService,
  observer: observerEngine,
  sessions: {
    list: () => mgr.list(),
    isBusy: (id) => { try { return mgr.isBusy(id); } catch { return false; } },
    resume: (id, opts) => mgr.resume(id, opts as never) as Promise<unknown>,
    awaitReady: (id, ms) => mgr.awaitReady(id, ms) as Promise<unknown>,
    prompt: (id, text, attachments, opts) => mgr.prompt(id, text, attachments as never, opts as never) as Promise<unknown>,
    pendingPermissions: () => mgr.pendingPermissions(),
    backgroundSnapshots: () => mgr.backgroundSnapshots(),
  },
  observerAvailable: () => process.env.HERMES_STUDIO_WATCH_OBSERVER !== "0" && process.env.HERMES_STUDIO_WATCH_OBSERVER_BACKEND !== "none",
  runtimeEnabled: () => process.env.HERMES_STUDIO_WATCH_RUNTIME !== "0",
  readApiHint,
  pollCron: (): CronSync | null => {
    const t = cronTargetOf(new URL("/api/cron", `http://127.0.0.1:${PORT}`));
    if (!t) return null;
    try {
      const runs = readRuns(t, null, 100);
      const inc = readIncidents(t, null);
      return {
        runs: runs.runs.map((r) => ({ jobId: r.jobId, runId: r.id, status: r.status, output: r.deliveryOutcome ?? null, error: r.error ?? null })),
        incidents: inc.incidents.map((i) => ({ jobId: i.jobId, id: i.id, state: i.state, summary: `${i.failureType ?? "incident"}: ${i.error ?? ""}`, at: Date.parse(i.lastSeenAt ?? "") || Date.now() })),
      };
    } catch { return null; }
  },
  log: (line) => console.log(line),
});
runtimeRef.current.start();

// One row per interaction. A notification button carries an opaque actionId plus the ref the
// publisher attached; the cockpit is the only place that knows what it means. Adding a new
// interaction is therefore a case here (or a new ref.type), never an app rebuild.
notify.onAction(({ ref, action, activity, device }) => {
  console.log(`[notify] action device=${device.name} activity=${activity.activityId} action=${action.actionId} type=${ref?.type ?? "none"}`);
  if (!ref) return; // the button existed but nobody claimed it: log and drop, never guess
  switch (ref.type) {
    case "permission": {
      // The lock screen answering an agent's permission prompt — the whole point of the channel.
      const applied = mgr.respondPermission(String(ref.sessionId), String(ref.requestId), {
        outcome: "selected",
        optionId: String(ref.optionId),
      }, {
        optionKind: typeof ref.optionKind === "string" ? ref.optionKind : undefined,
        signature: typeof ref.signature === "string" ? ref.signature : undefined,
      });
      // The request is gone (our timeout, the agent gave up, its process died). Take the card off
      // the phone instead of leaving a 「待你确认」 that no longer has a request behind it — the
      // browser gets `permission-expired` for the same click, and a phone that keeps a dead button
      // is the same defect one device over.
      if (!applied) {
        console.log(`[notify] permission answer dropped for ${ref.requestId}: card dismissed`);
        notify.dismiss(`perm:${ref.requestId}`);
      }
      return;
    }
    case "open":
      return; // the app already opened the deeplink; nothing to do server-side
    default:
      console.log(`[notify] no handler for ref.type=${ref.type}`);
  }
});

// The page channel of the same decision: one `notify` frame to every cockpit websocket.
//
// No cursor, no replay, and no per-client state — deliberately unlike the device socket above. The
// phone replays because it was PAIRED and may have been asleep in a pocket; a browser tab that missed
// frames has a transcript to catch up in, and a wall of stale cards after a reload is worse than none.
// Every gate that matters (which kinds, whether the channel is on) was applied in the notify centre.
notify.onNotice((notice) => {
  const wire = JSON.stringify({ t: "notify", notice });
  for (const { ws } of clients.values()) {
    if (ws.readyState === WebSocket.OPEN) ws.send(wire);
  }
});

// Operator settings (voice, theme, call knobs, talk-to-agent prefs) live in the store's
// `settings` table: the UI owns them and env only bootstraps them (settings.ts). Read
// before anything asks.
initSettings(DATA_DIR, store);
// 会话级喇叭档位 (issue #68) rides the same settings table under its own key.
initSessionSpeak(store);
// Dynamic hotwords are mined from the transcript — the store's business, not voice.ts's,
// so the lookup is injected rather than imported.
setHotwordSource((sessionId) => hotwordsFor(store, sessionId).map((h) => h.word));

// ---- idle reclaim (AionUi parity: 设置 → 系统 → 「Agent 空闲超时（分钟）」) ---------------------
// The operator's standing answer to 「一个 ready 了好几个小时的槽位还挂着 agent 进程」. It STOPS the
// process and nothing else: the row stays in 工作空间 wearing `reaped`, one click brings it back, and
// its transcript is untouched — reaping is not archiving (that is the operator's own decision now).
//
// The threshold is read on every tick, so changing it in 设置 applies immediately (no restart — a
// restart would kill exactly the slots this feature exists to keep alive cheaply). Two env knobs for
// QA: HERMES_STUDIO_IDLE_KILL_MIN accepts a FRACTION of a minute, which is how the reclaim path is
// exercised in seconds instead of in five minutes (AionUi made its own timeouts env-configurable for
// the same reason), and HERMES_STUDIO_IDLE_SWEEP_MS moves the tick.
{
  // ABSENT must mean "follow 设置", not 0 — `Number("")` is 0, which would silently disable the
  // reaper on every instance that never sets the env (measured: the startup line said 「0 min」 on an
  // instance whose setting was 5). Only a real, non-empty value is an override.
  const envNum = (raw: string | undefined): number | null => {
    const s = String(raw ?? "").trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const envIdle = envNum(process.env.HERMES_STUDIO_IDLE_KILL_MIN);
  const envIdleMs = envIdle != null ? envIdle * 60_000 : null;
  // 热备 (warm slots): same ABSENT≠0 discipline as above. The TTL takes a FRACTION of a minute so the
  // warm-EXPIRY path can be exercised in seconds rather than by waiting out a day.
  const envWarm = envNum(process.env.HERMES_STUDIO_WARM_SLOTS);
  const envWarmTtlMin = envNum(process.env.HERMES_STUDIO_WARM_TTL_MIN);
  const envWarmTtlMs = envWarmTtlMin != null ? envWarmTtlMin * 60_000 : null;
  const envSweep = envNum(process.env.HERMES_STUDIO_IDLE_SWEEP_MS);
  const sweepMs = envSweep != null && envSweep >= 1000 ? envSweep : 30_000;
  const source = envIdleMs != null ? "HERMES_STUDIO_IDLE_KILL_MIN" : "settings.agent.idleKillMin";
  console.log(
    `[hermes-studio] idle reclaim: ${
      envIdleMs != null ? envIdle : agentSettings().idleKillMin
    } min (${source}), sweep ${Math.round(sweepMs / 1000)}s, 0 = off`,
  );
  // The warm set is the other half of the same decision (which slots survive being quiet) and it is
  // NEVER inferred from the idle value: 「最近 N 个即使空闲也保留」 and 「其余空闲多久收」 are two
  // answers. Printing both with their sources is what turns 「为什么它被收了」 into one glance.
  console.log(
    `[hermes-studio] warm slots: ${envWarm ?? agentSettings().warmSlots} kept up to ${
      envWarmTtlMs != null ? envWarmTtlMs / 3_600_000 : agentSettings().warmTtlHours
    } h untouched (${envWarm != null || envWarmTtlMs != null ? "HERMES_STUDIO_WARM_*" : "settings.agent"}), 0 = off / never`,
  );
  // The plan-tool hint: read per prompt, so the 设置 switch applies to the next turn with nothing
  // to restart (the session's own plan card is what it fills).
  mgr.setPlanHintSource(planHintSettings);
  // Issue #22: a finished background process may open a turn by itself. Default on (the CLI/gateway
  // behaviour); the switch exists because a synthetic turn spends tokens the operator may not want
  // spent at 3am — and it is read live, so flipping it applies to the next completion.
  mgr.setCompletionWakeSource(() => agentSettings().completionWake);
  // Issue #70 step 1: the live speed chip is the operator's call — read per turn, so flipping the
  // switch in the settings page takes effect on the next turn with no restart.
  mgr.setLiveSpeedSource(() => getSettings().prefs.showTps);
  // 语音通话（issue #48）: 「在打电话」 has exactly one authority in this process (the notify centre's
  // presence, which the page already reports every 30 s), so the voice-mode block and the thinking
  // dial derive from it instead of adding a second client→server state channel. The presence
  // listener turns each report into the transitions the manager records.
  mgr.setCallLiveSource(() => notify.callLiveSession());
  notify.onPresenceChange(() => { void mgr.syncCallState(); });
  mgr.startIdleReaper({
    idleMs: () => envIdleMs ?? agentSettings().idleKillMin * 60_000,
    warmSlots: () => envWarm ?? agentSettings().warmSlots,
    warmTtlMs: () => envWarmTtlMs ?? agentSettings().warmTtlHours * 3_600_000,
    watched: (id) => notify.operatorWatching(id),
    intervalMs: sweepMs,
  });
}

/** 已受理的队列行（#104）：sessionId → rowId → 受理时间。窗口内同一条行再来一次，就是第二份副本。 */
const acceptedPromptRows = new Map<string, Map<string, number>>();
const PROMPT_ROW_WINDOW_MS = 120_000;

function isDuplicateRow(sessionId: string, rowId: string): boolean {
  const now = Date.now();
  const rows = acceptedPromptRows.get(sessionId) ?? new Map<string, number>();
  for (const [key, at] of rows) if (now - at > PROMPT_ROW_WINDOW_MS) rows.delete(key);
  acceptedPromptRows.set(sessionId, rows);
  if (rows.has(rowId)) return true;
  rows.set(rowId, now);
  return false;
}

/** 那句话并没有进 transcript（被拒了）：把受理记录撤掉，重排队的那一份必须还能跑。 */
function forgetPromptRow(sessionId: string, rowId?: string): void {
  if (rowId) acceptedPromptRows.get(sessionId)?.delete(rowId);
}

/**
 * Single prompt entry point (REST + WS both use it).
 * A failed turn must never be silent: the UI used to show a bare
 * "-32603 Internal error" with nothing in the server log, and it also never
 * emitted turn-end, so the bubble stayed "running" forever (QA#11).
 */
function runPrompt(
  sessionId: string,
  text: string,
  attachments: PromptAttachment[] = [],
  steer = false,
  pid?: string,
  rowId?: string,
  via?: "live-call",
): void {
  // 同一条队列行只跑一次（#104）。同一个 rowId 今天有两种到法：同一帧风暴里两次 drain、死 socket 上的
  // 重发/重连；两次都到 = 服务器确实收到了两遍，第二遍不是「操作者又说了一遍」，而是同一句话的另一份
  // 副本 —— 让它跑会得到两条一样的消息（或两条互相打断的回合）。只在拒绝路径上注销：那句被拒的话
  // 并没有进 transcript，重排队那一份必须还能跑。
  if (rowId && isDuplicateRow(sessionId, rowId)) {
    console.log(`[hermes-studio] prompt for ${sessionId}: queue row ${rowId} was already delivered — not running it twice`);
    if (pid) emit({ t: "prompt-duplicate", sessionId, pid, rowId });
    return;
  }
  // #123: a lost turn auto-recovers — discard + resend ONCE. The resend is fired from THIS catch,
  // after mgr.prompt's `finally` has cleared busy, so it can't race the teardown (a recursive prompt
  // from inside prompt()'s own catch would). `attempt` bounds it to one resend; rowId is dropped on
  // the resend because this sentence was already registered once (a second registration would be a
  // false #104 duplicate). The dialog fallback still opens if the discard failed or the retry also lost.
  const fire = (attempt: number): void => {
    void mgr.prompt(sessionId, text, attachments, {
      steer,
      pid,
      ...(via ? { via } : {}),
      // 需要先停上一轮才能起新回合（带附件 / 不是我们起的回合）：立刻回「held」，页面的 8s 判死
      // 才不会被一次合法的等待误判成丢包。忙时插话（steer）走的是 `prompt-steered`，不经过这里。
      onHeld: () => { if (pid) emit({ t: "prompt-held", sessionId, pid }); },
      // First send opts in to auto-recovery; the resend carries attempt:1 so a second lost turn stops.
      autoRecover: { mode: "resend", ...(attempt === 0 ? {} : { attempt: 1 }) },
      // The first delivery already logged the user row / turn-start; only the ACP submit is retried.
      ...(attempt === 0 ? {} : { skipLog: true }),
    }).catch((e: unknown) => {
      const msg = describeAcpError(e);
      // #122: a lost turn is already on its way to the page as `session-blocked` (the same dialog the
      // resume path uses). A red "turn failed" bubble here would be the exact symptom being fixed.
      const lostTurn = e instanceof SessionUnavailable && e.code === "lost_turn";
      // #123: the server auto-discarded and asks us to resend once. Do it, then stop.
      if (lostTurn && (e as SessionUnavailable).autoRecovered && !(e as SessionUnavailable).retried && attempt === 0) {
        // #123 review M2: DO NOT forget the idempotency key here. The first delivery already wrote the
        // user row and turn-start, and the resend will land — the words ARE in the transcript. Keeping
        // the key is the only guard against a same-row redelivery (a half-open socket whose turn-start
        // ack was lost puts the sentence back in the unsure queue with this same rowId). The key is
        // forgotten below, only on a terminal failure where nothing was delivered and the queue copy
        // must be allowed to run.
        fire(1);
        return;
      }
      const tail = mgr.stderrTail(sessionId);
      console.error(`[hermes-studio] prompt failed for ${sessionId}: ${msg}${tail ? `\n  agent stderr tail:\n  ${tail}` : ""}`);
      // `rejectedPrompt` is the operator's own sentence, handed back with the refusal so the client can
      // put it back in line instead of losing it with the red bubble (see state.ts, case "message").
      const lost = msg === "turn already running" || msg === IMAGE_UNSUPPORTED || msg === SURFACE_UNSUPPORTED
        // 0.55.0 忙时插话（steer）没被接受：正在跑的那一轮还好好的，绝不能再发一个 turn-end 把它关掉，
        // 把那句话原样还给操作员（rejectedPrompt）就行。
        || msg.startsWith("插话没有");
      // 幂等键只在「这句话真的递交了」时才该留着（review D3）。所有失败都注销：重排队那一份必须能跑。
      // #123 review M2: this is now the ONLY forget on the lost-turn path — terminal failures (discard
      // failed / retry also lost / no auto-recovery) leave nothing delivered, so the queue copy must run.
      forgetPromptRow(sessionId, rowId);
      if (!lostTurn) {
        emit({ t: "message", message: {
          seq: -1, sessionId, kind: "meta",
          payload: { text: `turn failed: ${msg}`, ...(lost ? { rejectedPrompt: text } : {}), ...(pid ? { pid } : {}) },
          createdAt: Date.now(),
        } });
        if (!lost) emit({ t: "turn-end", sessionId, error: msg });
      }
    });
  };
  fire(0);
}

// A single bad request must never take the cockpit down: one unhandled
// rejection used to exit the process and silently drop every live session
// (QA#19). Installed only AFTER we own the port — a startup failure
// (EADDRINUSE etc.) must still crash loudly instead of lingering as a
// zombie with no listener (QA#22).
function installSafetyNet(): void {
  process.on("unhandledRejection", (reason) => {
    console.error("[hermes-studio] unhandled rejection (kept alive):", reason);
  });
  process.on("uncaughtException", (err) => {
    console.error("[hermes-studio] uncaught exception (kept alive):", err);
  });
}

// AC5: reclaim orphans from a previous run — only reachable once the instance lock above proved this
// process is the single owner of DATA_DIR, and only killing agents that receipt proves are ours
// (incident 2026-10-22: a second instance used to execute the live cockpit's slots here, every 10 s).
const killed = mgr.reclaimOrphans();
if (killed) console.log(`[hermes-studio] reclaimed ${killed} orphan agent process(es)`);

// ---- REST ----
/** Raw body for uploads (audio for /api/stt). Capped: a dictation clip is small,
 *  and an uncapped reader is a memory DoS on a public tunnel. */
async function readBody(req: IncomingMessage, maxBytes = 25 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > maxBytes) throw new Error(`body too large (> ${Math.round(maxBytes / 1048576)}MB)`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function send(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Escape the one instance name that reaches HTML — an operator's title/brand is not markup. */
function htmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The brand record the SPA reads (`window.__STUDIO_BRAND__`) — display fields only, and `<` is
 *  escaped so a brand name can never close the inline script. */
function brandScript(): string {
  const b = getBrand();
  const json = JSON.stringify({
    name: b.name, shortName: b.shortName, description: b.description,
    tagline: b.tagline, themeColor: b.themeColor, version: b.version,
  }).replace(/</g, "\\u003c");
  return `<script>window.__STUDIO_BRAND__=${json};</script>`;
}

/** Brand the page shell: tab title + theme-colour meta + the inline brand record. A body without a
 *  `<title>` is left alone rather than guessed at: a release that changes index.html will fail the
 *  sweep, not silently ship a title. Default brand → the built file is the answer, byte for byte. */
function applyBrandHtml(html: string): string {
  const b = getBrand();
  if (b.isDefault) return html;
  let out = html.replace(/<title>[^<]*<\/title>/i, `<title>${htmlEscape(b.name)}</title>`);
  out = out.replace(/(<meta name="theme-color" content=")[^"]*(")/i, `$1${htmlEscape(b.themeColor)}$2`);
  return out.replace(/<\/head>/i, `${brandScript()}</head>`);
}

/** Put the brand on the home screen. `name` is the install dialog and the launcher label in most
 *  launchers; `short_name` is what actually fits under the icon. Icon urls keep their paths (the
 *  icon override layer answers the same urls) and carry `?v=` so a swapped icon busts the cache. */
function applyBrandManifest(text: string): string {
  const b = getBrand();
  if (b.isDefault) return text;
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    j.name = b.name;
    j.short_name = b.shortName;
    j.description = b.description;
    j.theme_color = b.themeColor;
    if (Array.isArray(j.icons)) {
      j.icons = (j.icons as Array<Record<string, unknown>>).map((ic) =>
        typeof ic?.src === "string" ? { ...ic, src: `${ic.src}${ic.src.includes("?") ? "&" : "?"}v=${b.version}` } : ic);
    }
    return JSON.stringify(j, null, 2);
  } catch {
    return text; // an unparseable manifest is not worth failing a page load over
  }
}

/** The service worker is generated per request so its SHELL cache name carries the brand version:
 *  swap an icon or the name and the browser installs a NEW shell cache; the old one (which holds the
 *  previous art) is dropped on activate. Default brand → the built worker, byte for byte. */
function applyBrandSw(text: string): string {
  const b = getBrand();
  if (b.isDefault) return text;
  return text
    .replace(/const SHELL = "[^"]*";/, `const SHELL = "hermes-studio-shell-${b.version}";`)
    .replace(/"Hermes Studio"/g, JSON.stringify(b.name));
}

function serveStatic(req: IncomingMessage, res: ServerResponse): void {
  // SPA fallback for web build; only GET
  if (!fs.existsSync(WEB_DIST)) {
    res.writeHead(404);
    res.end("web build not found (run `npm run build -w @hermes-studio/web`)");
    return;
  }
  const url = new URL(req.url ?? "/", "http://x");
  const types: Record<string, string> = {
    ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
    ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json",
    ".json": "application/json", ".ico": "image/x-icon",
  };
  // ---- brand icon override: the SAME /icons/<file> urls, answered from the brand icons dir when
  // the file exists there (missing files fall back to the build). no-cache, because the content
  // must change when the operator swaps an icon file — no rebuild, just a restart. ---------------
  const brandIcons = getBrand().iconsDir;
  if (brandIcons && url.pathname.startsWith("/icons/")) {
    const name = path.basename(url.pathname);
    const candidate = path.join(brandIcons, name);
    if (name && candidate.startsWith(brandIcons + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      res.writeHead(200, {
        "content-type": types[path.extname(candidate)] ?? "application/octet-stream",
        "cache-control": "no-cache, must-revalidate",
        "content-length": String(fs.statSync(candidate).size),
      });
      fs.createReadStream(candidate).pipe(res);
      return;
    }
  }
  // ---- the service worker (generated, so its shell cache name follows the brand) -------------
  if (url.pathname === "/sw.js" && fs.existsSync(path.join(WEB_DIST, "sw.js"))) {
    const body = applyBrandSw(fs.readFileSync(path.join(WEB_DIST, "sw.js"), "utf8"));
    res.writeHead(200, {
      "content-type": "text/javascript",
      "cache-control": "no-cache, must-revalidate",
      "content-length": String(Buffer.byteLength(body)),
    });
    res.end(body);
    return;
  }
  let file = path.join(WEB_DIST, url.pathname === "/" ? "index.html" : url.pathname);
  if (!file.startsWith(WEB_DIST)) { res.writeHead(403); res.end(); return; }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(WEB_DIST, "index.html");
  const ext = path.extname(file);
  // The bodies this server EDITS on the way out are the ones that carry the brand's name: the tab
  // title + inline brand record live in index.html, the home-screen label in the manifest. Every
  // other file is streamed untouched — the hashed assets are immutable and must stay byte-exact.
  if (ext === ".html" || ext === ".webmanifest") {
    let body: string;
    try {
      body = fs.readFileSync(file, "utf8");
    } catch {
      res.writeHead(500); res.end("web build unreadable"); return;
    }
    if (ext === ".html") body = applyBrandHtml(body);
    else body = applyBrandManifest(body);
    res.writeHead(200, {
      "content-type": types[ext] ?? "text/plain",
      // Same rule as below: the HTML names the hashed bundle, so it must never be cached. The
      // manifest carries the brand name, which is changed by restarting with a new brand — a
      // cached copy would keep the old label on the home screen for a year.
      "cache-control": "no-cache, must-revalidate",
      "content-length": String(Buffer.byteLength(body)),
    });
    res.end(body);
    return;
  }
  res.writeHead(200, {
    "content-type": types[ext] ?? "application/octet-stream",
    // The HTML must never be cached: it names the hashed bundle, so a cached index.html keeps serving
    // the OLD app after a rebuild — which is how a shipped fix fails to reach the phone (the WebView
    // keeps the page for days otherwise). The hashed assets themselves are immutable and cacheable.
    "cache-control": ext === ".html" ? "no-cache, must-revalidate" : "public, max-age=31536000, immutable",
  });
  fs.createReadStream(file).pipe(res);
}

// One request handler, plain HTTP on PORT (LAN, loopback, curl/scripts).
// TLS is NOT terminated in-process: put a TLS-terminating reverse proxy (or a tunnel that
// does its own `public_tls`) in FRONT of this port. That keeps the LAN path warning-free
// and `curl`/scripts byte-identical, and keeps cert lifecycle out of the app.
const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://x");
  try {
    // The notify channel authenticates by itself — a rotating pairing code for /pair, the
    // device token for everything else — so it runs AHEAD of the operator gate. That is the
    // whole point: a phone tapping "allow" on the lock screen has no browser session.
    if (url.pathname.startsWith("/api/notify") && (await notify.handleHttp(req, res, url))) return undefined;

    // The plan MCP tool's door (design-plan-service.md §6-B). AHEAD of the operator gate, like
    // /api/notify, because its caller is a child process of an AGENT: it has no browser session, and
    // the outer HTTP Basic lock is not something we could hand it without putting operator
    // credentials into every agent's environment. It carries its own credential instead — a token
    // minted per agent process and delivered through the ACP handshake (§4) — plus a loopback-only
    // rule, so the token never crosses a network. The blast radius of a leaked token is one session's
    // plan, which is the object the operator is already looking at.
    // The cockpit CLI's data plane (issue #15). AHEAD of the operator gate for the same reason the
    // plan tool is: its caller is an AGENT CHILD process with no browser session, and handing it
    // operator credentials would put them in every agent's environment. It carries a token minted per
    // agent process (env, never argv) plus the same loopback rule, so the token cannot cross a network.
    if (url.pathname.startsWith("/api/cockpit/")) {
      const ip = clientIp(req);
      if (!LOOPBACK_IPS.has(ip)) return send(res, 403, { error: "the cockpit channel is loopback-only" });
      const caller = mgr.cockpitCaller(String(req.headers["x-hermes-studio-cockpit-token"] ?? ""));
      // Operator mode: the machine token in <DATA>/auth.token is already the credential that lets
      // scripts act as the operator, so a human at a shell can use the same CLI. `caller` stays the
      // empty string — there is no agent to attribute to, so `self` is null and a rename this way
      // records no author (NULL title_by = the operator), which is exactly right.
      const isOperator = !caller && auth.verifyMachineToken(/^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ""))?.[1] ?? undefined);
      if (!caller && !isOperator) return send(res, 403, { error: COCKPIT_ERRORS.badToken });
      // Scope: what the operator can see. 已归档 is out, on purpose — see `cockpitRows`.
      // #121: ONE full pool for both read paths. Lazy per request: `capabilities` needs no scope,
      // and the old code paid for a cold page on every cockpit verb anyway.
      let scope: SessionInfo[] | null = null;
      const scopeRows = (): SessionInfo[] => (scope ??= mgr.scopeRows());
      const rowOf = (id: string): SessionInfo | null => scopeRows().find((s) => s.id === id) ?? null;
      const summarize = (s: SessionInfo) => sessionRow(s, {
        plan: store.getPlan(s.id),
        permissions: mgr.pendingFor(s.id).length,
      });
      // ---- v0.61.0 owner-session watch tools (cockpit data plane) ----
      // Agents talk to /api/cockpit/* with their per-session cockpit token; operator mode uses
      // auth.token. Watches created by an agent default their owner to that agent session and an
      // agent may only see/mutate watches it owns (operator sees all).
      if (url.pathname === "/api/cockpit/watches" && req.method === "GET") {
        const mine = watchService.list().filter((w) => isOperator || !caller || w.ownerSessionId === caller);
        return send(res, 200, { watches: mine, runtime: watchService.runtimeView(), serverNow: Date.now() });
      }
      if (url.pathname === "/api/cockpit/watches" && req.method === "POST") {
        try {
          const body = (await readJson(req)) as Record<string, unknown>;
          const owner = caller ? caller : (typeof body.ownerSessionId === "string" && body.ownerSessionId ? body.ownerSessionId : null);
          if (caller && typeof body.ownerSessionId === "string" && body.ownerSessionId && body.ownerSessionId !== caller) {
            return send(res, 403, { error: "an agent may only create watches owned by itself — omit --owner to default to your own session, or pass --owner <your own session id>; --session is the watched target, not the owner" });
          }
          const out = watchService.create({ ...body, ownerSessionId: owner });
          return send(res, out.created ? 201 : 200, out);
        } catch (e) {
          const field = (e as { field?: unknown })?.field;
          return send(res, 400, { error: String((e as Error)?.message ?? e), ...(typeof field === "string" ? { field } : {}) });
        }
      }
      {
        const wm = url.pathname.match(/^\/api\/cockpit\/watches\/([^/]+)(?:\/([a-z-]+))?$/);
        if (wm) {
          const id = decodeURIComponent(wm[1]);
          const action = wm[2] ?? "";
          const cur = store.getWatch(id);
          if (!cur) return send(res, 404, { error: "watch not found" });
          if (caller && cur.ownerSessionId !== caller) return send(res, 403, { error: "watch belongs to another session" });
          try {
            if (!action && req.method === "GET") return send(res, 200, watchService.detail(id));
            if (!action && (req.method === "PATCH" || req.method === "POST")) {
              const body = (await readJson(req)) as Record<string, unknown>;
              const w = watchService.patch(id, body);
              return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
            }
            if (action === "pause" && req.method === "POST") {
              const w = watchService.pause(id);
              return send(res, 200, w ?? { error: "watch not found" });
            }
            if (action === "resume" && req.method === "POST") {
              const w = watchService.resume(id);
              return send(res, 200, w ?? { error: "watch not found" });
            }
            if (action === "patrol" && req.method === "POST") {
              const body = (await readJson(req).catch(() => ({}))) as Record<string, unknown>;
              if (typeof body.at === "number") watchService.runtimeUpdate(id, { nextRunAt: body.at });
              else if (runtimeRef.current?.isPatrolInFlight(id)) {
                // Single-flight: a look is already running for this watch; skip the manual request
                // instead of queueing another look (no stacked observer session).
                watchService.broadcastSnapshot();
                return send(res, 200, { ok: true, watchId: id, skipped: true, inFlight: true, nextRunAt: watchService.detail(id)?.nextRunAt ?? null });
              } else watchService.patrolNow(id);
              watchService.broadcastSnapshot();
              return send(res, 200, { ok: true, watchId: id, nextRunAt: watchService.detail(id)?.nextRunAt ?? Date.now() });
            }
            if (action === "finish" && req.method === "POST") {
              const body = (await readJson(req)) as { outcome?: string; summary?: string; evidence?: string };
              const w = watchService.finish(id, body);
              return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
            }
            if (action === "stop" && req.method === "POST") {
              const w = watchService.stop(id);
              return send(res, 200, w ?? { error: "watch not found" });
            }
            if (action === "events" && req.method === "POST") {
              const out = watchService.emitEvent(id, await readJson(req));
              return out ? send(res, 200, out) : send(res, 404, { error: "watch not found" });
            }
            if (action === "resolve" && req.method === "POST") {
              const body = (await readJson(req)) as { fingerprint?: string };
              const w = watchService.resolveAttention(id, typeof body.fingerprint === "string" ? body.fingerprint : null);
              return send(res, 200, w ?? { error: "watch not found" });
            }
            if (action === "wake-now" && req.method === "POST") {
              const body = (await readJson(req).catch(() => ({}))) as { reason?: string; summary?: string };
              const out = runtimeRef.current?.wakeNow(id, body) ?? { ok: false, error: "runtime unavailable" };
              return send(res, out.ok ? 200 : 400, out);
            }
          } catch (e) {
            const field = (e as { field?: unknown })?.field;
            return send(res, 400, { error: String((e as Error)?.message ?? e), ...(typeof field === "string" ? { field } : {}) });
          }
        }
      }
      // #128: both cockpit readers must ask for the NEWEST bounded window. `messagesAfter(-1, N)`
      // walks forward from seq 0 and is correct only for replay; here it made every long session
      // look like its first 2000 rows. mgr.messages() is that replay helper — do not use it for reads.
      const cockpitMessageWindow = (id: string, role?: string) => {
        const limit = messagesTailMax();
        return role && isMessageRole(role)
          ? store.messagesLastKinds(id, [role], limit)
          : store.messagesTail(id, limit).messages;
      };
      // ---- Agent工作流 CLI 数据面（0.31.0）----
      // 网页走 WS 命令，CLI 走这组 REST；两者共用同一个 WorkflowEngine 与 shared 视图类型，
      // 所以状态机 / 默认值 / 幂等 / 字段形状不会有两份实现。所有路由都在 cockpit 鉴权闸门之后。
      if (url.pathname === "/api/cockpit/workflow" || url.pathname.startsWith("/api/cockpit/workflow/")) {
        const p = url.pathname;
        const wfLabels = {
          instance: INSTANCE_STATUS_LABEL,
          node: NODE_STATUS_LABEL,
          judge: JUDGE_VERDICT_LABEL,
        };
        /** 引擎抛中文 Error；这里翻成 agent 可 branch 的稳定码，原话放 message。 */
        const wfFail = (e: unknown) => {
          const message = e instanceof Error ? e.message : String(e);
          let code = "workflow_error";
          if (message.includes("找不到实例")) code = "instance_not_found";
          else if (message.includes("找不到节点")) code = "node_not_found";
          else if (message.includes("不在等待放行")) code = "not_awaiting_gate";
          else if (message.includes("人工门") && message.includes("绕过")) code = "gate_bypass";
          else if (message.includes("正在运行中")) code = "already_running";
          else if (message.includes("已完成的实例")) code = "already_completed";
          else if (message.includes("找不到模板")) code = "def_not_found";
          else if (message.includes("模板没有节点")) code = "def_no_nodes";
          else if (message.includes("内置模板不能删除")) code = "builtin_def";
          else if (message.includes("实例已结束")) code = "instance_ended";
          else if (message.includes("实例正在推进")) code = "instance_busy";
          else if (message.includes("节点正在运行")) code = "node_running";
          else if (message.includes("节点还没有运行会话")) code = "no_session";
          const notFound = ["instance_not_found", "node_not_found", "def_not_found"].includes(code);
          return send(res, notFound ? 404 : 409, { error: code, message });
        };
        /** Malformed JSON is a 400 client error, never a 409 workflow_error from the catch-all. */
        const readWfJson = async () => {
          try { return await readJson(req); } catch { return null; }
        };
        /** 与浏览器 workflow-start 完全一致的 cwd 解析（index.ts 的 WS 命令处理器）。 */
        const wfCwd = (raw: unknown): string => {
          const trimmed = String(raw ?? "").trim();
          if (trimmed) return trimmed;
          const root = sessionRoot("") ?? { path: process.cwd(), workspace: null };
          return root.path;
        };
        try {
          // --- 模板 ---
          if (p === "/api/cockpit/workflow/defs" && req.method === "GET") {
            return send(res, 200, { defs: workflow.listDefs(), labels: wfLabels });
          }
          let m = p.match(/^\/api\/cockpit\/workflow\/defs\/([^/]+)$/);
          if (m && req.method === "GET") {
            const id = decodeURIComponent(m[1]);
            const def = workflow.listDefs().find((d) => d.id === id);
            if (!def) return send(res, 404, { error: "def_not_found", message: `找不到模板：${id}` });
            // 「发起所需参数」投影：网页 LaunchSubmit 的八个字段 + 门裁决形状 + 可用后端。
            const launch = {
              command: `hermes-studio workflow instance start ${id} --input <text>`,
              fields: [
                { flag: "<defId>", field: "defId", required: true, kind: "positional", value: def.id, note: "模板 id" },
                { flag: "--input", field: "input", required: true, kind: "text | @file | stdin", note: "发起时的人工输入（一句 prompt）；@文件名 读文件，@ 但不是文件名时按字面文本，缺省读 stdin" },
                { flag: "--cwd", field: "cwd", required: false, kind: "path", default: wfCwd(""), note: "工作目录，留空用服务进程的主工作区" },
                { flag: "--backend", field: "backend", required: false, kind: "id", default: "hermes when registered, otherwise the template backend", note: "与网页发起面板同一守卫：注册了 hermes 就默认 hermes，否则用模板自带 backend；显式传入可覆盖" },
                { flag: "--model", field: "setup[] model", required: false, kind: "id", note: "实例共用会话的模型" },
                { flag: "--mode", field: "setup[] mode", required: false, kind: "id", note: "权限模式" },
                { flag: "--config id=value", field: "setup[] config", required: false, kind: "repeat", note: "思考深度等 config option，可重复" },
                { flag: "--attachment", field: "attachments[]", required: false, kind: "json | @file", note: "kind=image|text|link，可重复" },
              ],
              setup_kinds: ["model", "mode", "config"],
              attachment_kinds: ["image", "text", "link"],
              backends: store.listBackends().map((b) => b.id),
              nodes: def.nodes.map((n) => ({
                id: n.id, kind: n.kind, title: n.title,
                prompt: n.prompt, output: n.output,
                verify: n.verify ?? null, maxTurns: n.maxTurns ?? null,
                backend: n.backend ?? null, model: n.model ?? null,
              })),
              edges: def.edges,
              gate_decision: {
                approve: "hermes-studio workflow node approve <instanceId> <nodeId> [--comment <text>]",
                reject: "hermes-studio workflow node reject <instanceId> <nodeId> [--reason <text>] [--mode rerun|terminate]",
                note: "decisionId 由 CLI 自动生成；同一 id 重放幂等",
              },
              labels: wfLabels,
            };
            return send(res, 200, { def, launch });
          }
          if (p === "/api/cockpit/workflow/defs" && req.method === "POST") {
            const body = await readWfJson();
            if (!body) return send(res, 400, { error: "bad_request", message: "malformed JSON body" });
            const def = body.def as WorkflowDefView;
            if (!def || typeof def !== "object" || !Array.isArray(def.nodes) || !Array.isArray(def.edges)) {
              return send(res, 400, { error: "bad_def", message: "def must be an object with nodes[] and edges[]" });
            }
            // saveDef may rename a builtin id to a fresh custom_<uuid>; echo the id that really
            // exists, otherwise the caller would keep using a defId it cannot show or delete.
            const safeId = workflow.saveDef(def);
            return send(res, 200, { def: { ...def, id: safeId }, id: safeId });
          }
          m = p.match(/^\/api\/cockpit\/workflow\/defs\/([^/]+)$/);
          if (m && req.method === "DELETE") {
            const id = decodeURIComponent(m[1]);
            workflow.deleteDef(id);
            return send(res, 200, { deleted: id });
          }
          // --- 实例 ---
          if (p === "/api/cockpit/workflow/instances" && req.method === "GET") {
            let instances = workflow.listInstances();
            const status = url.searchParams.get("status");
            if (status) instances = instances.filter((i) => i.status === status);
            const rawLimit = Number(url.searchParams.get("limit") ?? "0");
            if (rawLimit > 0) instances = instances.slice(0, rawLimit);
            return send(res, 200, { instances, labels: wfLabels });
          }
          if (p === "/api/cockpit/workflow/instances" && req.method === "POST") {
            const b = await readWfJson();
            if (!b) return send(res, 400, { error: "bad_request", message: "malformed JSON body" });
            const defId = String(b.defId ?? "");
            if (!defId) return send(res, 400, { error: "bad_request", message: "defId is required" });
            // Same guard as the web panel's launch Composer (App.tsx): prefer hermes only when it
            // is actually registered; otherwise fall back to the template's own backend. The CLI
            // omits `backend` unless --backend was given, so this is the single source of truth.
            const requestedBackend = b.backend ? String(b.backend) : undefined;
            const autoBackend = !requestedBackend && store.listBackends().some((x) => x.id === "hermes")
              ? "hermes" : undefined;
            const created = workflow.start(
              defId, String(b.input ?? ""), wfCwd(b.cwd),
              requestedBackend ?? autoBackend,
              Array.isArray(b.setup) ? (b.setup as never) : [],
              Array.isArray(b.attachments) ? (b.attachments as never) : [],
            );
            return send(res, 201, { instance: created });
          }
          m = p.match(/^\/api\/cockpit\/workflow\/instances\/([^/]+)$/);
          if (m && req.method === "GET") {
            const instance = workflow.getInstance(decodeURIComponent(m[1]));
            if (!instance) return send(res, 404, { error: "instance_not_found", message: `找不到实例：${m[1]}` });
            return send(res, 200, { instance, labels: wfLabels });
          }
          m = p.match(/^\/api\/cockpit\/workflow\/instances\/([^/]+)\/(continue|cancel)$/);
          if (m && req.method === "POST") {
            const id = decodeURIComponent(m[1]);
            const instance = m[2] === "continue" ? workflow.continue(id) : workflow.cancel(id);
            return send(res, 200, { instance });
          }
          m = p.match(/^\/api\/cockpit\/workflow\/instances\/([^/]+)\/transcript$/);
          if (m && req.method === "GET") {
            const id = decodeURIComponent(m[1]);
            // `start` returns before the engine creates the shared session. An instance that exists
            // but has no session yet is NOT missing — report an empty replay, not a 404.
            const inst = workflow.getInstance(id);
            if (!inst) return send(res, 404, { error: "instance_not_found", message: `找不到实例：${m[1]}` });
            const sid = workflow.getSessionId(id);
            if (!sid) {
              return send(res, 200, { sessionId: null, messages: [], hasOlder: false, no_session: true,
                note: "instance exists but its shared session has not been created yet — `start` returns early" });
            }
            const rawTail = Number(url.searchParams.get("tail") ?? "2000");
            const tail = store.messagesTail(sid, Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 5000) : 2000);
            return send(res, 200, { sessionId: sid, messages: tail.messages, hasOlder: tail.hasOlder });
          }
          // --- 节点 ---
          m = p.match(/^\/api\/cockpit\/workflow\/instances\/([^/]+)\/nodes\/([^/]+)$/);
          if (m && req.method === "GET") {
            const id = decodeURIComponent(m[1]);
            const nodeId = decodeURIComponent(m[2]);
            const inst = workflow.getInstance(id);
            if (!inst) return send(res, 404, { error: "instance_not_found", message: `找不到实例：${m[1]}` });
            const node = inst.nodes.find((n) => n.nodeId === nodeId);
            if (!node) return send(res, 404, { error: "node_not_found", message: `找不到节点：${nodeId}` });
            return send(res, 200, { node, labels: wfLabels });
          }
          m = p.match(/^\/api\/cockpit\/workflow\/instances\/([^/]+)\/nodes\/([^/]+)\/(chat|decide)$/);
          if (m && req.method === "POST") {
            const id = decodeURIComponent(m[1]);
            const nodeId = decodeURIComponent(m[2]);
            const b = await readWfJson();
            if (!b) return send(res, 400, { error: "bad_request", message: "malformed JSON body" });
            if (m[3] === "chat") {
              const text = String(b.text ?? "");
              if (!text.trim()) return send(res, 400, { error: "bad_request", message: "text is required" });
              await workflow.chat(id, nodeId, text);
              // Return the updated node so callers can verify the append-only contract
              // (chat grows, output is unchanged) without a second round-trip.
              const after = workflow.getInstance(id);
              const updated = after?.nodes.find((n) => n.nodeId === nodeId) ?? null;
              return send(res, 200, { ok: true, node: updated, labels: wfLabels });
            }
            const decision = String(b.decision ?? "");
            if (decision !== "approve" && decision !== "reject") {
              return send(res, 400, { error: "bad_request", message: "decision must be approve or reject" });
            }
            const mode = decision === "reject" ? (b.mode === "terminate" ? "terminate" : "rerun") : undefined;
            const decisionId = String(b.decisionId ?? "") || `cli_${randomUUID()}`;
            const instance = workflow.decide(id, nodeId, decision, decisionId, mode, String(b.comment ?? ""));
            return send(res, 200, { instance, decisionId });
          }
          return send(res, 404, { error: "not_found", message: `unknown workflow route: ${req.method} ${p}` });
        } catch (e) {
          return wfFail(e);
        }
      }

      const sendOk = sendAllowed(agentSettings().cockpitSend);
      if (url.pathname === "/api/cockpit/capabilities" && req.method === "GET") {
        return send(res, 200, capabilities(sendOk));
      }
      // `main-bot preset` — read-only window onto the shipped default. Same cockpit credential as
      // every other CLI command (agent token or operator machine token); no new auth door, and no
      // verb that writes the operator's own AGENTS.md.
      if (url.pathname === "/api/cockpit/main-bot-preset" && req.method === "GET") {
        const currentPath = path.join(DATA_DIR, "main-bot", "AGENTS.md");
        const exists = fs.existsSync(currentPath);
        const current = exists ? fs.readFileSync(currentPath, "utf8") : null;
        const wantDiff = url.searchParams.get("diff") === "1";
        return send(res, 200, {
          schema_version: COCKPIT_SCHEMA_VERSION,
          version: MAIN_BOT_PRESET_VERSION,
          date: MAIN_BOT_PRESET_DATE,
          preset: MAIN_BOT_AGENTS_MD,
          currentPath,
          currentExists: exists,
          current,
          diff: wantDiff && current !== null
            ? unifiedDiff(current, MAIN_BOT_AGENTS_MD, currentPath, `官方预设 v${MAIN_BOT_PRESET_VERSION}`)
            : null,
        });
      }
      // ---- 语音识别热词（ASR hotwords）的 CLI 数据面（0.35.0）----
      // 和网页设置页写同一份 settings.voice.hotwords，ASR 引擎只读这一处。放在 cockpit 闸门内，
      // 但与 send / delete / archive 不同：热词只影响识别（纠正识别错的词），agent 可读写。
      if (url.pathname === "/api/cockpit/voice-hotwords") {
        const sp = url.searchParams;
        const sid = sp.get("sessionId") || undefined;
        const effective = sp.get("effective") === "1" || sp.get("effective") === "true";
        const fixed = getSettings().voice.hotwords;
        if (req.method === "GET") {
          if (!effective) return send(res, 200, { schema_version: COCKPIT_SCHEMA_VERSION, fixed });
          const words = hotwordsFor(store, sid);
          const context = dictationContext(store, sid);
          return send(res, 200, {
            schema_version: COCKPIT_SCHEMA_VERSION,
            fixed,
            words: words.map((h) => ({ word: h.word, weight: h.weight, origin: h.origin })),
            dynamic: words.filter((h) => h.origin === "dynamic").map((h) => ({ word: h.word, weight: h.weight, origin: h.origin })),
            corrected: words.filter((h) => h.origin === "corrected").map((h) => ({ word: h.word, weight: h.weight, origin: h.origin })),
            // 只见过一次的纠正：记下来了但还没生效，CLI 也要看得见，否则「为什么没进词表」无从解释
            suggested: (getSettings().voice.correctedHotwords ?? [])
              .filter((c) => c.status === "suggested")
              .map((c) => ({ word: c.word, hits: c.hits, sessionId: c.sessionId ?? null })),
            contextTurns: context.length,
            context: context.map((c) => ({ role: c.role, text: c.text.slice(0, 80) })),
          });
        }
        if (req.method === "PUT") {
          let body: Record<string, unknown>;
          try {
            body = await readJson(req);
          } catch {
            return send(res, 400, { error: COCKPIT_ERRORS.badRequest, code: COCKPIT_ERRORS.badRequest, message: "malformed JSON body" });
          }
          // A JSON scalar is still valid JSON, but not a writable request body. Reject it as a clean
          // bad_request instead of letting `"expected" in body` throw a TypeError into the top-level 500.
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return send(res, 400, {
              error: COCKPIT_ERRORS.badRequest,
              code: COCKPIT_ERRORS.badRequest,
              message: "body must be a JSON object",
            });
          }
          // `expected` is a CAS token, not a truthy value — an EMPTY fixed list must be sendable too.
          if (!Array.isArray(body.expected)) {
            return send(res, 400, {
              error: COCKPIT_ERRORS.badRequest,
              code: COCKPIT_ERRORS.badRequest,
              message: "expected (string[]) is required — GET first, then send the fixed array back",
            });
          }
          const before = getSettings().voice.hotwords;
          if (JSON.stringify(body.expected) !== JSON.stringify(before)) {
            return send(res, 409, {
              error: COCKPIT_ERRORS.conflict,
              code: COCKPIT_ERRORS.conflict,
              before,
              message: "voice hotwords changed since you read them — GET again and retry",
            });
          }
          let normalized: ReturnType<typeof normalizeFixedHotwords>;
          try {
            normalized = normalizeFixedHotwords(body.words);
          } catch (e) {
            const field = (e as { field?: unknown })?.field;
            return send(res, 400, {
              error: COCKPIT_ERRORS.invalidHotword,
              code: COCKPIT_ERRORS.invalidHotword,
              ...(typeof field === "string" ? { field } : {}),
              message: String((e as Error)?.message ?? e),
            });
          }
          const after = normalized.words;
          // dry_run runs the full validation + CAS and shows the real before -> after, but never saves.
          if (body.dry_run !== true) saveSettings({ hotwords: after });
          return send(res, 200, {
            schema_version: COCKPIT_SCHEMA_VERSION,
            ok: true,
            before,
            after,
            duplicates: normalized.duplicates,
            ...(body.dry_run === true ? { dry_run: true } : {}),
          });
        }
        return send(res, 405, {
          error: COCKPIT_ERRORS.badRequest,
          code: COCKPIT_ERRORS.badRequest,
          message: `${req.method} is not supported on /api/cockpit/voice-hotwords`,
        });
      }
      // Issue #84: the 主 agent is the operator's stand-in — it may hand work out even while
      // 驾驶舱互发消息 is switched OFF. Exactly ONE session can carry that role (see
      // SessionManager.ensureMainBot), and nothing else about the gate changes: two ordinary
      // sessions still cannot write into each other.
      const writeOk = sendOk || (caller ? rowOf(caller)?.role === "main" : false);
      if (url.pathname === "/api/cockpit/context" && req.method === "GET") {
        const sp = url.searchParams;
        const self = caller ? rowOf(caller) : null; // operator mode: no session, so no `self`
        // `--archived` is the MIRROR of `--all`: it answers "what have I put away", so the pool is the
        // archived set and nothing else. Combined with `--all` the question is ambiguous (everything vs
        // only the closed work), so it is refused instead of silently picking one.
        const wantArchived = sp.get("archived") === "1" || sp.get("archived") === "true";
        const wantAll = sp.get("all") === "1" || sp.get("all") === "true";
        if (wantArchived && wantAll) {
          return send(res, 400, {
            error: COCKPIT_ERRORS.badRequest,
            message: "--archived already means archived ONLY; drop --all",
          });
        }
        // `--all` is the ONE way archived rows enter this channel, and it is opt-in per call: the
        // product rule (an archive is a statement that the work is closed) still holds by default.
        const pool = wantArchived
          ? mgr.archived()
          : wantAll
          ? [...scopeRows(), ...mgr.archived()]
          : scopeRows();
        // `--here`: the CALLER's own workspace, resolved here because only the server knows the
        // canonical path the rail groups by.
        const here = sp.get("here") === "1" || sp.get("here") === "true";
        const by = sp.get("by") ?? undefined;
        if (by && by !== "workspace") {
          return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: `--by wants workspace, got "${by}"` });
        }
        // #121: an out-of-range limit is REFUSED, never silently clamped. The caller asked for a
        // page of 400; answering "here are 200" without a word is how an agent concludes the rest
        // do not exist. An offset is a normal paging cursor and may be as large as it likes.
        const rawLimit = sp.get("limit");
        if (rawLimit !== null) {
          const n = Number(rawLimit);
          if (!/^\d+$/.test(rawLimit) || n < 1 || n > LIST_LIMIT_MAX) {
            return send(res, 400, {
              error: COCKPIT_ERRORS.badRequest,
              message: `--limit wants an integer between 1 and ${LIST_LIMIT_MAX}, got "${rawLimit}"`,
            });
          }
        }
        const rawOffset = sp.get("offset");
        if (rawOffset !== null) {
          const n = Number(rawOffset);
          if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(n)) {
            return send(res, 400, {
              error: COCKPIT_ERRORS.badRequest,
              message: `--offset wants a non-negative integer, got "${rawOffset}"`,
            });
          }
        }
        const query: ListQuery = {
          workspace: here ? (self ? self.workspace || self.cwd : undefined) : sp.get("workspace") ?? undefined,
          status: sp.get("status") ?? undefined,
          waiting: sp.get("waiting") === "1" || sp.get("waiting") === "true",
          since: sp.get("since") ?? undefined,
          createdSince: sp.get("created_since") ?? undefined,
          grep: sp.get("grep") ?? undefined,
          sort: (sp.get("sort") as ListQuery["sort"] | null) ?? undefined,
          limit: rawLimit === null ? undefined : Number(rawLimit),
          offset: rawOffset === null ? undefined : Number(rawOffset),
          // `all` here means "do not drop archived rows": with `--archived` the POOL is already the
          // archived set, so the filter must not empty it.
          all: wantAll || wantArchived,
          includeSelf: sp.get("include_self") === "1" || sp.get("include_self") === "true",
          by: by as ListQuery["by"],
        };
        if (query.sort && !["last", "created", "name"].includes(query.sort)) {
          return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: `--sort wants last|created|name, got "${query.sort}"` });
        }
        // A window that cannot be parsed is REFUSED. Silently ignoring it would answer a different
        // question than the one asked, and the caller would believe the empty list.
        for (const [field, raw] of [["since", query.since], ["created_since", query.createdSince]] as const) {
          if (!raw) continue;
          const parsed = parseSince(raw);
          if (!parsed.ok) return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: parsed.why });
        }
        // Mark the caller's own row: it stays visible (you are part of the cockpit) but it is never a
        // send target, and saying so in the data is cheaper than making every reader remember.
        const marked = pool.map((s) => ({ ...summarize(s), ...(s.id === caller ? { self: true } : {}) }));
        const listed = listSessions(marked, query);
        return send(res, 200, {
          schema_version: COCKPIT_SCHEMA_VERSION,
          self: self ? summarize(self) : null,
          sessions: listed.rows,
          ...(listed.groups ? { groups: listed.groups } : {}),
          meta: {
            ...listed.meta,
            scope: wantArchived ? "archived only (--archived)" : query.all ? "live+cold+archived (--all)" : "live+cold, archived excluded",
          },
        });
      }
      /** `not_found` 与 `out_of_scope` 是两件事（#73）：前者是 id 打错了（这类 id 库里根本没有），
       *  后者是这条会话确实存在、只是不在本次调用的作用域里（例如已归档、又没带 --all）。
       *  压成同一个码，调用方按码分支时就分不清「我手滑」和「我被拒」。 */
      const refuseScope = (id: string): void => {
        const any = store.getSession(id);
        if (!any) return send(res, 404, { error: COCKPIT_ERRORS.notFound, id, message: `no such session: ${id}` });
        return send(res, 404, {
          error: COCKPIT_ERRORS.outOfScope,
          id,
          message: any.archivedAt ? "这条会话已归档 —— 加 --all，或先从 rail 里取消归档" : "这条会话不在本次调用的作用域里",
        });
      };
      if (url.pathname === "/api/cockpit/rename" && req.method === "POST") {
        const body = await readJson(req);
        const id = String(body.id ?? "");
        if (!id) return send(res, 400, { error: COCKPIT_ERRORS.badRequest });
        if (!rowOf(id)) return refuseScope(id);
        // Recorded as THIS session's doing (titleBy), so the operator can tell an agent-named
        // conversation from one they named. `auto` clears back to the generated title.
        const title = body.auto === true ? null : String(body.title ?? "").trim();
        if (body.auto !== true && !title) return send(res, 400, { error: COCKPIT_ERRORS.badRequest });
        try {
          const info = mgr.rename(id, title, caller);
          return send(res, 200, {
            schema_version: COCKPIT_SCHEMA_VERSION,
            renamed: true,
            id,
            name: info.title,
            titleBy: info.titleBy ?? null,
          });
        } catch (e) {
          return send(res, 404, { error: COCKPIT_ERRORS.outOfScope, message: String((e as Error)?.message ?? e) });
        }
      }
      if (url.pathname === "/api/cockpit/stage" && req.method === "POST") {
        // 会话标签的 agent 入口。Cockpit channel, not the operator's /api/sessions route: moving a
        // label is not destructive and is exactly the thing a session may do to ITSELF when the
        // operator told it to (「开工了」「我做完了」) — while `archive`/`delete` stay operator-only.
        const body = await readJson(req);
        const id = String(body.id ?? "");
        if (!id) return send(res, 400, { error: COCKPIT_ERRORS.badRequest });
        if (!rowOf(id)) return refuseScope(id);
        if (!isSessionStage(body.stage)) {
          return send(res, 400, {
            error: COCKPIT_ERRORS.badRequest,
            message: `stage wants unclassified|todo|doing|done, got ${JSON.stringify(body.stage ?? null)}`,
          });
        }
        try {
          const info = await mgr.setStage(id, body.stage, "cli");
          return send(res, 200, {
            schema_version: COCKPIT_SCHEMA_VERSION,
            id,
            stage: info.stage ?? "unclassified",
            stageSource: info.stageSource ?? null,
            stageAt: info.stageAt ?? null,
          });
        } catch (e) {
          return send(res, 404, { error: COCKPIT_ERRORS.outOfScope, message: String((e as Error)?.message ?? e) });
        }
      }
      if (url.pathname === "/api/cockpit/session" && req.method === "GET") {
        const id = url.searchParams.get("id") ?? "";
        const info = rowOf(id);
        if (!info) return send(res, 404, { error: COCKPIT_ERRORS.noSuchSession });
        const waiting = mgr.pendingFor(id).map((p) => ({
          requestId: p.requestId, title: p.toolCallTitle ?? p.kind ?? "请求",
          options: (p.options ?? []).map((o) => ({ id: o.optionId, name: o.name, kind: o.kind })),
        }));
        return send(res, 200, {
          schema_version: COCKPIT_SCHEMA_VERSION,
          session: summarize(info),
          plan: store.getPlan(id),
          pending: waiting,
          messages: tailMessages(cockpitMessageWindow(id), 0, undefined, store.messageCount(id)).meta,
        });
      }
      // ---- #125: CLI 的模型 / 上下文动作 ------------------------------------------
      // 网页继续走 WS 与浏览器 REST；这两条 cockpit 路由只做「鉴权 + 投影 + 稳定错误码」，真正改状态
      // 仍然只有 mgr.setModel / mgr.setContextLimit 两个方法。绝不在这里另起状态机。
      const MODEL_ROUTE = "/api/cockpit/session-model";
      const MODEL_DEFAULT_ROUTE = "/api/cockpit/model-default";
      const CONTEXT_ROUTE = "/api/cockpit/session-context";
      /** The ONLY budgets the web picker offers (issue #125). No "nearest tier" fallback: a caller
       *  that asked for 400k and got 512k would happily believe the wrong number was applied. */
      const CONTEXT_TIERS = [262144, 524288, 1048576] as const;
      const badBudget = (raw: unknown) => send(res, 400, {
        error: COCKPIT_ERRORS.badBudget,
        message: `context budget must be --256k (262144), --512k (524288), --1m (1048576) or --auto; got ${JSON.stringify(raw)}`,
        accepted: [...CONTEXT_TIERS],
      });
      /** Both routes read the SAME projection the web panel renders, and both answer the same envelope. */
      const modelContextAnswer = (id: string, info: SessionInfo) => send(res, 200, {
        schema_version: COCKPIT_SCHEMA_VERSION, id, ...modelContextOf(info),
        // #176: the receipt of THIS switch (scope / applied / pending / globalSaved / globalError) so
        // the CLI can report "pending until the next turn" or a failed profile save honestly.
        ...(info.modelSwitch ? { model_switch: info.modelSwitch } : {}),
      });
      /** #176: which backend row a session-less default query/set targets: the explicit `backend`
       *  when given (must exist), otherwise the first hermes row — the same fallback the cron and
       *  account-usage routes use. */
      const modelDefaultBackendOf = (raw: unknown): string | null => {
        const want = typeof raw === "string" ? raw.trim() : "";
        if (want) return (store.getBackend(want) ? want : null);
        return store.listBackends().find((r) => r.kind === "hermes")?.id ?? null;
      };
      if (url.pathname === MODEL_DEFAULT_ROUTE) {
        if (req.method === "GET") {
          const backend = modelDefaultBackendOf(url.searchParams.get("backend"));
          if (!backend) return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: `unknown backend: ${url.searchParams.get("backend") ?? ""}` });
          const profile = url.searchParams.has("profile") ? (url.searchParams.get("profile") ?? "") : undefined;
          try {
            const d = mgr.modelDefaultOf(backend, profile === undefined ? {} : { profile });
            return send(res, 200, { schema_version: COCKPIT_SCHEMA_VERSION, ...d });
          } catch (e) {
            return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: describeAcpError(e) });
          }
        }
        if (req.method === "POST") {
          const body = await readJson(req).catch(() => null);
          if (!body) return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: "malformed JSON body" });
          const modelId = String(body.modelId ?? "").trim();
          if (!modelId) return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: "modelId is required" });
          const backend = modelDefaultBackendOf(body.backend);
          if (!backend) return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: `unknown backend: ${String(body.backend ?? "")}` });
          if (body.profile !== undefined && body.profile !== null && typeof body.profile !== "string") {
            return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: "profile must be a string or null" });
          }
          try {
            const r = mgr.setModelDefault(backend, modelId,
              body.profile === undefined ? {} : { profile: body.profile === null ? "" : String(body.profile) });
            if (!r.ok) {
              return send(res, 409, {
                error: "model_default_refused",
                message: `profile default not changed (kept ${r.model ?? "unset"}): ${r.reason ?? "refused"}`,
                schema_version: COCKPIT_SCHEMA_VERSION, ...r,
              });
            }
            return send(res, 200, { schema_version: COCKPIT_SCHEMA_VERSION, ...r });
          } catch (e) {
            return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: describeAcpError(e) });
          }
        }
      }
      if (url.pathname === MODEL_ROUTE && req.method === "GET") {
        const id = url.searchParams.get("id") ?? "";
        if (!rowOf(id)) return refuseScope(id);
        // rowOf only authorises; its rail projection omits fields like modelContextLimit that the
        // budget priority needs. fullInfo() is the same object the web detail panel reads.
        return modelContextAnswer(id, mgr.fullInfo(id) ?? rowOf(id)!);
      }
      if (url.pathname === MODEL_ROUTE && req.method === "POST") {
        const body = await readJson(req).catch(() => null);
        if (!body) return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: "malformed JSON body" });
        const id = String(body.id ?? "");
        const modelId = String(body.modelId ?? "").trim();
        if (!id || !modelId) return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: "id and modelId are required" });
        if (!rowOf(id)) return refuseScope(id);
        const scope = body.scope === "global" || body.remember === true ? "global" : "session";
        if (body.scope !== undefined && body.scope !== "session" && body.scope !== "global") {
          return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: `scope must be "session" or "global", got ${JSON.stringify(body.scope)}` });
        }
        // #176: a BUSY session no longer answers target_busy — the pick is queued (pending) and
        // applied at the turn boundary; the answer says so via model_switch / pending_model.
        try {
          const info = await mgr.setModel(id, modelId, { scope });
          return modelContextAnswer(id, info);
        } catch (e) {
          const msg = describeAcpError(e);
          if (/no such session/.test(msg)) return send(res, 404, { error: COCKPIT_ERRORS.notFound, message: msg });
          return send(res, 400, {
            error: /unknown model|not found in this provider/i.test(msg) ? "unknown_model" : COCKPIT_ERRORS.badRequest,
            message: msg,
          });
        }
      }
      if (url.pathname === CONTEXT_ROUTE && req.method === "GET") {
        const id = url.searchParams.get("id") ?? "";
        if (!rowOf(id)) return refuseScope(id);
        // Same as MODEL GET: rowOf authorises, fullInfo supplies modelContextLimit for cold rows.
        return modelContextAnswer(id, mgr.fullInfo(id) ?? rowOf(id)!);
      }
      if (url.pathname === CONTEXT_ROUTE && req.method === "POST") {
        const body = await readJson(req).catch(() => null);
        if (!body) return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: "malformed JSON body" });
        const id = String(body.id ?? "");
        if (!id) return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: "id is required" });
        // `null` is --auto (clear); anything that is not one of the three tiers is refused here AND
        // in the CLI — the server must stay safe for a raw REST caller that never ran our CLI.
        const raw = body.budget;
        if (raw !== null && !CONTEXT_TIERS.some((t) => t === raw)) return badBudget(raw);
        if (!rowOf(id)) return refuseScope(id);
        if (mgr.isBusy(id)) return send(res, 409, targetBusyBody(id, false));
        try {
          const info = mgr.setContextLimit(id, raw as number | null, raw === null ? { forgetModel: true } : { remember: true });
          return modelContextAnswer(id, info);
        } catch (e) {
          const msg = String((e as Error)?.message ?? e);
          if (/no such session/.test(msg)) return send(res, 404, { error: COCKPIT_ERRORS.notFound, message: msg });
          return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: msg });
        }
      }
      if (url.pathname === "/api/cockpit/messages" && req.method === "GET") {
        const id = url.searchParams.get("id") ?? "";
        if (!rowOf(id)) return send(res, 404, { error: COCKPIT_ERRORS.noSuchSession });
        // v0.34.1: the only budget is the tail. `--full` is gone; reject the old REST spelling
        // instead of silently honouring a flag callers should stop using.
        if (url.searchParams.has("full")) {
          return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: "full is no longer supported; messages are complete by default" });
        }
        const tail = Number(url.searchParams.get("tail") ?? MESSAGES_TAIL_DEFAULT);
        // `role`/`user` (issue #76): the reader asks for a KIND, not the last N rows of anything.
        const rawRole = url.searchParams.get("role") ?? (url.searchParams.get("user") === "1" ? "user" : "");
        if (rawRole && !isMessageRole(rawRole)) {
          return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: `unknown role "${rawRole}" (one of ${MESSAGE_ROLES.join(", ")})` });
        }
        // #128: the source window must be the NEWEST rows, not the oldest 2000. Role filtering goes
        // into the SQL query (messagesLastKinds) so a sparse role still answers from the whole
        // transcript. `available` is the true total, `window` the rows actually read.
        const role = rawRole && isMessageRole(rawRole) ? rawRole : undefined;
        const out = tailMessages(
          cockpitMessageWindow(id, role), tail, role, store.messageCount(id),
        );
        return send(res, 200, { schema_version: COCKPIT_SCHEMA_VERSION, messages: out.rows, meta: out.meta });
      }
      if (url.pathname === "/api/cockpit/plan" && req.method === "GET") {
        const id = url.searchParams.get("id") ?? "";
        if (!rowOf(id)) return send(res, 404, { error: COCKPIT_ERRORS.noSuchSession });
        return send(res, 200, { schema_version: COCKPIT_SCHEMA_VERSION, plan: store.getPlan(id) });
      }
      if (url.pathname === "/api/cockpit/send" && req.method === "POST") {
        const body = await readJson(req);
        const to = String(body.to ?? "");
        const message = String(body.message ?? "").trim();
        if (!to || !message) return send(res, 400, { error: COCKPIT_ERRORS.badRequest });
        if (!writeOk) return send(res, 403, { error: COCKPIT_ERRORS.sendsDisabled });
        const target = rowOf(to);
        if (!target) return send(res, 404, { error: COCKPIT_ERRORS.outOfScope });
        // #41: a cold target used to end the conversation here. Waking is now EXPLICIT (`--wake`),
        // because it costs a process — but refusing every cold send made cross-session work
        // unusable, since the idle reaper keeps targets cold by design.
        const wantWake = body.wake === true;
        let woke = false;
        if (target.cold) {
          if (!wantWake) {
            return send(res, 409, {
              error: COCKPIT_ERRORS.targetCold,
              message: "the target has no running process; pass --wake (wake:true) to start it, then the message is delivered in the same call",
              wakeable: !target.archivedAt,
            });
          }
          try {
            await mgr.resume(to);
            woke = true;
          } catch (e) {
            return send(res, 409, { error: COCKPIT_ERRORS.wakeFailed, message: String((e as Error)?.message ?? e) });
          }
        }
        // NOT steering by DEFAULT: a cross-session message must never cut into a turn the OPERATOR
        // started — a busy target answers `target_busy` and the caller reports it as such.
        // 0.55.0: `--steer` (`steer: true`; `interrupt` is its pre-0.55.0 name) asks for the running
        // turn: the message is INSERTED into it through Hermes' own steer (no cancel, no new turn),
        // and only when there is nothing of ours to steer does the server fall back to cancel → wait
        // → new turn. Taking over is therefore always explicit in the command that did it.
        const wantSteer = body.steer === true || body.interrupt === true;
        // #59：`replyOnDone` = 「它跑完回我一声」。两种 send 现在都是**异步派活**：消息在回合
        // 开始就落库，命令只等「回合真的开始了」就回执，绝不等整轮跑完。带这个标志时额外把回合
        // 结束那一刻的通知登记下来，服务端随后往调用方会话投一条【完成回推】并唤醒它（#39 链子）。
        // 不带标志时只是没有那条回推，返回速度一样快——旧版 `await turn` 白等几十秒到几分钟，还
        // 会在超时后让人误以为没送达，已删除（送命令本身保留）。
        const wantReply = body.replyOnDone === true;
        // #133: the caller may state what "done" means. It rides the prompt's tail (the target is
        // told what is being measured) and comes back on the receipt; nothing here auto-evaluates
        // it — the status is still "the turn ended", the 判据 is a human anchor.
        const doneWhen = typeof body.doneWhen === "string" ? body.doneWhen.trim().slice(0, 200) : "";
        if (wantReply && !caller) {
          return send(res, 400, {
            error: COCKPIT_ERRORS.badRequest,
            message: "reply-on-done 只能由另一个会话发起（要有一个可以回推的 origin）；操作者模式下没人接这条通知",
          });
        }
        // 忙的目标照旧拒收：带 --reply-on-done 不等于可以插队，要插话仍然只有 --steer 一条路。
        if (wantReply && mgr.isBusy(to) && !wantSteer) {
          return send(res, 409, targetBusyBody(to));
        }
        if (wantReply && caller === to) {
          return send(res, 400, {
            error: COCKPIT_ERRORS.badRequest,
            message: "reply-on-done 不能发给自己：那是一次普通发言，回一条「你跑完了」只会变成乒乓",
          });
        }
        // 登记必须绑在**这一轮**上，而不是绑在会话上：先登记再 prompt，被旧式抢话取消掉的那一轮
        // 结束时会把后来的登记一起吞掉，调用方就永远收不到回执（review 实测的形状）。所以登记在
        // 「prompt 真的拿到话筒」那一刻发生，并带上它自己那一轮的编号 —— 忙时插话（steer）没有新回合，
        // 拿到的是**正在跑的那一轮**的编号（`#steerRunning` 会在回执前调 onTurnStarted）。
        let turnStartedSeq: number | null = null;
        let onTurnStarted: ((seq: number) => void) | null = null;
        const turnStarted = new Promise<void>((resolve) => { onTurnStarted = (seq) => { turnStartedSeq = seq; resolve(); }; });
        let didSteer = false;
        // 忙时插话有没有真的走 steer：没走到（带附件 / 不是我们起的回合 / 非 Hermes 网关）就退回
        // 旧的取消重开，回执照实说 interrupted:true；真插进去了才是 steered:true。
        const busyAtRequest = wantSteer && mgr.isBusy(to);
        let promptErr: unknown = null;
        try {
          // `origin` is not decoration: without it the target's page shows this as a message the
          // OPERATOR typed. With it the bubble says which session it came from.
          const origin = caller ? { sessionId: caller, title: scopeRows().find((s: SessionInfo) => s.id === caller)?.title ?? null } : undefined;
          const turn = mgr.prompt(to, doneWhen ? `${message}\n\n完成判据：${doneWhen}` : message, [], {
            steer: wantSteer,
            onSteered: () => { didSteer = true; },
            origin,
            // #123: a cross-session / CLI send that hits a lost turn settles automatically (discard +
            // a not-delivered receipt to the waiter) and is NEVER silently re-sent — the caller decides
            // to retry with full knowledge. Editor / REST prompts use mode "resend" instead.
            autoRecover: { mode: "settle" },
            // issue #120: provenance is model-bound metadata; `message` remains the user's words.
            ...(origin ? { surface: dispatchSurface(origin) } : {}),
            // 派活落一条边（拓扑面板）；操作者自己从页面发的普通消息 caller 为空，不记。
            originKind: caller ? "dispatch" : undefined,
            // 两种 send 都要知道「回合何时真的开始」：这是唯一还要等的时刻（启动失败要报出来），
            // 之后整轮在后台自然跑完，命令不再被绑住。
            onTurnStarted: (seq: number) => onTurnStarted?.(seq),
          });
          // 只等到「回合真的开始了」——那正是要消灭的那段长等待之外的全部代价。
          // 回合启动前的失败（没抢到话筒、目标进程死了、空 prompt）必须报失败，不能回 delivered。
          // 两条路径共用这段：带标志的多登一条回推，不带标志的到这就回执。
          const started = await Promise.race([
            turnStarted.then(() => true),
            turn.then(() => false, (e) => { promptErr = e; return false; }),
          ]);
          if (!started) {
            const why = String((promptErr as Error)?.message ?? promptErr ?? "turn did not start");
            if (why.includes("turn already running")) return send(res, 409, targetBusyBody(to));
            // #122: keep the stable code on the wire — the CLI and the modal both key off it.
            if (promptErr instanceof SessionUnavailable && promptErr.code === "lost_turn") {
              return send(res, 409, { error: promptErr.message, code: promptErr.code });
            }
            return send(res, 409, { error: why });
          }
          if (wantReply) {
            const replyId = mgr.expectTurnReply(to, {
              origin: caller!,
              originTitle: scopeRows().find((s: SessionInfo) => s.id === caller)?.title ?? null,
              turnSeq: turnStartedSeq,
              // #93-2：**登记时刻**固化「派的是哪一笔活」。投递时刻再取任何会话级元数据都会漂。
              brief: briefOf(message),
              doneWhen: doneWhen || null,
            });
            // 回合结束会由 #settleTurnReplies 投递。这里兜的是「回合开过之后 prompt 才抛错」——
            // 那条路径的 settle 可能早于本次登记（登记是微任务之后才落地的），所以不能靠它：
            // 明确投一条失败回推，否则调用方等一个永远不会来的回执。
            void turn.catch((e) => mgr.failTurnReply(to, replyId, String((e as Error)?.message ?? e)));
            // The registration is the dot (see `dispatchedBy`): announce it now so the caller's rail
            // row shows the handoff immediately instead of on the next unrelated event.
            emit(sessionsEvent());
            return send(res, 200, {
              delivered: true, to, code: "delivered", reply_on_done: true,
              ...(woke ? { delivered_after_wake: true } : {}),
              ...(didSteer ? { steered: true } : {}),
              ...(!didSteer && busyAtRequest ? { interrupted: true } : {}),
            });
          }
          // 普通 send 不再 `await turn`：消息已在回合开始落库，命令到此就返回。回合在后台
          // 自然跑完；吞掉之后的 rejection，避免整轮结束时的失败变成 unhandled rejection
          // （没有回推登记可投，调用方看到的 delivered 只代表「收到并开始了一轮」）。
          void turn.catch(() => {});
        } catch (e) {
          const why = String((e as Error)?.message ?? e);
          if (why.includes("turn already running")) return send(res, 409, targetBusyBody(to));
          if (e instanceof SessionUnavailable && e.code === "lost_turn") {
            return send(res, 409, { error: e.message, code: e.code });
          }
          return send(res, 409, { error: why });
        }
        return send(res, 200, {
          delivered: true, to, code: "delivered",
          ...(woke ? { delivered_after_wake: true } : {}),
          ...(didSteer ? { steered: true } : {}),
          ...(!didSteer && busyAtRequest ? { interrupted: true } : {}),
        });
      }
      if (url.pathname === "/api/cockpit/create" && req.method === "POST") {
        const body = await readJson(req);
        if (!writeOk) return send(res, 403, { error: COCKPIT_ERRORS.sendsDisabled });
        const backendRaw = String(body.backend ?? "").trim();
        // Same resolution as the operator's own "+" (POST /api/sessions): a registry row wins, a
        // builtin id still resolves. An empty backend means "the one this cockpit would default to",
        // which is what a caller that does not care should get instead of an error.
        const beRow = backendRaw ? store.getBackend(backendRaw) : null;
        const backend = backendRaw
          ? (beRow || Object.prototype.hasOwnProperty.call(BACKENDS, backendRaw) ? (backendRaw as BackendId) : null)
          : (store.listBackends()[0]?.id as BackendId | undefined) ?? null;
        if (!backend) {
          return send(res, 400, {
            error: "unknown backend",
            message: `unknown backend: ${backendRaw}`,
            backends: store.listBackends().map((b) => b.id),
          });
        }
        let cwd = String(body.cwd ?? "").trim();
        if (!cwd || cwd === "~") cwd = homedir();
        else if (cwd.startsWith("~/")) cwd = path.join(homedir(), cwd.slice(2));
        if (!cwd) return send(res, 400, { error: "bad_request", message: "cwd is required: which directory should the new session work in?" });
        if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
          return send(res, 400, { error: "bad_cwd", message: `cwd not a directory: ${cwd}` });
        }
        try {
          const info = await mgr.create(backend, cwd, body.title ? String(body.title) : undefined);
          // 谁建的这条会话：拓扑面板靠它把「agent 自己开的子会话」挂到父节点下。操作者用 `+`
          // 建的走 `/api/sessions`，那里没有 caller，也就没有边 —— 不猜。
          if (caller) store.recordEdge(caller, info.id, "spawn");
          emit(sessionsEvent());
          // The same row shape `session show` answers with, so a caller can use the new id at once.
          return send(res, 201, { schema_version: COCKPIT_SCHEMA_VERSION, session: summarize(info) });
        } catch (e) {
          return send(res, 409, { error: "create_failed", message: String((e as Error)?.message ?? e) });
        }
      }
      if (url.pathname === "/api/cockpit/stop" && req.method === "POST") {
        const body = await readJson(req);
        const id = String(body.id ?? "");
        if (!id) return send(res, 400, { error: COCKPIT_ERRORS.badRequest });
        // Stopping is as costly as starting (it throws away a turn in flight), so it answers to the
        // same switch. `close` is the only command in this channel that ends a PROCESS; when the
        // target is already cold there is nothing to end and the answer says so rather than
        // pretending. Deliberately NOT DELETE /api/sessions/:id: for a cold row that route PURGES the
        // transcript, and no cross-session caller gets to delete the operator's history.
        if (!writeOk) return send(res, 403, { error: COCKPIT_ERRORS.sendsDisabled });
        const target = rowOf(id);
        if (!target) return refuseScope(id);
        if (body.close === true) {
          if (target.cold) return send(res, 200, { schema_version: COCKPIT_SCHEMA_VERSION, id, closed: false, already_cold: true });
          await mgr.closeSession(id);
          emit(sessionsEvent());
          return send(res, 200, { schema_version: COCKPIT_SCHEMA_VERSION, id, closed: true });
        }
        // 停是操作者对「会话」的动作，不是对起那一轮的人的动作（#107/#108）：冷槽位也占着租约时，
        // manager 会先把 viewer 叫起来再停；停完只认租约，没清就回答 unconfirmed —— 这一层不许把
        // 「发出去了」说成「停了」。
        // #151: the stop carries its ACTOR — an agent session calling `session stop` is a session
        // termination (named on the receipt), an operator-mode call is the user.
        const stopBy = caller
          ? { kind: "session" as const, id: caller, title: rowOf(caller)?.title ?? null }
          : { kind: "user" as const };
        const outcome = await mgr.stopTurn(id, stopBy);
        // 叫起来过就该广播：rail 要靠它知道多了一个 live 槽位，哪怕这一停没确认（review D8）。
        if (outcome.status === "stopped" || outcome.woke) emit(sessionsEvent());
        if (outcome.status !== "stopped") {
          console.log(`[hermes-studio] cockpit stop ${id}: ${outcome.status}${outcome.woke ? " (woke the slot first)" : ""}`);
        }
        return send(res, 200, {
          schema_version: COCKPIT_SCHEMA_VERSION,
          id,
          stopped: outcome.status === "stopped",
          ...(outcome.woke ? { woke: true } : {}),
          ...(outcome.status === "nothing_running"
            ? { message: "no turn was running — nothing to interrupt" }
            : {}),
          // Delivered outranks the clock (#109): a hard interrupt lands at the turn's boundary —
          // the tool call in flight has to return first — so "not gone within 2.5 s" is the normal
          // shape of a successful stop, not evidence against it. `cancel_unconfirmed` is now used
          // only when nothing reached the agent at all.
          ...(outcome.status === "stopping"
            ? {
                code: "cancel_pending",
                message:
                  "the stop has been delivered — the turn ends at its next step (a few seconds while " +
                  "the current tool call wraps up; it is not a verdict that it kept running)",
              }
            : {}),
          ...(outcome.status === "unconfirmed"
            ? {
                code: "cancel_unconfirmed",
                message: "the stop could not be delivered to the agent — nothing was interrupted",
              }
            : {}),
        });
      }
      // 0.39.0: session replies list / cancel —— 查/取消跨会话 --reply-on-done 的挂起登记。
      // agent 只看/取消自己发起的（origin === caller），操作者（?all=1 / 无 caller）看全部。
      if (url.pathname === "/api/cockpit/replies" && req.method === "GET") {
        // `--all` 是操作者专属：普通 agent 拿着自己的 token 也不能靠 ?all=1 提权看别人的登记。
        // isOperator 由 loopback + <DATA>/auth.token 的机器令牌判定（见上方 990 行）。
        const all = url.searchParams.get("all") === "1" && isOperator;
        const origin = all || !caller ? null : caller;
        const rows = mgr.listTurnReplies(origin).map((r) => {
          const target = rowOf(String(r.target));
          return { ...r, targetTitle: target?.title ?? r.targetTitle };
        });
        return send(res, 200, { schema_version: COCKPIT_SCHEMA_VERSION, replies: rows, count: rows.length });
      }
      if (url.pathname === "/api/cockpit/replies" && req.method === "POST") {
        // cancel 会给发起方投一条【完成回推】（起进程 / 注入完成帧），是写动作，和 send 同闸。
        if (!writeOk) return send(res, 403, { error: COCKPIT_ERRORS.sendsDisabled });
        const body = await readJson(req);
        if (!body) return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: "malformed JSON body" });
        const id = String(body.id ?? "");
        if (!id) return send(res, 400, { error: COCKPIT_ERRORS.badRequest, message: "id is required" });
        // #164 R5: the target session may silently settle a registration hung on its own turn —
        // end it without posting any receipt to the origin (no 「已取消」 noise either).
        if (body.settle === true) {
          const result = mgr.settleTurnReply(id, caller || null);
          if (result.status === "forbidden") {
            return send(res, 403, {
              error: COCKPIT_ERRORS.outOfScope,
              message: "only the target session (or the operator) may silently settle a registration",
            });
          }
          return send(res, 200, {
            schema_version: COCKPIT_SCHEMA_VERSION,
            settled: result.status === "settled",
            already: result.status === "already",
            ...(result.row ? { reply: result.row } : {}),
          });
        }
        // agent 只能取消自己发起的；caller 为空是操作者，可取消任意一条。
        const result = mgr.cancelTurnReply(id, caller || null);
        if (result.status === "forbidden") {
          return send(res, 403, {
            error: COCKPIT_ERRORS.outOfScope,
            message: "this reply belongs to another session; an agent may only cancel its own",
          });
        }
        return send(res, 200, {
          schema_version: COCKPIT_SCHEMA_VERSION,
          cancelled: result.status === "cancelled",
          already: result.status === "already",
          ...(result.row ? { reply: result.row } : {}),
        });
      }
      if (url.pathname === "/api/cockpit/wake" && req.method === "POST") {
        const body = await readJson(req);
        const id = String(body.id ?? "");
        if (!id) return send(res, 400, { error: COCKPIT_ERRORS.badRequest });
        // Same gate as send (#41): waking is what makes a send possible, so the two answers must
        // never disagree about whether an agent may pull another session's process up.
        if (!writeOk) return send(res, 403, { error: COCKPIT_ERRORS.sendsDisabled });
        const target = rowOf(id);
        if (!target) return refuseScope(id);
        if (!target.cold) return send(res, 200, { schema_version: COCKPIT_SCHEMA_VERSION, woke: false, already_live: true, id });
        try {
          const info = await mgr.resume(id);
          return send(res, 200, { schema_version: COCKPIT_SCHEMA_VERSION, woke: true, id, status: info.status });
        } catch (e) {
          return send(res, 409, { error: COCKPIT_ERRORS.wakeFailed, message: String((e as Error)?.message ?? e) });
        }
      }
      return send(res, 404, { error: "unknown cockpit command" });
    }

    if (url.pathname === "/api/plan/mcp" && req.method === "POST") {
      const ip = clientIp(req);
      if (!LOOPBACK_IPS.has(ip)) return send(res, 403, { error: "the plan tool is loopback-only" });
      const body = await readJson(req);
      const token = String(req.headers["x-studio-plan-token"] ?? "");
      const sessionId = String(body.session ?? "");
      if (body.op === "read") {
        const out = mgr.planForMcp(sessionId, token);
        return out.ok ? send(res, 200, { plan: out.plan }) : send(res, 403, { error: out.error });
      }
      if (body.op === "update") {
        const out = mgr.writePlanFromMcp(sessionId, token, {
          items: body.items, title: body.title, explanation: body.explanation,
        });
        if (!out.ok) return send(res, 403, { error: out.error });
        return send(res, 200, { accepted: out.accepted, reason: out.reason, plan: out.plan });
      }
      if (body.op === "clear") {
        const out = mgr.clearPlanFromMcp(sessionId, token);
        if (!out.ok) return send(res, 403, { error: out.error });
        return send(res, 200, { accepted: out.accepted, cleared: out.cleared, reason: out.reason, plan: out.plan });
      }
      return send(res, 400, { error: "op must be 'read', 'update' or 'clear'" });
    }

    // ---- outer lock: optional HTTP Basic, in front of EVERYTHING (static, /healthz,
    // /api, login page). This is the layer that a public tunnel needs, because a
    // tunnel's own "auth_pass" does not necessarily gate HTTP (see auth.ts).
    if (!auth.verifyBasic(req.headers.authorization)) {
      res.writeHead(401, auth.basicChallenge());
      return res.end(`${getBrand().name}: authentication required\n`);
    }

    // ---- the root CA, behind the operator login too -------------------------------------
    // `GET /api/tls`         what the cert is (subject, validity, SHA-256 fingerprint) so the
    //                        settings card can show it before you download anything;
    // `GET /api/tls/ca.crt`  the DER the phone/Mac installs. DER + `application/x-x509-ca-cert`
    //                        is what makes iOS/macOS open the *profile install* flow on a plain
    //                        tap — serve it as text/plain or octet-stream and iOS just shows text.
    // Nothing here reads a key: this is the certificate, which is public material by design.
    if (url.pathname === "/api/tls" || url.pathname === "/api/tls/ca.crt") {
      if (!auth.authenticate(req.headers, url)) return send(res, 401, { error: "login required" });
      if (!fs.existsSync(CA_FILE)) return send(res, 404, { error: "no ca configured", path: CA_FILE });
      let cert: X509Certificate;
      try { cert = new X509Certificate(fs.readFileSync(CA_FILE)); }
      catch (e) { return send(res, 500, { error: `ca is not a certificate: ${(e as Error).message}` }); }
      if (url.pathname === "/api/tls/ca.crt") {
        res.writeHead(200, {
          "content-type": "application/x-x509-ca-cert",
          "content-length": String(cert.raw.length),
          "content-disposition": 'attachment; filename="hermes-studio-ca.crt"',
          "cache-control": "no-store",
        });
        return res.end(cert.raw);
      }
      return send(res, 200, {
        ok: true,
        hasCA: true,
        subject: cert.subject.replace(/\n/g, ", "),
        issuer: cert.issuer.replace(/\n/g, ", "),
        notBefore: cert.validFrom,
        notAfter: cert.validTo,
        fingerprint256: cert.fingerprint256,
        bytes: cert.raw.length,
        selfSigned: cert.subject === cert.issuer,
      });
    }

    // ---- 工作播报 diagnostics (issues #23/#24) ------------------------------------------
    // What the hub is watching and what it spawned. Operator-only, read-only, no secrets: this is
    // the answer to 「它有没有在看这个会话 / 观察员还活着吗」 that used to require reading logs.
    if (url.pathname === "/api/observer" && req.method === "GET") {
      if (!auth.authenticate(req.headers, url)) return send(res, 401, { error: "login required" });
      const o = getSettings().observer;
      return send(res, 200, {
        enabled: o.enabled,
        intervalSec: o.intervalSec,
        throttleSec: o.throttleSec,
        observers: hub?.observerIds() ?? [],
        watches: hub?.debug() ?? [],
        ticks: hub?.ticks() ?? 0,
      });
    }

    // ---- 会话级喇叭档位 (issue #68) -------------------------------------------------------
    // The horn in the corner belongs to the conversation it was switched on in: turning it on in one
    // session used to make EVERY session start reading aloud. The global `prefs.speakMode` is now the
    // DEFAULT layer — a session without its own row inherits it, which is the whole compatibility
    // story (nothing changes for anyone who never touched a horn).
    if (url.pathname === "/api/speak-modes" && req.method === "GET") {
      if (!auth.authenticate(req.headers, url)) return send(res, 401, { error: "login required" });
      const p = getSettings().prefs;
      const o = getSettings().observer;
      return send(res, 200, {
        sessions: allSessionSpeak(),
        defaults: { mode: p.speakMode, intervalSec: o.intervalSec },
        // The observer is an ACP process that spends tokens, so a beat on it cannot fire while that
        // section is off — the menu has to say so instead of showing a tickmark (#69 §1).
        observerEnabled: o.enabled,
      });
    }
    // 一个会话的档位：GET 解析，PUT 写会话行，DELETE 回到「跟全局默认走」。
    const speakRoute = /^\/api\/sessions\/([\w.-]+)\/speak$/.exec(url.pathname);
    if (speakRoute) {
      if (!auth.authenticate(req.headers, url)) return send(res, 401, { error: "login required" });
      const sid = speakRoute[1];
      if (req.method === "GET") {
        return send(res, 200, { speak: resolveSpeak(sid, { mode: getSettings().prefs.speakMode, intervalSec: getSettings().observer.intervalSec }) });
      }
      if (req.method === "PUT" || req.method === "POST") {
        const body = await readJson(req);
        const mode = String(body.mode ?? "");
        if (mode !== "off" && mode !== "reply" && mode !== "brief") {
          return send(res, 400, { error: `invalid mode: ${JSON.stringify(body.mode)}` });
        }
        const intervalSec = Number(body.intervalSec ?? 0);
        if (!Number.isFinite(intervalSec) || intervalSec < 0 || intervalSec > SPEAK_INTERVAL_MAX) {
          return send(res, 400, { error: `invalid intervalSec: ${JSON.stringify(body.intervalSec)}` });
        }
        const speak = setSessionSpeak(sid, mode, intervalSec);
        // 档位离开 brief 就是收尾 (#69 §2): the observer is a whole ACP process, and waiting for the
        // idle reaper would be five more minutes of paying for a feature that was just switched off.
        hub?.onPolicyChanged();
        return send(res, 200, {
          speak,
          resolved: resolveSpeak(sid, { mode: getSettings().prefs.speakMode, intervalSec: getSettings().observer.intervalSec }),
        });
      }
      if (req.method === "DELETE") {
        // 回到默认层。删掉这一行而不是写 off：写 off 会让它永远不再继承默认。
        clearSessionSpeak(sid);
        hub?.onPolicyChanged();
        return send(res, 200, {
          resolved: resolveSpeak(sid, { mode: getSettings().prefs.speakMode, intervalSec: getSettings().observer.intervalSec }),
        });
      }
      return send(res, 405, { error: "method not allowed" });
    }

    // ---- the phone's onboarding page + the APK, both behind the operator login ----------
    // The pairing code lives on this page, so it is NOT public: an unauthenticated visitor is
    // sent to the login screen (the SPA at /) and comes back with a session cookie.
    if (url.pathname === "/notify" || url.pathname === "/notify/" || url.pathname === `/${APK_NAME}` || url.pathname === `/${APK_LEGACY_NAME}`) {
      const who = auth.authenticate(req.headers, url);
      if (!who) {
        res.writeHead(302, { location: "/" });
        return res.end("login required\n");
      }
      if (url.pathname === `/${APK_NAME}` || url.pathname === `/${APK_LEGACY_NAME}`) {
        if (!fs.existsSync(APK_FILE)) return send(res, 404, { error: "no apk built yet" });
        res.writeHead(200, {
          "content-type": "application/vnd.android.package-archive",
          "content-length": String(fs.statSync(APK_FILE).size),
          "content-disposition": `attachment; filename="${APK_NAME}"`,
          "cache-control": "no-store",
        });
        fs.createReadStream(APK_FILE).pipe(res);
        return undefined;
      }
      const secure = Boolean((req.socket as { encrypted?: boolean }).encrypted)
        || String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https";
      const host = String(req.headers.host ?? "localhost");
      const origin = `${secure ? "https" : "http"}://${host}`;
      const pairUri = `hermes-studio://pair?u=${encodeURIComponent(origin)}&c=${notify.code}`;
      const apkPath = APK_FILE;
      const apkSize = fs.existsSync(apkPath) ? `${(fs.statSync(apkPath).size / 1048576).toFixed(1)} MB` : "尚未构建";
      const rows = notify.devices().map((d) =>
        `<tr><td>${d.name}</td><td>${d.platform} ${d.sdkInt}</td><td>${d.capabilities.join(" ")}</td>` +
        `<td>${d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : "—"}</td></tr>`).join("");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(`<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${htmlEscape(getBrand().name)} 手机通知</title>
<style>body{font:15px/1.6 -apple-system,system-ui,sans-serif;margin:24px auto;max-width:40em;padding:0 16px}
code{background:#f2f2ef;padding:3px 7px;border-radius:5px;word-break:break-all;font-size:13px}
button{font:inherit;padding:7px 12px;margin:4px 6px 4px 0;border-radius:8px;border:1px solid #ccc;background:#fff}
td{padding:3px 12px 3px 0;font-size:12px;font-family:ui-monospace,monospace}
h1{font-size:20px} h3{font-size:15px;margin-top:28px} li{margin:6px 0}</style>
<h1>手机通知（Android 伴侣）</h1>
<ol>
<li>装 App：<a href="/${APK_NAME}">${APK_NAME}</a> (${apkSize})<br>
    <small>手机浏览器会提示"安装未知应用"，允许一次即可。${fs.existsSync(apkPath) ? `<br>sha256 <code>${createHash("sha256").update(fs.readFileSync(apkPath)).digest("hex")}</code>` : ""}</small></li>
<li>打开 App，把这一行粘进首屏（或直接填地址 ${origin} + 你的用户名密码）：<br>
    <code id="uri">${pairUri}</code>
    <button onclick="navigator.clipboard.writeText(document.getElementById('uri').textContent)">复制</button></li>
<li>授予通知权限。上岛（灵动岛）两条路：<b>Android 16</b> 打开 App 里那个「实时动态」系统开关；
    <b>小米/澎湃</b>点 App 里的「小米焦点通知权限」看是否放行（澎湃默认不给三方应用焦点通知，不放行就只有普通通知）。</li>
<li>折叠屏（MIX Fold 4 之类）：展开/合上都会自适应——外屏单栏、内屏双栏，正在填的表单不会丢。</li>
<li>手机用蜂窝网连不上：多半是 safe-nat 白名单没放行（表现是连接被重置，或运营商代理伪装成 502）。
    在 <code>http://i207f47592.wicp.vip:10086</code> 面板「白名单 → 当前访问者 → 加入白名单」把自己加上。</li>
</ol>
<p><button onclick="post('/api/notify/probe')">发一条探针通知到我的手机</button>
   <button onclick="post('/api/notify/pair-code/rotate').then(()=>location.reload())">换一个配对码</button></p>
<h3>已配对设备</h3>
<table>${rows || "<tr><td>（还没有设备配对）</td></tr>"}</table>
<p style="color:#888;font-size:12px">配对码 <b>${notify.code}</b> · 服务端 ${origin}</p>
<script>
async function post(path){const r=await fetch(path,{method:'POST'});alert(r.ok?'已发送':'失败 '+r.status)}
</script>`);
    }

    // ---- auth gate. Everything under /api except the login/me endpoints is
    // closed; the SPA shell, its assets and /healthz stay public so the login
    // page itself can load (the browser has no cookie yet at that point).
    if (auth.requiresAuth(url.pathname)) {
      const who = auth.authenticate(req.headers, url);
      if (!who) {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "unauthorized", authRequired: true }));
      }
      (req as IncomingMessage & { principal?: auth.AuthPrincipal }).principal = who;
      if (who?.readOnly && !["GET", "HEAD", "OPTIONS"].includes(String(req.method ?? "GET").toUpperCase())) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "read-only role: mutations are disabled" }));
        return;
      }
    }

    // Web IDE bridge (issue #77). Placed AFTER the gate on purpose — that is what makes the proxy
    // inherit the operator's cookie instead of needing an auth path of its own. When
    // HERMES_STUDIO_IDE_UPSTREAM is unset it costs one string compare and answers only /api/ide/status.
    if (await ide.handleHttp(req, res, url)) return;

    if (url.pathname === "/api/auth/me" && req.method === "GET") {
      const who = auth.authenticate(req.headers, url);
      const st = auth.status(); // live: the operator can change these while the app is up
      return send(res, 200, {
        authEnabled: st.enabled,
        authenticated: Boolean(who),
        readOnly: Boolean(who?.readOnly),
        kind: who?.kind ?? null,
        username: who?.username ?? null,
        // the account the cockpit would accept right now (what the settings page shows)
        configuredUsername: st.username,
        credentialSource: st.source,
        minPasswordLen: auth.MIN_PASSWORD_LEN,
        expiresAt: who?.expiresAt ?? null,
        usingDefaultPassword: st.usingDefaultPassword,
      });
    }
    if (url.pathname === "/api/auth/login" && req.method === "POST") {
      const secure = auth.isSecureRequest(req.headers);
      const body = await readJson(req);
      const username = String(body.username ?? "");
      const password = String(body.password ?? "");
      const ip = clientIp(req);
      const gate = auth.loginAllowed(ip);
      if (!gate.allowed) {
        // 429 so the UI can say "slow down" rather than "wrong password"
        res.writeHead(429, { "content-type": "application/json", "retry-after": String(Math.ceil(gate.retryAfterMs / 1000)) });
        return res.end(JSON.stringify({ error: "too_many_attempts", retryAfterMs: gate.retryAfterMs }));
      }
      if (!auth.verifyCredentials(username, password)) {
        auth.recordLoginFailure(ip);
        const left = auth.loginLimits().maxFails;
        const after = auth.loginAllowed(ip);
        console.warn(`[hermes-studio] failed login for "${username}" from ${ip}${after.allowed ? "" : " (locked out)"}`);
        return send(res, 401, { error: "bad_credentials", hint: `username/password rejected (limit ${left} tries per IP)` });
      }
      auth.recordLoginSuccess(ip);
      const st = auth.status();
      const { value, expiresAt } = auth.issueSession(st.username, Date.now(), { ip, ua: String(req.headers["user-agent"] ?? "") });
      console.log(`[hermes-studio] login ok: ${st.username} from ${ip}`);
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": auth.sessionCookie(value, Math.floor(st.sessionTtlMs / 1000), secure),
      });
      return res.end(JSON.stringify({ username: st.username, expiresAt, usingDefaultPassword: st.usingDefaultPassword }));
    }
    if (url.pathname === "/api/auth/credentials" && req.method === "POST") {
      // Behind the same gate as the rest of /api (it is not in PUBLIC_API), so a caller
      // here already holds a session or the machine token — yet the change still demands
      // the current password: handing the cockpit over deserves a second proof.
      const body = await readJson(req);
      const out = auth.changeCredentials({
        currentPassword: String(body.currentPassword ?? ""),
        username: body.username === undefined ? undefined : String(body.username),
        newPassword: body.newPassword === undefined || body.newPassword === null ? undefined : String(body.newPassword),
      });
      if (!out.ok) return send(res, out.status, { error: out.error });
      console.log(`[hermes-studio] credentials changed: user "${out.username}" (epoch ${out.epoch}) from ${clientIp(req)}`);
      // every older cookie is dead now (the epoch moved) — hand this caller a fresh one
      const st = auth.status();
      const { value, expiresAt } = auth.issueSession(st.username, Date.now(), { ip: clientIp(req), ua: String(req.headers["user-agent"] ?? "") });
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": auth.sessionCookie(value, Math.max(1, Math.floor((expiresAt - Date.now()) / 1000)), auth.isSecureRequest(req.headers)),
      });
      return res.end(JSON.stringify({
        ok: true,
        username: st.username,
        credentialSource: st.source,
        usingDefaultPassword: st.usingDefaultPassword,
        expiresAt,
      }));
    }
    if (url.pathname === "/api/auth/sessions" && req.method === "GET") {
      const who = (req as IncomingMessage & { principal?: auth.AuthPrincipal }).principal;
      return send(res, 200, {
        sessions: auth.listSessions(who?.jti),
        ttlMs: auth.sessionTtlMs(),
      });
    }
    if (url.pathname === "/api/auth/sessions/revoke" && req.method === "POST") {
      const body = await readJson(req);
      const jti = String(body.jti ?? "");
      const who = (req as IncomingMessage & { principal?: auth.AuthPrincipal }).principal;
      if (jti && jti === who?.jti) {
        // revoking yourself is "log out", not "kick this device" — say so instead of
        // silently leaving the browser holding a dead cookie
        return send(res, 400, { error: "that is this session — use log out" });
      }
      if (!auth.revokeSessionById(jti)) return send(res, 404, { error: "no such session" });
      console.log(`[hermes-studio] session revoked: ${jti} from ${clientIp(req)}`);
      return send(res, 200, { ok: true });
    }
    if (url.pathname === "/api/auth/sessions/revoke-others" && req.method === "POST") {
      const who = (req as IncomingMessage & { principal?: auth.AuthPrincipal }).principal;
      const count = auth.revokeOtherSessions(who?.jti);
      console.log(`[hermes-studio] logged out ${count} other session(s), asked by ${clientIp(req)}`);
      return send(res, 200, { ok: true, count });
    }
    if (url.pathname === "/api/auth/locked-ips" && req.method === "GET") {
      return send(res, 200, { locks: auth.listIpLocks(), maxFails: auth.loginLimits().maxFails, lockMs: auth.loginLimits().lockMs });
    }
    if (url.pathname === "/api/auth/locked-ips" && req.method === "DELETE") {
      const ip = String(url.searchParams.get("ip") ?? "").trim();
      if (ip) {
        const known = auth.unlockIp(ip);
        if (!known) return send(res, 404, { error: "that IP is not locked" });
        console.log(`[hermes-studio] lock lifted for ${ip} (asked by ${clientIp(req)})`);
        return send(res, 200, { ok: true, ip });
      }
      const count = auth.unlockAllIps();
      console.log(`[hermes-studio] all login locks lifted (${count}) by ${clientIp(req)}`);
      return send(res, 200, { ok: true, count });
    }
    if (url.pathname === "/api/auth/logout" && req.method === "POST") {
      // Revoke, don't just clear: see auth.revokeSession
      const cookie = auth.parseCookies(String(req.headers.cookie ?? ""))[auth.AUTH_COOKIE_NAME];
      const revoked = auth.revokeSession(cookie);
      console.log(`[hermes-studio] logout from ${clientIp(req)}${revoked ? "" : " (no live session)"}`);
      res.writeHead(200, { "content-type": "application/json", "set-cookie": auth.clearedCookie(auth.isSecureRequest(req.headers)) });
      return res.end(JSON.stringify({ ok: true, revoked }));
    }
    if (url.pathname === "/healthz") {
      // #143: the skill channel's liveness IS health. A box where the plugin never got enabled is
      // indistinguishable from a working one from the outside — the CLI fallback keeps every
      // documented command answering — so say it here rather than leaving it in a boot log line.
      // The label carries no path and no secret, which keeps this public endpoint harmless.
      return send(res, 200, {
        ok: true, ts: Date.now(), backends: store.listBackends().map((r) => r.id),
        agentEnv: agentEnvHealth, brand: BRAND.name,
      });
    }
    // ---- backend registry (M6) --------------------------------------------------------------
    // A row says which COMMAND, which HERMES_HOME and which profile a slot spawns with; `plan`
    // resolves the home the same way the spawn does, so the panel shows the real path (a row
    // with no home of its own runs against the operator's own ~/.hermes).
    if (url.pathname === "/api/backends" && req.method === "GET") {
      return send(
        res,
        200,
        store.listBackends().map((row) => {
          const plan = planFor(row);
          return {
            id: row.id, label: row.label, kind: row.kind, cmd: row.cmd, args: row.args,
            env: Object.keys(row.env ?? {}), home: plan.home, profile: row.profile,
            cwd: row.cwd, notes: row.notes, builtin: row.builtin,
            // Which channel carries this backend's plan (P1). Sent with the list because the
            // settings page shows it next to the row: it is the one declaration an operator may
            // want to flip when an agent gains (or loses) native plan support.
            nativePlanSource: row.nativePlanSource,
            // Which permission mode a NEW session from this row starts in (null = the agent's own
            // default); the settings page edits it next to the other row declarations.
            defaultMode: row.defaultMode,
            warnings: rowWarnings(row),
            health: row.health, handshake: row.handshake,
          };
        }),
      );
    }
    if (url.pathname === "/api/backends" && req.method === "POST") {
      const body = (await readJson(req)) as Record<string, unknown>;
      const { row, error } = coerceRow(body);
      if (!row) return send(res, 400, { error });
      if (store.getBackend(row.id)) return send(res, 409, { error: `backend ${row.id} already exists` });
      store.upsertBackend(row);
      const plan = planFor(row);
      return send(res, 201, { ok: true, id: row.id, warnings: rowWarnings(row) });
    }
    const beMatch = url.pathname.match(/^\/api\/backends\/([\w.-]+)(\/.*)?$/);
    if (beMatch) {
      const beId = beMatch[1];
      const beSub = beMatch[2] ?? "";
      const existing = store.getBackend(beId);
      if (!existing) return send(res, 404, { error: `unknown backend: ${beId}` });
      if (req.method === "GET" && beSub === "") {
        const plan = planFor(existing);
        return send(res, 200, { ...existing, home: plan.home, warnings: rowWarnings(existing) });
      }
      if ((req.method === "PATCH" || req.method === "PUT") && beSub === "") {
        const body = (await readJson(req)) as Record<string, unknown>;
        const { row, error } = coerceRow({ ...body, id: beId }, existing);
        if (!row) return send(res, 400, { error });
        store.upsertBackend(row);
        const plan = planFor(row);
        return send(res, 200, { ok: true, id: row.id, warnings: rowWarnings(row) });
      }
      if (req.method === "DELETE" && beSub === "") {
        // A row that OPEN sessions still name must stay: deleting it would leave them pointing
        // at nothing and still expected to resume. Closed (archived) sessions keep the id for
        // display only, so they do not block deletion.
        const used = store.countOpenSessionsForBackend(beId);
        if (used > 0) {
          return send(res, 409, { error: `backend ${beId} is used by ${used} open session(s) — close or delete them first` });
        }
        store.deleteBackend(beId);
        return send(res, 200, { ok: true, deleted: beId });
      }
      if (req.method === "POST" && beSub === "/inspect") {
        // "Which tree does this row actually run?" — resolved command + the `Install directory:`
        // line that names the code tree + the home it will write into. Blocked rows are NOT
        // probed (probing would run the command the guard just refused).
        //
        // The verdict is also written back onto the row (kind=manual) so it survives the tab:
        // the list can say "checked 3m ago, manual, 412ms" and a failure stays visible instead
        // of disappearing with the panel that produced it.
        try {
          const report = await inspectRow(existing);
          store.recordBackendCheck(
            beId,
            checkedHealth(existing.health, {
              status: report.status,
              kind: "manual",
              errorCode: report.errorCode,
              message: report.error ?? report.acpCheck?.output ?? null,
              latencyMs: report.latencyMs,
            }),
          );
          return send(res, 200, report);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          store.recordBackendCheck(
            beId,
            checkedHealth(existing.health, {
              status: "offline", kind: "manual", errorCode: classifyError(e), message,
            }),
          );
          return send(res, 500, { error: message });
        }
      }
    }
    if (url.pathname === "/api/sessions" && req.method === "GET") {
      // `pending` rides along because it is STATE, not an event: a page that loads or refreshes
      // after the request was raised never saw the event, and would otherwise show nothing.
      const cold = mgr.scopeCold(); // #121: the rail gets every cold row its 展开其余 count names
      return send(res, 200, { live: mgr.list(), cold: wireSessions(cold), archived: wireSessions(mgr.archived()), pending: mgr.pendingPermissions(), questions: mgr.pendingQuestions() });
    }
    // ---- Agent工作流 2.0：面板自取数据，与会话列表脱钩 ----
    if (url.pathname === "/api/workflow/defs" && req.method === "GET") {
      return send(res, 200, { defs: workflow.listDefs() });
    }
    if (url.pathname === "/api/workflow/instances" && req.method === "GET") {
      return send(res, 200, { instances: workflow.listInstances() });
    }
    if (url.pathname === "/api/workflow/node-chat" && req.method === "GET") {
      const instanceId = url.searchParams.get("instance") ?? "";
      const nodeId = url.searchParams.get("node") ?? "";
      return send(res, 200, { messages: workflow.getChat(instanceId, nodeId) });
    }
    if (url.pathname === "/api/workflow/node-transcript" && req.method === "GET") {
      // 节点详情的只读回放：直接给共享 agent 会话的原始 StoredMessage[]，前端用会话页
      // 同一套 ingest + TranscriptRows 渲染（不另画分段渲染）。取尾部窗口，工具密集的一轮
      // 也不丢收尾正文。
      const instanceId = url.searchParams.get("instance") ?? "";
      const sid = workflow.getSessionId(instanceId);
      const tail = sid ? store.messagesTail(sid, 2000) : null;
      return send(res, 200, { sessionId: sid ?? "", messages: tail?.messages ?? [], hasOlder: tail?.hasOlder ?? false });
    }
    // 会话拓扑面板（2026-11-03）：窗口内的会话 + 它们之间的派活/转交关系。只读，operator 认证。
    // `since` 缺省是 3 天（操作者定下的默认窗口）；`archived=1` 才把已归档的会话也画进来。
    // ---- Gateway 重启（0.28.0）：设置页破坏性动作，仅 POST + operator 鉴权 + 30s 节流 ----
    // 重启的是独立 launchd job，不是 Studio server：WS 不断，但所有 agent 会话会被 drain 后需 resume。
    if (url.pathname === "/api/gateway/restart") {
      if (req.method !== "POST") return send(res, 405, { error: "POST required" });
      if (!auth.authenticate(req.headers, url)) return send(res, 401, { error: "login required" });
      const t = cronTargetOf(url) ?? { home: HERMES_DEFAULT_HOME, profile: null, cmd: "hermes" };
      const r = await gateway.restart(t);
      if (r.code === "restart_in_flight") return send(res, 429, { ok: false, code: r.code, out: r.out });
      return send(res, r.ok ? 200 : 502, {
        ok: r.ok, code: r.code, out: r.out, pid: r.pid, command: r.command,
        ...(r.deferred ? { deferred: true } : {}),
        ...(r.candidates && !r.ok ? { candidates: r.candidates } : {}),
      });
    }
    if (url.pathname === "/api/gateway/probe" && req.method === "GET") {
      if (!auth.authenticate(req.headers, url)) return send(res, 401, { error: "login required" });
      const t = cronTargetOf(url) ?? { home: HERMES_DEFAULT_HOME, profile: null, cmd: "hermes" };
      const p = await gateway.probe(t);
      return send(res, 200, p);
    }
    // ---- Activity / watches (issue #157) --------------------------------------------------------
    // Read/write API for watches, events, reminders. Auth: the global operator gate above already
    // ran (watcher scripts use the same machine token as the CLI). Watches keep no scheduler here.
    if (url.pathname === "/api/watches" && req.method === "GET") {
      const sinceRaw = url.searchParams.get("since");
      const snap: import("../../shared/src/index.js").WatchSnapshot & { observer?: import("../../shared/src/index.js").ObserverStateView; changes?: unknown[]; since?: number } = {
        watches: watchService.list(),
        reminders: store.listReminders(30),
        proactivity: getSettings().proactivity,
        serverNow: Date.now(),
        cursor: store.watchCursor(),
        morningBrief: store.listMorningBrief(20),
        observer: observerEngine?.stateView(),
        runtime: watchService.runtimeView(),
      };
      if (sinceRaw !== null) {
        const since = Number(sinceRaw);
        if (Number.isFinite(since) && since >= 0) {
          snap.changes = watchService.changesSince(since).changes;
          snap.since = since;
        }
      }
      return send(res, 200, snap);
    }
    if (url.pathname === "/api/watches" && req.method === "POST") {
      try {
        const body = await readJson(req);
        const out = watchService.create(body);
        return send(res, out.created ? 201 : 200, out);
      } catch (e) {
        const field = (e as { field?: unknown })?.field;
        return send(res, 400, { error: String((e as Error)?.message ?? e), ...(typeof field === "string" ? { field } : {}) });
      }
    }
    {
      const m = url.pathname.match(/^\/api\/watches\/([^/]+)(?:\/([a-z-]+))?$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        const action = m[2] ?? "";
        try {
          if (!action && req.method === "GET") {
            const w = watchService.detail(id);
            return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
          }
          if (!action && (req.method === "PATCH" || req.method === "POST")) {
            const w = watchService.patch(id, await readJson(req));
            return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
          }
          if (!action && req.method === "DELETE") {
            const w = watchService.remove(id);
            return w ? send(res, 200, { deleted: id }) : send(res, 404, { error: "watch not found" });
          }
          if (action === "events" && req.method === "POST") {
            const out = watchService.emitEvent(id, await readJson(req));
            return out ? send(res, 200, out) : send(res, 404, { error: "watch not found" });
          }
          if (action === "snooze" && req.method === "POST") {
            const w = watchService.snooze(id, await readJson(req));
            return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
          }
          if (action === "stop" && req.method === "POST") {
            const w = watchService.stop(id);
            return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
          }
          if (action === "pause" && req.method === "POST") {
            const w = watchService.pause(id);
            return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
          }
          if (action === "resume" && req.method === "POST") {
            const w = watchService.resume(id);
            return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
          }
          if (action === "patrol" && req.method === "POST") {
            const body = (await readJson(req).catch(() => ({}))) as Record<string, unknown>;
            const w = watchService.detail(id);
            if (!w) return send(res, 404, { error: "watch not found" });
            if (w.state !== "active" && w.state !== "stale") return send(res, 409, { error: `watch is ${w.state}`, code: "not_active" });
            if (w.mode === "scheduled") return send(res, 400, { error: "scheduled watches wake on their schedule, not patrol", code: "not_patrollable" });
            if (typeof body.at === "number") watchService.patch(id, { nextRunAt: body.at });
            else if (runtimeRef.current?.isPatrolInFlight(id)) {
              // Single-flight: never stack a second observer on the same watch.
              watchService.broadcastSnapshot();
              return send(res, 200, { ok: true, watchId: id, skipped: true, inFlight: true, nextRunAt: watchService.detail(id)?.nextRunAt ?? null });
            } else watchService.patrolNow(id);
            watchService.broadcastSnapshot();
            return send(res, 200, { ok: true, watchId: id, nextRunAt: watchService.detail(id)?.nextRunAt ?? Date.now() });
          }
          if (action === "wake-now" && req.method === "POST") {
            const body = await readJson(req).catch(() => ({}));
            const out = runtimeRef.current?.wakeNow(id, body) ?? { ok: false, error: "runtime unavailable" };
            return send(res, out.ok ? 200 : 400, out);
          }
          if (action === "finish" && req.method === "POST") {
            const body = (await readJson(req)) as { outcome?: string; summary?: string; evidence?: string };
            const w = watchService.finish(id, body);
            return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
          }
          if (action === "cancel" && req.method === "POST") {
            const w = watchService.stop(id);
            return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
          }
          if (action === "resolve" && req.method === "POST") {
            const body = await readJson(req);
            const fp = typeof body.fingerprint === "string" && body.fingerprint ? body.fingerprint : null;
            const w = watchService.resolveAttention(id, fp);
            return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
          }
          if (action === "ack" && req.method === "POST") {
            const body = await readJson(req);
            const fp = typeof body.fingerprint === "string" && body.fingerprint ? body.fingerprint : null;
            const w = watchService.ackAttention(id, fp);
            return w ? send(res, 200, w) : send(res, 404, { error: "watch not found" });
          }
        } catch (e) {
          const field = (e as { field?: unknown })?.field;
          return send(res, 400, { error: String((e as Error)?.message ?? e), ...(typeof field === "string" ? { field } : {}) });
        }
      }
    }
    if (url.pathname === "/api/reminders" && req.method === "POST") {
      try {
        const out = watchService.createReminder(await readJson(req));
        return send(res, 201, out);
      } catch (e) {
        const field = (e as { field?: unknown })?.field;
        return send(res, 400, { error: String((e as Error)?.message ?? e), ...(typeof field === "string" ? { field } : {}) });
      }
    }
    if (url.pathname === "/api/reminders" && req.method === "GET") {
      return send(res, 200, { reminders: store.listReminders(50) });
    }

    // ---- Observer / feedback / learned rules / intent ledger (issue #157 §7.3 #11/#13/#14) ----
    if (url.pathname === "/api/observer-state" && req.method === "GET") {
      return send(res, 200, observerEngine?.stateView() ?? { paused: false, raisedWithoutInteraction: 0, looks: [], learned: [], heldBack: [], budget: {} });
    }
    if (url.pathname === "/api/observer" && (req.method === "POST" || req.method === "PATCH" || req.method === "PUT")) {
      const body = await readJson(req);
      if (body.resume === true) observerEngine?.resume();
      if (body.enabled !== undefined) {
        const st = store.getObserverState();
        store.saveObserverState({ budget: { ...st.budget, enabled: body.enabled ? 1 : 0 } });
      }
      return send(res, 200, observerEngine?.stateView());
    }
    if (url.pathname === "/api/watch-feedback" && req.method === "POST") {
      const body = await readJson(req);
      const value = String(body.value ?? "");
      if (!["useful", "not_useful", "dismiss"].includes(value)) return send(res, 400, { error: "value must be useful|not_useful|dismiss" });
      const watch = store.getWatch(String(body.watchId ?? ""));
      if (!watch) return send(res, 404, { error: "watch not found" });
      const out = observerEngine!.feedback({
        watchId: watch.id, fingerprint: typeof body.fingerprint === "string" ? body.fingerprint : null,
        value: value as "useful" | "not_useful" | "dismiss",
        text: typeof body.text === "string" ? body.text : undefined,
      });
      return send(res, 200, { ok: true, ...out });
    }
    if (url.pathname === "/api/rules" && req.method === "GET") {
      return send(res, 200, { rules: store.listRules() });
    }
    if (url.pathname === "/api/rules" && req.method === "POST") {
      const body = await readJson(req);
      const text = String(body.text ?? "").trim().slice(0, 300);
      if (!text) return send(res, 400, { error: "text is required" });
      const now = Date.now();
      const rule = { id: `rule_${randomUUID().slice(0, 8)}`, text, enabled: body.enabled !== false, source: "manual", createdAt: now, updatedAt: now };
      store.addRule(rule);
      return send(res, 201, { rule });
    }
    if (url.pathname === "/api/rules/test" && req.method === "POST") {
      const body = await readJson(req);
      return send(res, 200, { matches: observerEngine?.testRule(String(body.text ?? "")) ?? [] });
    }
    {
      const m = url.pathname.match(/^\/api\/rules\/([^/]+)$/);
      if (m && (req.method === "PATCH" || req.method === "POST" || req.method === "PUT")) {
        const body = await readJson(req);
        const rule = store.updateRule(decodeURIComponent(m[1]), {
          text: typeof body.text === "string" ? body.text.trim().slice(0, 300) : undefined,
          enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
          updatedAt: Date.now(),
        });
        return rule ? send(res, 200, { rule }) : send(res, 404, { error: "rule not found" });
      }
    }
    if (url.pathname === "/api/goals" && req.method === "GET") {
      return send(res, 200, { goals: goalLedger.list() });
    }
    if (url.pathname === "/api/goals" && req.method === "POST") {
      try {
        const body = await readJson(req);
        const goal = goalLedger.createGoal({ title: String(body.title ?? ""), steps: Array.isArray(body.steps) ? body.steps : [] });
        return send(res, 201, { goal });
      } catch (e) {
        return send(res, 400, { error: String((e as Error)?.message ?? e) });
      }
    }
    {
      const m = url.pathname.match(/^\/api\/goals\/([^/]+)(?:\/(proposals|steps))?(?:\/([^/]+))?$/);
      if (m) {
        const gid = decodeURIComponent(m[1]);
        const sub = m[2] ?? "";
        const subId = m[3] ? decodeURIComponent(m[3]) : "";
        try {
          if (!sub && req.method === "GET") {
            const g = goalLedger.get(gid);
            return g ? send(res, 200, { goal: g }) : send(res, 404, { error: "goal not found" });
          }
          if (sub === "proposals" && req.method === "POST") {
            const body = await readJson(req);
            const proposal = goalLedger.propose(gid, { title: String(body.title ?? ""), reason: String(body.reason ?? ""), steps: Array.isArray(body.steps) ? body.steps : [] });
            return send(res, 201, { proposal });
          }
          if (sub === "steps" && subId && (req.method === "PATCH" || req.method === "POST")) {
            const body = await readJson(req);
            const goal = goalLedger.updateStep(gid, subId, { title: typeof body.title === "string" ? body.title : undefined, state: typeof body.state === "string" ? body.state : undefined });
            return goal ? send(res, 200, { goal }) : send(res, 404, { error: "step not found" });
          }
        } catch (e) {
          const err = e as { message?: string; code?: string; status?: number; field?: string };
          return send(res, err.status ?? (err.code === "proposal_required" ? 409 : 400), { error: String(err.message ?? e), code: err.code, field: err.field });
        }
      }
    }
    {
      const m = url.pathname.match(/^\/api\/proposals\/([^/]+)\/decide$/);
      if (m && req.method === "POST") {
        const body = await readJson(req);
        const decision = body.decision === "accepted" || body.accept === true ? "accepted" : "dismissed";
        const p = goalLedger.decideProposal(decodeURIComponent(m[1]), decision);
        return p ? send(res, 200, { proposal: p, goal: goalLedger.get(p.goalId) }) : send(res, 404, { error: "proposal not found" });
      }
    }
    if (url.pathname === "/api/evaluations" && (req.method === "POST" || req.method === "GET")) {
      if (req.method === "GET") {
        const goals = goalLedger.list();
        return send(res, 200, { evaluations: goals.flatMap((g) => g.evaluations) });
      }
      try {
        const body = await readJson(req);
        const out = goalLedger.evaluate({
          goalId: typeof body.goalId === "string" ? body.goalId : null,
          contractHash: String(body.contractHash ?? ""), runId: String(body.runId ?? ""),
          attempt: Number(body.attempt ?? 0), verdict: body.verdict as import("../../shared/src/index.js").EvalVerdict,
          approved: body.approved === true, evidenceDigest: String(body.evidenceDigest ?? ""),
          summary: typeof body.summary === "string" ? body.summary : "",
        });
        return send(res, out.duplicate ? 200 : 201, out);
      } catch (e) {
        const err = e as { message?: string; code?: string; field?: string };
        return send(res, err.code === "evaluation_conflict" ? 409 : 400, { error: String(err.message ?? e), code: err.code, field: err.field });
      }
    }

    // ---- 定时作业（issue #92）：读 jobs.json / executions.db，写走 `hermes cron` CLI ----
    //
    // 这里**没有调度器**：作业定义、执行历史、失败账本都住在 Hermes 那边，驾驶舱只做展示与转发。
    // `available:false` 是正常结果（这个 home 没有 cron，或 hermes 不可达），面板据此整块隐藏。
    if (url.pathname === "/api/cron" && req.method === "GET") {
      const t = cronTargetOf(url);
      if (!t) return send(res, 200, { available: false, why: "no hermes backend row is configured", jobs: [] });
      return send(res, 200, readJobs(t));
    }
    if (url.pathname === "/api/cron/runs" && req.method === "GET") {
      const t = cronTargetOf(url);
      if (!t) return send(res, 200, { available: false, why: "no hermes backend row is configured", runs: [] });
      const limit = Number(url.searchParams.get("limit") ?? 50);
      return send(res, 200, readRuns(t, url.searchParams.get("job") || null, limit));
    }
    if (url.pathname === "/api/cron/incidents" && req.method === "GET") {
      const t = cronTargetOf(url);
      if (!t) return send(res, 200, { available: false, why: "no hermes backend row is configured", incidents: [] });
      return send(res, 200, readIncidents(t, url.searchParams.get("state") || null));
    }
    {
      const m = url.pathname.match(/^\/api\/cron\/([^/]+)\/([a-z]+)$/);
      if (m && req.method === "POST") {
        const verb = m[2];
        if (!isCronVerb(verb)) {
          return send(res, 400, { error: `unknown cron verb: ${verb}`, code: "bad_verb",
            verbs: ["pause", "resume", "run", "remove"] });
        }
        const t = cronTargetOf(url);
        if (!t) return send(res, 400, { error: "no hermes backend row is configured", code: "no_target" });
        // 作业 id 是 Hermes 自己的短 id（12 位 hex）；先确认它真在这个 home 里，避免把任意字符串
        // 递给 CLI（`hermes cron remove <任意串>` 的报错与「作业不存在」长得一样，看不出区别）。
        const known = readJobs(t).jobs.some((j) => j.id === m[1]);
        if (!known) return send(res, 404, { error: `no such job: ${m[1]}`, code: "not_found", id: m[1] });
        const out = await runCronVerb(t, verb, m[1]);
        return send(res, out.ok ? 200 : 502, { ok: out.ok, verb, id: m[1], code: out.ok ? undefined : "cli_failed", out: out.out });
      }
    }
    if (url.pathname === "/api/topology" && req.method === "GET") {
      const raw = Number(url.searchParams.get("since") ?? 0);
      const since = Number.isFinite(raw) && raw > 0 ? raw : Date.now() - TOPO_WINDOW_DEFAULT;
      try {
        return send(res, 200, topologyView(since, url.searchParams.get("archived") === "1"));
      } catch (e) {
        return send(res, 500, { error: String((e as Error)?.message ?? e) });
      }
    }
    // ---- 记忆页（0.44.0）：Hindsight 的只读代理 -------------------------------------------
    //
    // 两条都**只读**、都只回 200（上游不可用是 `available:false`，不是 HTTP 错误 —— 面板据此
    // 画空态与原因，而不是一个「加载失败」重试按钮）。浏览器拿不到 Hindsight 的地址与 key：
    // 解析全在 memory/hindsight.ts，这里只收 days/tz/翻页这些面板参数。
    if (url.pathname === "/api/memory/overview" && req.method === "GET") {
      res.setHeader("cache-control", "no-store");
      const out = await fetchOverview(resolveTarget(), {
        days: clampDays(url.searchParams.get("days")),
        tz: clampTz(url.searchParams.get("tz")),
        refresh: url.searchParams.get("refresh") === "1",
      });
      return send(res, 200, out);
    }
    if (url.pathname === "/api/memory/list" && req.method === "GET") {
      res.setHeader("cache-control", "no-store");
      const q = url.searchParams;
      const state = (q.get("state") ?? "").trim();
      const type = (q.get("type") ?? "").trim();
      if (state && state !== "valid" && state !== "invalidated") {
        return send(res, 400, { error: "state must be valid or invalidated", code: "bad_query" });
      }
      if (type && type !== "world" && type !== "experience" && type !== "observation") {
        return send(res, 400, { error: "unknown fact type", code: "bad_query" });
      }
      const from = Number(q.get("from"));
      const to = Number(q.get("to"));
      const hasFrom = Number.isFinite(from) && from > 0;
      const hasTo = Number.isFinite(to) && to > 0;
      if (hasFrom && hasTo && from > to) {
        return send(res, 400, { error: "from must be <= to", code: "bad_query" });
      }
      const page = await fetchList(resolveTarget(), {
        state, type,
        q: (q.get("q") ?? "").trim().slice(0, 200),
        tags: (q.get("tags") ?? "").trim().slice(0, 300),
        entity: (q.get("entity") ?? "").trim().slice(0, 64),
        ...(hasFrom ? { from } : {}),
        ...(hasTo ? { to } : {}),
        limit: clampLimit(q.get("limit")),
        offset: clampOffset(q.get("offset")),
      });
      if (!page.available) return send(res, 200, page);
      return send(res, 200, {
        ...page,
        items: attachRecall(page.items, recallIndex(), RECALL_WINDOW_DAYS),
        recallWindowDays: RECALL_WINDOW_DAYS,
      });
    }
    // The session's plan object — what the cockpit's card renders. STATE too, and the one piece of
    // it that cannot be replayed: after the agent process died there are no frames left to read,
    // and this row is the only thing that still knows the plan (design-plan-service.md §1/§8).
    const planReq = /^\/api\/sessions\/([^/]+)\/plan$/.exec(url.pathname);
    if (planReq && req.method === "GET") {
      return send(res, 200, { plan: store.getPlan(decodeURIComponent(planReq[1])) });
    }
    // Explicit operator dismissal of the live plan card (issue #162). An empty `items` list stays
    // refused on the write paths; this is the deliberate "retire it" verb, and it never deletes the
    // transcript rows. Ownership is enforced by the manager (native ACP-frame rows keep their card).
    if (planReq && req.method === "DELETE") {
      const out = mgr.clearPlanByOperator(decodeURIComponent(planReq[1]));
      if (!out.ok) return send(res, out.status, { error: out.error, ...(out.code ? { code: out.code } : {}) });
      return send(res, 200, { cleared: out.cleared, plan: out.plan });
    }
    // Structured controls for the native Hermes goal bar (issue #186). The live snapshot itself is
    // pushed as `goal`/`sessions` events; this route is the action door and never persists state.
    const goalReq = /^\/api\/sessions\/([^/]+)\/goal$/.exec(url.pathname);
    if (goalReq && req.method === "POST") {
      const body = await readJson(req).catch(() => null);
      if (!body) return send(res, 400, { error: "malformed JSON body", code: "bad_request" });
      const action = typeof body.action === "string" ? body.action.trim() : "";
      if (!(GOAL_CONTROL_ACTIONS as readonly string[]).includes(action)) {
        return send(res, 400, { error: "unsupported goal action", code: "bad_action" });
      }
      const rawArgs = body.args ?? {};
      if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        return send(res, 400, { error: "args must be an object", code: "bad_request" });
      }
      try {
        return send(res, 200, await mgr.goalControl(
          decodeURIComponent(goalReq[1]), action, rawArgs as Record<string, unknown>));
      } catch (e) {
        return send(res, 409, { error: explainAcpError(e), code: "goal_control_failed" });
      }
    }
    // Directory browser for the new-slot workspace picker (dirs only, one level).
    if (url.pathname === "/api/fs/dirs" && req.method === "GET") {
      try {
        // `sessionId` / `base` resolves relative paths (and the default listing) against the
        // slot's workspace; `path` wins when both are given, still relative to that base.
        const sp = url.searchParams;
        const sessionId = sp.get("sessionId");
        const explicit = sp.get("path");
        const base = fsBaseFrom(sessionId, sp.get("base"));
        const root = sessionId ? sessionRoot(sessionId) : null;
        const listing = listDirs(explicit ?? base ?? null, { includeFiles: sp.get("files") === "1", base });
        return send(res, 200, { ...listing, root: root?.path ?? base, recent: store.recentCwds(8) });
      } catch (e) {
        if (e instanceof FsError) {
          return send(res, e.code === "not_found" ? 404 : 400, { error: e.message, code: e.code });
        }
        throw e;
      }
    }
    // Read-only file preview for the workspace panel (▤ → Files).
    if (url.pathname === "/api/fs/file" && req.method === "GET") {
      try {
        const req0 = url.searchParams.get("path");
        if (!req0) return send(res, 400, { error: "path is required", code: "bad_path" });
        const base = fsBaseFrom(url.searchParams.get("sessionId"), url.searchParams.get("base"));
        const maxBytes = Number(url.searchParams.get("maxBytes") || 0) || undefined;
        return send(res, 200, readTextFile(req0, { maxBytes, base }));
      } catch (e) {
        if (e instanceof FsError) {
          return send(res, e.code === "not_found" ? 404 : 400, { error: e.message, code: e.code });
        }
        throw e;
      }
    }
    // What IS this file? The panel asks before reading: an image or a PDF should not be pulled
    // through the text endpoint to learn that it is not text, and `kind` decides which renderer
    // and whether an editor is offered. Cheap: a stat plus a hash, no bytes decoded.
    if (url.pathname === "/api/fs/stat" && req.method === "GET") {
      try {
        const base = fsBaseFrom(url.searchParams.get("sessionId"), url.searchParams.get("base"));
        return send(res, 200, statFile(url.searchParams.get("path"), { base }));
      } catch (e) {
        if (e instanceof FsError) {
          return send(res, e.code === "not_found" ? 404 : 400, { error: e.message, code: e.code });
        }
        throw e;
      }
    }
    // The file's RAW BYTES, for the renderers that need the real thing: an <img> in a reply,
    // a PDF in the preview panel, an audio/video tag. Before this existed there was no way to
    // show a local image at all (the read endpoint decodes utf-8 text and calls binary files
    // "binary file"), so every `![shot](/Users/…/shot.png)` an agent wrote was a broken image.
    //
    // Same trust model as the endpoints above: any path the server process can read, because
    // the operator can already point an agent at any directory and browse it via /api/fs/dirs.
    // Behind the same auth gate. `inline` on purpose — a preview must not turn into a download.
    if (url.pathname === "/api/fs/raw" && req.method === "GET") {
      try {
        const req0 = url.searchParams.get("path");
        if (!req0) return send(res, 400, { error: "path is required", code: "bad_path" });
        const base = fsBaseFrom(url.searchParams.get("sessionId"), url.searchParams.get("base"));
        const info = statFile(req0, { base });
        // `?download=1` means "save this, do not show it". Without the mode the route is inline on
        // purpose: the panel's <img>/<iframe>/<audio> viewers and every `![](shot.png)` in a reply
        // fetch the same URL and must render, not hand the operator a file dialog.
        const downloading = url.searchParams.get("download") === "1";
        const contentType = info.contentType.split(";")[0].trim().toLowerCase();
        const inertDocument = contentType === "text/html"
          || contentType === "application/xhtml+xml"
          || contentType === "image/svg+xml";
        res.writeHead(200, {
          "content-type": info.contentType,
          "content-length": String(info.size),
          "cache-control": "no-store",
          "content-disposition": downloading ? attachmentOf(info.path) : "inline",
          // Raw HTML/SVG opened from the "open raw" link must not become a same-origin
          // script host: Studio's cookie would be right there. A sandboxed document with
          // no same-origin / scripts keeps the raw view inert (and the preview has its own
          // explicit, separately isolated Run mode). Check the actual MIME, not just the
          // panel kind: a renamed file can still be served as image/svg+xml.
          ...(inertDocument
            ? { "content-security-policy": "sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:" }
            : {}),
        });
        const stream = fs.createReadStream(info.path);
        stream.on("error", () => res.destroy());
        // The operator may close the panel mid-stream; an unhandled 'error' on the response
        // would crash the process for a click that is not an error.
        res.on("close", () => stream.destroy());
        return stream.pipe(res);
      } catch (e) {
        if (e instanceof FsError) {
          return send(res, e.code === "not_found" ? 404 : 400, { error: e.message, code: e.code });
        }
        throw e;
      }
    }
    // Save an edit made in the panel. 409 carries the CURRENT bytes when the file changed on
    // disk while the operator was typing, so the UI can offer to reload instead of choosing
    // silently whose work to lose (see writeTextFile).
    if (url.pathname === "/api/fs/file" && (req.method === "PUT" || req.method === "POST")) {
      const body = await readJson(req);
      try {
        const path0 = typeof body.path === "string" ? body.path : "";
        if (!path0) return send(res, 400, { error: "path is required", code: "bad_path" });
        const base = fsBaseFrom(
          typeof body.sessionId === "string" ? body.sessionId : null,
          typeof body.base === "string" ? body.base : null,
        );
        const content = typeof body.content === "string" ? body.content : "";
        const ifHash = typeof body.ifHash === "string" ? body.ifHash : undefined;
        return send(res, 200, { ok: true, ...writeTextFile(path0, content, { ifHash, base }) });
      } catch (e) {
        if (e instanceof ChangedOnDiskError) {
          return send(res, 409, {
            error: "changed_on_disk",
            path: e.target,
            hash: e.currentHash,
            content: e.currentContent,
            truncated: e.truncated,
            hint: "the file changed on disk since you opened it",
          });
        }
        if (e instanceof FsError) {
          return send(res, e.code === "not_found" ? 404 : 400, { error: e.message, code: e.code });
        }
        throw e;
      }
    }
    // The windows remembered per model (the settings page and scripts read this).
    if (url.pathname === "/api/context-limits" && req.method === "GET") {
      return send(res, 200, { limits: store.listModelLimits() });
    }
    if (url.pathname === "/api/tools/schema" && req.method === "GET") {
      // Tool schemas the agent declared at session open (fork pushes them via `_meta.hermes.tool_inventory`
      // at attach). Read-only cache; null tools means this agent has not reported an inventory yet.
      // Scope: inherits the browser API trust model (any authenticated browser may read a session
      // by id), NOT the agent-side `rowOf` scope — same as /api/sessions/:id/messages. Validate the
      // id shape so a future multi-user isolation change has a single place to tighten.
      const session = url.searchParams.get("session") ?? "";
      if (session && !/^[\w-]+$/.test(session)) return send(res, 400, { error: "invalid session id" });
      const name = url.searchParams.get("name") ?? "";
      const cached = session ? mgr.toolSchema(session) : null;
      const schema = (cached?.tools ?? []).find((t) => t.name === name) ?? null;
      const sample = session && name ? store.toolSample(session, name) : null;
      return send(res, 200, {
        session,
        available: !!cached,
        at: cached?.at ?? null,
        tools: cached?.tools ?? [],
        // when `name` is given: this tool's declared schema plus one real call's input/output
        schema,
        sample,
      });
    }
    // Operator settings: the page reads and writes this. Secrets only ever leave
    // through a mask (publicSettings) — an unchanged mask round-trips as "keep".
    // #62-1: 模型使用计数。列表排序要跨会话、跨设备一致，所以它在 server 上；前端只读。
    if (url.pathname === "/api/model-usage" && req.method === "GET") {
      return send(res, 200, { usage: modelUsage() });
    }
    // Read-only provider quotas/balance (issue #175): Codex windows + DeepSeek balance. The
    // runtime owns credential resolution (`hermes usage --provider … --json`); this endpoint only
    // targets the right backend home/profile/env, caches briefly and fails silently for providers
    // that have no credential or data. The UI hides any provider absent from `providers`.
    if (url.pathname === "/api/account-usage" && req.method === "GET") {
      const target = accountUsageTargetOf(url);
      if (!target) {
        return send(res, 200, { backend: url.searchParams.get("backend") ?? "", at: Date.now(), providers: {} });
      }
      const requested = (url.searchParams.get("providers") ?? "")
        .split(",").map((s) => s.trim()).filter(Boolean);
      const providers = requested.length ? requested : [...ACCOUNT_USAGE_PROVIDERS];
      return send(res, 200, await accountUsage.get(target, providers));
    }
    // 语音通话 live 档：server 铸千问临时 key + 拼好 session.update，浏览器拿 grant 直连厂商 WS。
    // key 不出服务器（临时 key 有效期 3 分钟，只用于握手）；历史摘要由 server 从会话库里取。
    if (url.pathname === "/api/call/live/session" && req.method === "POST") {
      const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
      let history = "";
      if (sessionId && store.getSession(sessionId)) {
        const msgs = store.messagesLastKinds(sessionId, ["user", "agent"], 60);
        history = historyBriefOf(msgs.map((m) => ({ kind: m.kind, text: textOf(m.payload) })));
      }
      try {
        return send(res, 200, await createLiveGrant({ history }));
      } catch (e) {
        if (e instanceof LiveError) {
          const status = e.code === "not_configured" ? 501 : e.code === "timeout" ? 504 : 502;
          return send(res, status, { error: e.message, code: e.code });
        }
        throw e;
      }
    }
    // #176: the profile's persisted default model WITHOUT a session — read and set. The settings
    // page's Agent card uses this same pair of methods the CLI's `model default` wraps, so the two
    // surfaces cannot disagree about what "the default" is (or leave a half-written pair behind).
    if (url.pathname === "/api/model-default" && req.method === "GET") {
      const want = (url.searchParams.get("backend") ?? "").trim();
      const backend = want ? (store.getBackend(want) ? want : null)
        : (store.listBackends().find((r) => r.kind === "hermes")?.id ?? null);
      if (!backend) return send(res, 400, { error: `unknown backend: ${want}` });
      try {
        return send(res, 200, mgr.modelDefaultOf(backend));
      } catch (e) {
        return send(res, 400, { error: describeAcpError(e) });
      }
    }
    if (url.pathname === "/api/model-default" && req.method === "POST") {
      const body = await readJson(req).catch(() => null);
      if (!body) return send(res, 400, { error: "malformed JSON body" });
      const modelId = String(body.modelId ?? "").trim();
      if (!modelId) return send(res, 400, { error: "modelId is required" });
      const want = String(body.backend ?? "").trim();
      const backend = want ? (store.getBackend(want) ? want : null)
        : (store.listBackends().find((r) => r.kind === "hermes")?.id ?? null);
      if (!backend) return send(res, 400, { error: `unknown backend: ${want}` });
      try {
        const r = mgr.setModelDefault(backend, modelId);
        if (!r.ok) {
          return send(res, 409, {
            error: "model_default_refused",
            message: `profile default not changed (kept ${r.model ?? "unset"}): ${r.reason ?? "refused"}`,
            ...r,
          });
        }
        return send(res, 200, r);
      } catch (e) {
        return send(res, 400, { error: describeAcpError(e) });
      }
    }
    // Per-model, route-scoped reasoning defaults. The fork reads the same profile file, so a default
    // saved from the new-chat page is inherited by the next session (and by other surfaces).
    if (url.pathname === "/api/reasoning-defaults") {
      const pickBackend = (raw: unknown): string | null => {
        const want = typeof raw === "string" ? raw.trim() : "";
        return want ? (store.getBackend(want) ? want : null)
          : (store.listBackends().find((r) => r.kind === "hermes")?.id ?? null);
      };
      if (req.method === "GET") {
        const want = url.searchParams.get("backend") ?? "";
        const backend = pickBackend(want);
        if (!backend) return send(res, 400, { error: `unknown backend: ${want}` });
        const profile = url.searchParams.has("profile") ? (url.searchParams.get("profile") ?? "") : undefined;
        try {
          return send(res, 200, mgr.reasoningDefaultsOf(backend, profile === undefined ? {} : { profile }));
        } catch (e) {
          return send(res, 400, { error: describeAcpError(e) });
        }
      }
      if (req.method === "POST" || req.method === "DELETE") {
        const body = await readJson(req).catch(() => null);
        if (!body) return send(res, 400, { error: "malformed JSON body" });
        const want = String(body.backend ?? "").trim();
        const backend = pickBackend(want);
        if (!backend) return send(res, 400, { error: `unknown backend: ${want}` });
        const profile = body.profile === undefined ? undefined : (body.profile === null ? "" : String(body.profile));
        const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
        const input = {
          provider: str(body.provider), model: str(body.model), baseUrl: str(body.baseUrl),
          apiMode: str(body.apiMode), effort: str(body.effort),
        };
        try {
          const r = (req.method === "DELETE"
            ? mgr.clearReasoningDefault(backend, input, profile === undefined ? {} : { profile })
            : mgr.saveReasoningDefault(backend, input, profile === undefined ? {} : { profile }));
          if (!r.ok) return send(res, 409, r);
          return send(res, 200, r);
        } catch (e) {
          return send(res, 400, { error: describeAcpError(e) });
        }
      }
    }
    if (url.pathname === "/api/settings" && req.method === "GET") {
      return send(res, 200, publicSettings());
    }
    // The fixed-model picker's feed (Settings → 语音总结): providers this Hermes home can actually
    // route through the same resolver the summary call uses, plus declared/known model hints.
    if (url.pathname === "/api/speech-summary/catalog" && req.method === "GET") {
      return send(res, 200, speechCatalog(HERMES_DEFAULT_HOME));
    }
    if (url.pathname === "/api/settings" && (req.method === "PUT" || req.method === "POST")) {
      const body = await readJson(req);
      try {
        if (body.voice && typeof body.voice === "object") saveSettings(body.voice as Record<string, unknown>);
        if (body.theme && typeof body.theme === "object") saveTheme(body.theme as Record<string, unknown>);
        if (body.call && typeof body.call === "object") saveCall(body.call as Record<string, unknown>);
        if (body.mic && typeof body.mic === "object") saveMic(body.mic as Record<string, unknown>);
        if (body.prefs && typeof body.prefs === "object") savePrefs(body.prefs as Record<string, unknown>);
        if (body.agent && typeof body.agent === "object") saveAgent(body.agent as Record<string, unknown>);
        if (body.observer && typeof body.observer === "object") saveObserver(body.observer as Record<string, unknown>);
        // Turning the speaker off (or the observer off) must stop the COST, not just the voice:
        // the observer is a whole ACP process, and waiting for the idle reaper to take it is five
        // minutes of paying for a feature the operator just switched off (issue #23 §3.2).
        if (body.prefs || body.observer) hub?.onPolicyChanged();
        if (body.summary && typeof body.summary === "object") saveSummary(body.summary as Record<string, unknown>);
        if (body.proactivity && typeof body.proactivity === "object") saveProactivity(body.proactivity as Record<string, unknown>);
        if (!body.voice && !body.theme && !body.call && !body.mic && !body.prefs && !body.agent && !body.observer && !body.summary && !body.proactivity) saveSettings(body);
        return send(res, 200, publicSettings());
      } catch (e) {
        // `field` rides along when the validator named one (#65): the page shows it under that input.
        const field = (e as { field?: unknown })?.field;
        return send(res, 400, {
          error: String((e as Error)?.message ?? e),
          ...(typeof field === "string" ? { field } : {}),
        });
      }
    }
    // Global skills page (v0.41.0 B). Declared AFTER the auth gate above on purpose:
    // these routes touch Hermes homes and must never be reachable anonymously.
    if (url.pathname.startsWith("/api/skills")) {
      const payload = req.method === "GET" ? {} : await readJson(req);
      if (await skillsApi(url, req.method ?? "GET", payload, (code, value) => send(res, code, value))) return;
    }
    // The model ids the configured endpoint really serves, for the settings dropdowns
    // ("其它的也可选"): ask the endpoint instead of shipping a catalogue.
    if (url.pathname === "/api/voice/models" && req.method === "GET") {
      try {
        return send(res, 200, await listVoiceModels());
      } catch (e) {
        const code = e instanceof VoiceError && e.code === "not_configured" ? 501 : 502;
        return send(res, code, { error: String((e as Error)?.message ?? e) });
      }
    }
    // Which hotwords the next recognition would carry, and where each came from: the
    // settings page shows this instead of asking the operator to trust a textarea.
    if (url.pathname === "/api/voice/hotwords" && req.method === "GET") {
      const sid = url.searchParams.get("sessionId") || undefined;
      const words = hotwordsFor(store, sid);
      // contextTurns is the half of the request the settings page could not see: it is the
      // count of natural-language turns the next recognition would carry, and it used to be
      // 0 forever because the window was applied before the kind filter (issue #21).
      const context = dictationContext(store, sid);
      return send(res, 200, {
        words: words.map((h) => ({ word: h.word, weight: h.weight, origin: h.origin })),
        fixed: words.filter((h) => h.origin === "fixed").length,
        dynamic: words.filter((h) => h.origin === "dynamic").length,
        corrected: words.filter((h) => h.origin === "corrected").length,
        correctedWords: (getSettings().voice.correctedHotwords ?? []).map((c) => ({
          word: c.word, weight: 4, origin: "corrected", sessionId: c.sessionId ?? null,
          createdAt: c.createdAt, hits: c.hits, status: c.status ?? "learned",
        })),
        contextTurns: context.length,
        context: context.map((c) => ({ role: c.role, text: c.text.slice(0, 80) })),
      });
    }
    // Explicit learning: the browser captured the ASR original and the edited text that was
    // actually sent; the server owns the diff and the word-shape rules.
    if (url.pathname === "/api/voice/hotwords/learn" && req.method === "POST") {
      let body: Record<string, unknown>;
      try { body = await readJson(req); }
      catch { return send(res, 400, { error: "malformed JSON body" }); }
      if (!body || typeof body !== "object" || typeof body.original !== "string" || typeof body.corrected !== "string") {
        return send(res, 400, { error: "original and corrected must be strings" });
      }
      // The alignment is O(n·m) and synchronous: two 10k-character strings already block the loop
      // for ~1 s and eat hundreds of MB. One utterance is nowhere near this size.
      if (body.original.length > 4000 || body.corrected.length > 4000) {
        return send(res, 413, { error: "utterance too long for correction learning (max 4000 chars)" });
      }
      const sid = typeof body.sessionId === "string" ? body.sessionId : undefined;
      const result = learnFromCorrection(sid, body.original, body.corrected);
      return send(res, 200, { ok: true, ...result });
    }
    if (url.pathname === "/api/voice/hotwords/learn" && req.method === "DELETE") {
      const word = url.searchParams.get("word") ?? "";
      if (!word.trim()) return send(res, 400, { error: "word is required" });
      return send(res, 200, { ok: true, removed: forgetCorrectedHotword(word) });
    }
    // What the browser should offer: it can always speak/read text itself, and the
    // server adds a configured provider (voice.ts) — 百炼 or any OpenAI-compatible one.
    if (url.pathname === "/api/voice" && req.method === "GET") {
      return send(res, 200, voiceCapabilities());
    }
    if (url.pathname === "/api/tts" && req.method === "POST") {
      const body = await readJson(req);
      const text = String(body.text ?? "").trim();
      if (!text) return send(res, 400, { error: "text is required" });
      if (text.length > 4000) return send(res, 400, { error: "text too long (4000 chars max)" });
      try {
        const { contentType, audio } = await synthesize(text, {
          voice: typeof body.voice === "string" ? body.voice : undefined,
          speed: typeof body.speed === "number" ? body.speed : undefined,
        });
        res.writeHead(200, { "content-type": contentType, "content-length": String(audio.length), "cache-control": "no-store" });
        return res.end(audio);
      } catch (e) {
        if (e instanceof VoiceError) {
          // Leave a trace, or the only symptom is a voice that changed mid-reply (the client falls
          // back to the browser voice for that sentence). Measured cause so far: 429
          // Throttling.RateQuota from 百炼 when more than three clips are asked for at once.
          console.error(`[hermes-studio] tts failed: ${e.code} ${e.message.slice(0, 160)}`);
          return send(res, e.code === "not_configured" ? 501 : 502, { error: e.message, code: e.code });
        }
        throw e;
      }
    }
    // Multipart attachment upload (issue #113): bytes land on disk, the message carries a path.
    // This is the missing half of the resource_link outlet in session-manager.buildPromptBlocks —
    // no new ACP field, and the bytes never enter the transcript. Behind the same /api auth gate.
    if (url.pathname === "/api/upload" && req.method === "POST") {
      const cap = maxUploadBytes();
      const capLabel = cap >= 1048576 ? `${Math.round(cap / 1048576)}MB` : `${cap} bytes`;
      let raw: Buffer;
      try { raw = await readBody(req, cap + 4 * 1024 * 1024); }
      catch { return send(res, 413, { error: `file too large (> ${capLabel})` }); }
      const part = parseMultipart(raw, String(req.headers["content-type"] ?? ""));
      if (!part) return send(res, 400, { error: "expected multipart/form-data with a file part" });
      if (part.bytes.length > cap) return send(res, 413, { error: `file too large (> ${capLabel})` });
      const dir = uploadDir(DATA_DIR, url.searchParams.get("sessionId"));
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const filePath = path.join(dir, diskFileName(part.name));
      fs.writeFileSync(filePath, part.bytes, { mode: 0o600 });
      return send(res, 200, { name: safeUploadName(part.name), path: filePath, bytes: part.bytes.length });
    }
    if (url.pathname === "/api/stt" && req.method === "POST") {
      const audio = await readBody(req);
      if (!audio.length) return send(res, 400, { error: "empty audio body" });
      try {
        const text = await transcribe(audio, String(req.headers["content-type"] ?? "audio/webm"), {
          filename: typeof req.headers["x-agentus-filename"] === "string" ? req.headers["x-agentus-filename"] : undefined,
          language: url.searchParams.get("language") || undefined,
          // the session tells the recogniser what this conversation is about (hotwords)
          sessionId: url.searchParams.get("sessionId") || undefined,
        });
        return send(res, 200, { text });
      } catch (e) {
        if (e instanceof VoiceError) return send(res, e.code === "not_configured" ? 501 : 502, { error: e.message, code: e.code });
        throw e;
      }
    }
    // Terminal sessions for the workspace panel: list + kill (start/IO is the WS,
    // because a shell is a stream, not a request/response).
    if (url.pathname === "/api/term" && req.method === "GET") {
      return send(res, 200, { sessions: terms.list() });
    }
    // @ 跨工作空间转交（issue: 输入框里的 @）。传输层就是 `session send` 那条路，这里只做三件事：
    // 需要时按工作空间建会话、用服务端那一份信封把来源说清楚、把操作员的话原样接在后面。
    //
    // 为什么不是前端拼文案：信封是这个功能的协议（谁能被读、怎么读、带什么身份），只该有一份。
    // 为什么默认插话：这是操作员亲手点的转交，不是一条后台广播 —— 他要的是"那边现在就动手"，
    // 排在别人后面等于没转。0.55.0 起走 `mgr.prompt(..., { steer: true })`：那边正忙时把信封
    // 塞进它正在跑的那一回合（Hermes steer，不取消不重开）；没在忙就是普通一回合。
    if (url.pathname === "/api/bridge" && req.method === "POST") {
      const body = await readJson(req);
      const fromId = String(body.from ?? "");
      const userText = String(body.text ?? "").trim();
      const to = (body.to ?? {}) as { kind?: string; workspace?: string; id?: string };
      const allRows = [...mgr.list(), ...mgr.cockpitCold().rows];
      const fromRow = allRows.find((s) => s.id === fromId) ?? null;
      if (!fromId) return send(res, 400, { error: "from is required" });
      if (!fromRow) return send(res, 404, { error: `no such session: ${fromId}` });
      if (!userText) return send(res, 400, { error: "text is required" });
      let targetId = "";
      let targetCwd: string | null = null;
      let created = false;
      if (to.kind === "new") {
        let cwd = String(to.workspace ?? "").trim();
        if (!cwd) return send(res, 400, { error: "workspace is required for kind=new" });
        if (cwd === "~") cwd = homedir();
        else if (cwd.startsWith("~/")) cwd = path.join(homedir(), cwd.slice(2));
        if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
          return send(res, 400, { error: `cwd not a directory: ${cwd}` });
        }
        // Same backend as the session the operator is standing in: they are delegating to the same
        // kind of agent in a different tree, not asking for a different runtime.
        const info = await mgr.create(fromRow.backend, cwd, bridgeTitle(fromRow.title, fromRow.id, userText));
        targetId = info.id;
        targetCwd = cwd;
        created = true;
        emit(sessionsEvent());
        // `create()` returns before the ACP handshake, and a prompt against a `starting` slot throws
        // "session not ready" — the page survives that by queueing, a server-side caller does not.
        try {
          await mgr.awaitReady(targetId);
        } catch (e) {
          // 建了一半的会话不能留在 rail 上：它会变成一行「← 来源标题」的空壳，而且没有任何线索
          // 说明为什么 —— 收掉它，把真正的原因（`lastError`/stderr 尾）说人话交给页面。
          const why = String((e as Error)?.message ?? e).slice(0, 300);
          try { await mgr.closeSession(targetId); } catch { /* best effort: the row goes with the process */ }
          emit(sessionsEvent());
          return send(res, 409, {
            error: `目标会话没能启动：${why === `no such session: ${targetId}` ? "agent 没完成握手（可能连不上或配置有误）" : why}`,
            code: "target_not_ready", id: targetId, created: true,
          });
        }
      } else if (to.kind === "session") {
        targetId = String(to.id ?? "");
        const target = allRows.find((s) => s.id === targetId) ?? null;
        if (!target) return send(res, 404, { error: `no such session: ${targetId}` });
        targetCwd = target.workspace || target.cwd;
        // A cold slot cannot run a turn, and the operator's intent here is explicit ("到那边去修"),
        // so waking is part of the action rather than a flag they must know about.
        if (target.cold) {
          try {
            await mgr.resume(targetId);
            // `resume` 对一个已经在 map 里的槽位会直接返回 —— 那个槽位可能还没有 conn。
            // 真正的判据是握手完成，和 kind=new 走同一条等待。
            await mgr.awaitReady(targetId);
          } catch (e) {
            const why = String((e as Error)?.message ?? e).slice(0, 300);
            return send(res, 409, { error: `没能唤醒目标会话：${why}`, code: "wake_failed", id: targetId });
          }
        }
      } else {
        return send(res, 400, { error: 'to.kind must be "new" or "session"' });
      }
      // 转交给自己没有意义：那会 cancel 掉你正在跑的回合，还给自己的话贴上一张「来自别处」的标签。
      if (targetId === fromId) {
        return send(res, 400, { error: "目标和来源是同一个会话 —— 想换个话题直接在这里说就行", code: "self_target" });
      }
      const envelope = buildBridgeEnvelope({
        from: fromRow.id,
        fromTitle: fromRow.title,
        fromCwd: fromRow.workspace || fromRow.cwd,
        userText,
      });
      // 投递必须**等到回合真的开起来**才算数。
      //
      // 上一版这里是 `void mgr.prompt(...).catch(console.error)`，于是同步 try/catch 永远到不了：
      // `prompt` 是 async，它只会 reject。目标忙到不肯让出话筒（settle 超时）、目标进程刚好死掉，
      // 这些情况下信封没送出去，接口却回 200 —— 操作员看到的是「已转交」，实际什么也没发生。
      // 形状照抄已经解决过同一个问题的 cockpit `send`（index.ts:900-930）：race「回合开起来」与「prompt 失败」。
      //
      // 同一目标的投递还要串行：两个标签页同时打到冷会话时，两次 `resume` 会看见彼此半建的槽位，
      // 第二次直接 `session not ready`，一封信封就这么没了。
      const deliver = async (): Promise<void> => {
        let promptErr: unknown = null;
        let markStarted: (() => void) | null = null;
        const started = new Promise<void>((r) => { markStarted = r; });
        const turn = mgr.prompt(targetId, userText, [], {
          steer: true,
          origin: { sessionId: fromRow.id, title: fromRow.title ?? null },
          originKind: created ? "spawn" : "handoff",
          // issue #120: the envelope is provenance + "how to read the source", never the operator's
          // words. It rides as a model-bound note; Studio's own transcript keeps it via localText.
          surface: dispatchSurface(
            { sessionId: fromRow.id, title: fromRow.title ?? null },
            created ? "spawn" : "handoff",
            envelope,
          ),
          localText: envelope,
          onTurnStarted: () => markStarted?.(),
        });
        const ok = await Promise.race([
          started.then(() => true),
          turn.then(() => false, (e) => { promptErr = e; return false; }),
        ]);
        if (!ok) {
          const why = String((promptErr as Error)?.message ?? promptErr ?? "turn did not start").slice(0, 300);
          return send(res, 409, {
            error: `没能把这句话交给目标会话：${why}`,
            code: "deliver_failed", id: targetId, created,
          });
        }
        // 回合已经开起来了：从这里往后的失败由目标会话自己的转录呈现，这边不再替它负责。
        void turn.catch((e: unknown) => {
          console.error(`[hermes-studio] bridge turn in ${targetId} failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
        });
        return send(res, 200, { id: targetId, created, cwd: targetCwd });
      };
      const prev = bridgeDeliveries.get(targetId) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(deliver);
      bridgeDeliveries.set(targetId, next.finally(() => {
        if (bridgeDeliveries.get(targetId) === next) bridgeDeliveries.delete(targetId);
      }));
      return next;
    }
    // Issue #84: the 主 agent has exactly one door — this route. There is deliberately no
    // "promote this session" API: an ordinary session is bound to a project directory and must not
    // gain the cross-session write exemption by being renamed.
    if (url.pathname === "/api/main-bot" && req.method === "POST") {
      try {
        const { info, created, cwd } = await mgr.ensureMainBot();
        emit(sessionsEvent());
        return send(res, created ? 201 : 200, { session: info, created, cwd });
      } catch (e) {
        return send(res, 500, { error: String((e as Error)?.message ?? e), code: "main_bot_failed" });
      }
    }
    if (url.pathname === "/api/sessions" && req.method === "POST") {
      const body = await readJson(req);
      const backendRaw = String(body.backend ?? "");
      const beRow = store.getBackend(backendRaw);
      const backend = beRow || Object.prototype.hasOwnProperty.call(BACKENDS, backendRaw)
        ? (backendRaw as BackendId)
        : null;
      if (!backend) return send(res, 400, { error: `unknown backend: ${backendRaw}` });
      let cwd = String(body.cwd ?? "").trim();
      // A row may carry a default working directory: that is where its kind of work belongs
      // (e.g. a "hermes fork, dev tree" row that should always start in the checkout).
      if (!cwd && beRow?.cwd) cwd = beRow.cwd;
      if (!cwd || cwd === "~") cwd = homedir();
      else if (cwd.startsWith("~/")) cwd = path.join(homedir(), cwd.slice(2));
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
        return send(res, 400, { error: `cwd not a directory: ${cwd}` });
      }
      const info = await mgr.create(backend, cwd, body.title ? String(body.title) : undefined);
      emit(sessionsEvent());
      return send(res, 201, info);
    }
    const sessMatch = url.pathname.match(/^\/api\/sessions\/([\w-]+)(\/.*)?$/);
    if (sessMatch) {
      const id = sessMatch[1];
      const sub = sessMatch[2] ?? "";
      if (req.method === "GET" && sub === "/detail") {
        // The rail ships slim rows for cold/archived sessions; opening one fetches its full row here
        // in the background. Never spawns a process — this is a read of state we already hold.
        const info = mgr.fullInfo(id);
        if (!info) return send(res, 404, { error: `no such session: ${id}`, code: "not_found", id });
        return send(res, 200, info);
      }
      if (req.method === "DELETE" && sub === "") {
        // awaited on purpose: closeSession is async and a floating rejection
        // here used to kill the whole server (QA#19, unhandled rejection)
        if (mgr.hasSession(id)) {
          await mgr.closeSession(id);
          // 工作播报 (#23): a closed session's observer and its watch entry have no future. Before
          // this, `forget()` had zero call sites and the map only grew.
          hub?.forget(id);
          return send(res, 200, { closed: id });
        }
        // not live: either a cold slot the operator wants gone, or an unknown id.
        // Purging is what makes the rail's "on disk · N" list manageable (M4).
        if (store.deleteSession(id)) {
          hub?.forget(id);
          emit(sessionsEvent());
          return send(res, 200, { purged: id });
        }
        // 稳定码 + 人话分开（#73）：CLI/脚本按 `code` 分支，页面显示 `error` 那句话。
        return send(res, 404, { error: `no such session: ${id}`, code: "not_found", id });
      }
      if (req.method === "POST" && sub === "/stage") {
        // 会话标签 (rail 的第二种分组): the operator's own statement about where this piece of work
        // stands. Accepts POST as well as PATCH so the browser and the CLI can share one endpoint.
        try {
          const body = await readJson(req);
          const stage = body.stage;
          if (!isSessionStage(stage)) {
            return send(res, 400, { error: `stage wants unclassified|todo|doing|done, got ${JSON.stringify(stage ?? null)}`, code: "bad_stage" });
          }
          const source = body.source === "cli" ? "cli" : "manual";
          const info = await mgr.setStage(id, stage, source);
          return send(res, 200, info);
        } catch (e) {
          return send(res, 404, { error: String((e as Error)?.message ?? e) });
        }
      }
      if (req.method === "POST" && sub === "/archive") {
        // 归档: the operator's own storage decision (and it stops a live process — see
        // SessionManager.setArchived). Distinct from DELETE, which on a LIVE slot only closes it and
        // on a COLD one purges the record: 归档 is the middle statement, and before this route the UI
        // had no way to make it.
        try {
          const info = await mgr.setArchived(id, true);
          hub?.forget(id);
          emit(sessionsEvent());
          return send(res, 200, info);
        } catch (e) {
          const msg = String((e as Error)?.message ?? e);
          // Issue #84: 主 agent 没有「归档」这一说 —— 400（不是 404：会话在，是动作不允许）,
          // 让人一眼看出是规则拒绝而不是打错 id。
          if (msg === "main_bot_not_archivable") {
            return send(res, 400, { error: "主 agent 不能归档；不想用了直接删除（删除即消失）", code: "main_bot_not_archivable", id });
          }
          return send(res, 404, { error: msg, ...(/no such session/.test(msg) ? { code: "not_found", id } : {}) });
        }
      }
      if (req.method === "POST" && sub === "/unarchive") {
        // 取消归档: moves the flag only. Waking the slot is a SEPARATE /resume, so a restore that
        // cannot load leaves a visible cold slot in 工作空间 instead of an error nobody asked for.
        try {
          const info = await mgr.setArchived(id, false);
          emit(sessionsEvent());
          return send(res, 200, info);
        } catch (e) {
          return send(res, 404, { error: String((e as Error)?.message ?? e) });
        }
      }
      if (req.method === "POST" && sub === "/discard-lost-turn") {
        // #96's action half: a turn the last restart lost blocks this session until someone
        // acknowledges it, and the acknowledgement is destructive (the input is never replayed), so
        // it is its own button and its own endpoint — never a side effect of resume.
        try {
          const out = await mgr.discardLostTurn(id);
          emit(sessionsEvent());
          return send(res, 200, out);
        } catch (e) {
          return send(res, 400, { error: String((e as Error)?.message ?? e) });
        }
      }
      if (req.method === "POST" && sub === "/resume") {
        // AC5's other half: bring a cold slot back to life (respawn + loadSession)
        try {
          const info = await mgr.resume(id);
          emit(sessionsEvent());
          return send(res, 200, info);
        } catch (e) {
          // A cold slot the agent can no longer adopt is NOT a server fault and NOT an outage:
          // 409 with the reason and BOTH homes, so the client can say why and offer the only
          // useful action (delete it). Before this the operator got a slot that said "ready" and
          // silently ate every message (measured 2026-10-06 — see SessionUnavailable).
          if (e instanceof SessionUnavailable) {
            emit(sessionsEvent());
            return send(res, 409, {
              error: e.message,
              code: e.code,
              sessionHome: e.sessionHome,
              rowHome: e.rowHome,
              // `busy_turn` only: how long the agent says its own turn still needs (#238), so the
              // client can show a countdown instead of asking the operator to click again; and
              // whether that wait can be short-circuited by stopping it (#107).
              retryAfterMs: e.retryAfterMs,
              takeoverAvailable: e.takeoverAvailable,
            });
          }
          throw e;
        }
      }
      if (req.method === "POST" && sub === "/takeover") {
        // #107: 操作者不想等那一轮跑完时的唯一动作 —— 先打断它（哪怕它是定时任务/通知回合/另一个浏览器
        // 起的），再把这个槽位接管过来。两件事必须是同一个请求：分开做的那段窗口正是「停也停不了、恢复
        // 也恢复不了」——先是租约挡着 resume，停完槽位又还空着。
        const stop = await mgr.stopTurn(id, { kind: "user" });
        console.log(`[hermes-studio] takeover ${id}: stop ${stop.status}${stop.woke ? " (woke the slot first)" : ""}`);
        try {
          const info = await mgr.resume(id, { takeover: stop.status !== "stopped" });
          emit(sessionsEvent());
          return send(res, 200, info);
        } catch (e) {
          if (e instanceof SessionUnavailable) {
            emit(sessionsEvent());
            return send(res, 409, {
              error: e.message,
              code: e.code,
              sessionHome: e.sessionHome,
              rowHome: e.rowHome,
              retryAfterMs: e.retryAfterMs,
              takeoverAvailable: e.takeoverAvailable,
            });
          }
          throw e;
        }
      }
      if (req.method === "POST" && sub === "/restart") {
        // Swap the agent process under a LIVE slot — the operator's "make this slot run the code I
        // just changed" button. Same session, same picks, new pid. A cold slot has no process to
        // replace: that is /resume, and saying so beats a 500.
        if (!mgr.hasSession(id)) return send(res, 404, { error: `session ${id} has no running agent — resume it instead` });
        try {
          const info = await mgr.restart(id);
          emit(sessionsEvent());
          return send(res, 200, info);
        } catch (e) {
          // Same refusal shape as /resume: the agent could not adopt the session in this home, and
          // the only useful action is the same one (delete the dead slot).
          if (e instanceof SessionUnavailable) {
            emit(sessionsEvent());
            return send(res, 409, {
              error: e.message,
              code: e.code,
              sessionHome: e.sessionHome,
              rowHome: e.rowHome,
              // `busy_turn` only: how long the agent says its own turn still needs (#238), so the
              // client can show a countdown instead of asking the operator to click again; and
              // whether that wait can be short-circuited by stopping it (#107).
              retryAfterMs: e.retryAfterMs,
              takeoverAvailable: e.takeoverAvailable,
            });
          }
          throw e;
        }
      }
      if (req.method === "POST" && sub === "/voice-transcript") {
        // 实时通话的语音文字（用户说的 / 助手念的）在挂断时写进会话记录，标注为语音通话；
        // 以前只有交给 agent 的委派才落库，模型直接回答的闲聊退出后就没了。
        const body = await readJson(req).catch(() => null);
        const raw = body && Array.isArray(body.entries) ? body.entries : null;
        if (!raw) return send(res, 400, { error: "entries[] required" });
        if (!store.getSession(id) && !mgr.hasSession(id)) return send(res, 404, { error: "session not found" });
        let storedCount = 0;
        let skippedCount = 0;
        // #148 L3 兜底：relayed 标志丢失时，后台答案的转写会被当成前台自己的话落成 voice 行。
        // 与近窗 agent 行同文（忽略空白与标点）的 assistant 转写拒收 —— 那段字已经在聊天记录里了。
        const recentAgentKeys = new Set(
          store.messagesLastKinds(id, ["agent"], 8).map((m) => relayEchoKey(textOf(m.payload))),
        );
        // #148：voice 行不在任何一轮的写入路径里，按说话时刻反查轮次归属（规则见 live-echo.ts）。
        const turnStarts = store.turnStarts(id);
        for (const item of raw.slice(0, 200)) {
          if (!item || typeof item !== "object") continue;
          const e = item as { role?: unknown; text?: unknown; at?: unknown };
          const role = e.role === "assistant" ? "assistant" : e.role === "user" ? "user" : null;
          const text = typeof e.text === "string" ? e.text.trim().slice(0, 8000) : "";
          if (!role || !text) continue;
          if (role === "assistant" && recentAgentKeys.has(relayEchoKey(text))) {
            skippedCount++;
            continue;
          }
          // 客户端传来的是这句开始说话的时刻；防本机时钟跳到未来把行排到所有消息前面，
          // 只接受不晚于现在的值（宽容 5 秒），其余回落到写库时刻。
          const rawAt = typeof e.at === "number" && Number.isFinite(e.at) && e.at > 0 ? e.at : Date.now();
          const at = Math.min(rawAt, Date.now() + 5_000);
          const turnId = voiceTurnId(turnStarts, at, role);
          const message = store.appendMessage({
            sessionId: id, kind: "voice", payload: { role, text }, createdAt: at,
            ...(turnId !== undefined ? { turnId } : {}),
          });
          storedCount++;
          emit({ t: "message", message });
        }
        return send(res, 200, { stored: storedCount, skipped: skippedCount });
      }
      if (req.method === "GET" && sub === "/messages") {
        // Paging contract (M4):
        //   no params / tail=1   -> NEWEST page, oldest-first, hasOlder says more exist above
        //   before=<seq>         -> the previous page above that seq
        //   after=<seq>          -> forward replay rows from a reconnect anchor (WS path)
        // Page size is env-tunable so the paging path is testable without 500+ messages.
        const pageSize = Number(process.env.HERMES_STUDIO_HISTORY_PAGE || 500);
        const before = url.searchParams.get("before");
        const after = url.searchParams.get("after");
        if (before != null) {
          const page = store.messagesBefore(id, Number(before), Math.min(pageSize, 200));
          return send(res, 200, { messages: page.messages, hasOlder: page.hasMore });
        }
        if (after != null && !url.searchParams.has("tail")) {
          const msgs = store.messagesAfter(id, Number(after), pageSize);
          return send(res, 200, { messages: msgs, hasOlder: false });
        }
        const page = store.messagesTail(id, pageSize);
        return send(res, 200, { messages: page.messages, hasOlder: page.hasOlder });
      }
      if (req.method === "GET" && sub === "/skill-content") {
        // The usage preview knows only a session id. Resolve the skill through that session's
        // backend row — the same home/profile that spawned the agent — instead of the server's
        // inherited HERMES_HOME. This is what made the popover say 读取失败 on a real home.
        const name = url.searchParams.get("name") ?? "";
        try {
          const scope = scopeForSession(store, id);
          return send(res, 200, skillContent(scope, name, url.searchParams.get("file"), process.env));
        } catch (e) {
          if (e instanceof SkillsError) {
            return send(res, e.status, { error: e.code, message: e.message });
          }
          throw e;
        }
      }
      if (req.method === "GET" && sub === "/tool-usage") {
        // Aggregated tool/skill frequency for the usage preview. Server-side so page reloads and a
        // second device see the same numbers (the front-end's loaded `v.msgs` only covers one page).
        // range: session | day | turn:N (N = last N user-turns).
        const raw = url.searchParams.get("range") ?? "session";
        let range: "session" | "day" | number = "session";
        if (raw === "day") range = "day";
        else if (raw.startsWith("turn:")) {
          const n = Number(raw.slice(5));
          if (Number.isFinite(n) && n > 0) range = Math.min(Math.floor(n), 50);
        }
        const items = store.toolUsage(id, range);
        return send(res, 200, { range: raw, items });
      }
      if (req.method === "POST" && sub === "/prompt") {
        const body = await readJson(req);
        const text = String(body.text ?? "").trim();
        const attachments = Array.isArray(body.attachments) ? body.attachments as PromptAttachment[] : [];
        if (!text && !attachments.length) return send(res, 400, { error: "empty prompt", code: "empty_prompt" });
        // #138: a stored row is not a live session. Wake FIRST, wait until it can really accept a
        // turn, then hand the words over. Every failure here is explicit and non-2xx — the old
        // fire-and-forget 202 {"ok":true} made a discarded prompt look delivered.
        const wasLive = mgr.isLive(id);
        if (!wasLive) {
          try {
            await mgr.resume(id);
          } catch (e) {
            const msg = describeAcpError(e);
            const code = e instanceof SessionUnavailable ? e.code
              : /no such session|unknown session|not_found/i.test(msg) ? "session_not_found"
              : "session_wake_failed";
            const status = code === "session_not_found" ? 404 : 409;
            emit(sessionsEvent());
            return send(res, status, { ok: false, code, error: msg, id });
          }
          if (!mgr.isLive(id)) {
            emit(sessionsEvent());
            return send(res, 409, {
              ok: false, code: "session_not_ready",
              error: `session ${id} was woken but is not ready to accept a turn`, id,
            });
          }
        }
        // fire & forget after the liveness/wake gate: stream arrives via WS; the client watches
        // turn-start/end. `delivered` says WHICH path took the words, never just "ok".
        void runPrompt(
          id, text, attachments, body.steer === true || body.interrupt === true,
          typeof body.pid === "string" ? body.pid : undefined,
          typeof body.rowId === "string" ? body.rowId : undefined,
          body.via === "live-call" ? "live-call" : undefined,
        );
        return send(res, 202, {
          ok: true,
          delivered: wasLive ? "direct" : "after_wake",
        });
      }
      if (req.method === "POST" && sub === "/workspace") {
        const body = await readJson(req);
        const raw = String(body.path ?? "").trim();
        // Empty clears the override ("back to the cwd this slot was spawned in").
        let workspace: string | null = null;
        if (raw) {
          workspace = expandUserPath(raw);
          if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
            return send(res, 400, { error: `not a directory: ${workspace}` });
          }
        }
        const info = (() => {
          try {
            return mgr.setWorkspace(id, workspace);
          } catch (e) {
            const msg = String((e as Error)?.message ?? e);
            if (msg === "main_bot_workspace_fixed") {
              return send(res, 400, {
                error: "Main Bot 的工作空间由驾驶舱内置，不能改",
                code: "main_bot_workspace_fixed",
                id,
              });
            }
            return send(res, /no such session/.test(msg) ? 404 : 400, { error: msg });
          }
        })();
        if (!info || res.writableEnded) return undefined;
        emit(sessionsEvent());
        return send(res, 200, info);
      }
      if (req.method === "GET" && sub === "/export") {
        // ACP has no "export" (the protocol only carries the stream; AionUi does this over
        // its own storage too) — we render from OUR persisted rows. `?format=json` is the
        // lossless dump, markdown is the readable transcript. Works for cold sessions
        // without waking the agent: no live process needed, just the DB.
        const row = store.getSession(id);
        if (!row) return send(res, 404, { error: `no such session: ${id}` });
        const format = url.searchParams.get("format") === "json" ? "json" : "md";
        const header: ExportSessionHeader = {
          id: row.id, title: row.title, backend: row.backend, cwd: row.cwd,
          workspace: row.workspace ?? null, acpSessionId: row.acpSessionId,
          createdAt: row.createdAt,
        };
        const all = store.messagesTail(id, Number.MAX_SAFE_INTEGER).messages;
        const body = format === "json" ? renderJson(header, all) : renderMarkdown(header, all);
        res.writeHead(200, {
          "content-type": format === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8",
          "content-disposition": `attachment; filename="${exportFilename(row.title, format === "json" ? "json" : "md").replace(/[^\x20-\x7e]/g, "_")}"`,
        });
        res.end(body);
        return undefined;
      }
      if (req.method === "POST" && sub === "/rename") {
        const body = await readJson(req);
        const raw = body.title;
        // absent/null or an all-blank string = clear back to the generated title
        const title = raw == null ? null : String(raw);
        try {
          const info = mgr.rename(id, title);
          emit(sessionsEvent());
          return send(res, 200, info);
        } catch (e) {
          const msg = String((e as Error)?.message ?? e);
          return send(res, /no such session/.test(msg) ? 404 : 400, { error: msg });
        }
      }
      if (req.method === "POST" && sub === "/title/regenerate") {
        try {
          // Ask the agent to name this conversation from its CURRENT content (via a throwaway
          // fork), falling back to the latest prompt when it cannot. The store's authority
          // rule decides whether the visible title moves; `via` says which producer answered.
          const info = await mgr.regenerateTitle(id);
          emit(sessionsEvent());
          return send(res, 200, { info, via: mgr.lastTitleVia });
        } catch (e) {
          const msg = describeAcpError(e);
          if (/no such session/.test(msg)) return send(res, 404, { error: msg });
          return send(res, 409, { error: msg });
        }
      }
      if (req.method === "POST" && sub === "/speech-summary") {
        /** The endpoint this session's OWN model lives on. Read per request: the operator can
         *  switch the model from the toolbar and the next long press must follow it. */
        const sessionRoute = (): { route: SpeechRoute | null; why: string } => {
          const row = store.getSession(id);
          if (!row) return { route: null, why: "会话不在库里" };
          const be = store.listBackends().find((b) => b.id === row.backend);
          // LIVE first, store second (#36). The ACP handshake reports the model, and the live
          // session object holds it — but `sessions.models` is flushed later (observed: JSON null
          // for every row on this box), so reading the store alone answered 「agent 未握手」 and
          // every summary silently fell back to the voice endpoint's qwen-flash.
          const live = mgr.list().find((s) => s.id === id);
          // THREE sources, in that order (issue #85): the live object, the row, and — the one that
          // was missing — the backend's cached ACP handshake. On a cold/historical session the first
          // two are both empty (every `sessions.models` column in the deployed DB was null), while
          // `backends.handshake.models.currentModelId` holds the id the agent actually last reported.
          // Without this source `modelId` was null for exactly the sessions the long-press menu is
          // used on, and the summary fell back to the voice endpoint's default model.
          const handshakeModel = (be?.handshake as { models?: { currentModelId?: string | null } } | null)
            ?.models?.currentModelId ?? null;
          const modelId = live?.models?.currentModelId
            ?? ((row.models ?? {}) as { currentModelId?: string | null }).currentModelId
            ?? handshakeModel
            ?? null;
          // The provider keys live in this box's agent home, which is a property of the runtime —
          // not of the vendor that happens to be driving this session. A backend that owns no home
          // (mock, qoder) therefore still resolves a `deepseek:…` model through the Hermes home.
          const home = (be ? planFor(be).home : null) ?? HERMES_DEFAULT_HOME;
          return routeForModel(modelId, home);
        };
        // 语音总结 (the message speaker's long press): ONE stored message, made listenable.
        //
        // No agent, no fork, no history: the text goes to the voice endpoint's chat surface, the
        // same one ASR already posts to. The BODY of the message is read from the store by key —
        // the browser does not get to say what reaches the model, and the server's copy is what the
        // operator actually saw on screen.
        const cfg = summarySettings();
        if (!cfg.enabled) return send(res, 409, { error: "语音总结已关闭（设置 → 语音总结）", code: "disabled" });

        /** Resolve a fixed provider+model pick (Settings → 语音总结) against the same home the
         *  session's own route reads. The endpoint and key are never stored in Studio settings. */
        const fixedRoute = (): { route: SpeechRoute | null; why: string } => {
          const row = store.getSession(id);
          const be = row ? store.listBackends().find((b) => b.id === row.backend) : undefined;
          const home = (be ? planFor(be).home : null) ?? HERMES_DEFAULT_HOME;
          return routeForProviderModel(cfg.provider, cfg.model, home);
        };
        const body = await readJson(req);
        const key = String(body.key ?? "").trim();
        if (!key) return send(res, 400, { error: "key is required" });
        const row = store.messageByKey(id, key);
        if (!row) return send(res, 404, { error: `no such message: ${key}` });
        // 字数档 (issue from the operator, 2026-10-18): the message speaker's long press offers
        // 100/150/200 字 next to 「按设置」. The count is the ONE thing that varies per call, and it
        // rides the prompt's existing `{maxChars}` placeholder — so this is the only place it has to
        // be honoured. Clamped to the same range the settings page validates, so a crafted body
        // cannot ask for a 10k-character invoice.
        // 全文总结版 (issue #83): 同一端点、同一路由链，只是「要它干什么」不同 —— 不是压成
        // {maxChars} 字，是覆盖全文的改写。字数档在 full 模式下没有意义（传了也不用）。
        const mode: "summary" | "full" = body.mode === "full" ? "full" : "summary";
        const asked = Math.round(Number(body.maxChars));
        const [clo, chi] = SUMMARY_CHARS_RANGE;
        const maxChars = Number.isFinite(asked) && asked >= clo && asked <= chi ? asked : cfg.maxChars;
        // Judge "short enough to just read" on what would actually be SPOKEN: voice.ts drops code
        // blocks, and a 20-line diff must not count as a long message worth a model call.
        const spoken = textOf(row.payload).replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim();
        // 全文版按「输入的比例」给输出预算：没有字数档可推导，且压得太狠就变回摘要了。
        // 0.7 tokens/字 是「改写比摘要长、比原文短」的量级，下限 1200 保证推理模型也能给出答案。
        const fullBudget = Math.max(1200, Math.round(spoken.length * 0.7));
        if (!spoken) return send(res, 409, { error: "这条消息没有可以念的文字", code: "empty" });
        // 全文版没有「字数档」这个概念，但「本来就短、直接念」这条仍然成立 —— 用 200 字的门槛，
        // 否则一句 300 字的话也会去买一次模型改写。
        const verbatimLimit = mode === "full" ? Math.max(200, maxChars) : maxChars;
        if (spoken.length <= verbatimLimit) {
          return send(res, 200, { ok: true, via: "verbatim", text: spoken, chars: spoken.length, ms: 0, maxChars, mode });
        }
        // Over the ceiling we REFUSE, loudly (#36). The old behaviour summarised the head and said
        // so in a footnote — but a summary that drops the second half is worse than none, because
        // that is where the conclusion lives. 20k chars is far above any reply worth listening to
        // and still stops a pasted 200 KB log from becoming an invoice.
        if (spoken.length > SUMMARY_MAX_INPUT_CHARS) {
          return send(res, 409, {
            error: `这条消息 ${spoken.length} 字，超出语音总结上限 ${SUMMARY_MAX_INPUT_CHARS} 字 —— 直接朗读，或截取要听的那段`,
            code: "too_long",
            chars: spoken.length,
            limit: SUMMARY_MAX_INPUT_CHARS,
          });
        }
        try {
          // `followSession` = exactly ONE target: the session's model, and a route that does not
          // resolve is an ERROR, not a cue to quietly bill another vendor (issue #85). With
          // `followSession` off and a fixed provider chosen, the same rule applies to that provider
          // + model pair. The legacy voice endpoint is only used when no provider is selected; the
          // voice surface serves 「说」 and 「听」 (TTS/ASR), and many deployments (e.g. Bailian
          // voice-only keys) forbid calling chat models there.
          let own: { route: SpeechRoute | null; why: string };
          let route: "session" | "fixed" | "voice";
          if (cfg.followSession) {
            own = sessionRoute();
            route = "session";
            if (!own.route) {
              return send(res, 409, {
                error: `这条会话的模型没法用来总结：${own.why}`,
                code: "no_route",
                why: own.why,
                // what the operator can do about it, next to the reason it happened
                hint: "把会话换到有端点的模型，或在 设置 → 语音总结 选择「固定 Provider 和模型」",
              });
            }
          } else if (cfg.provider.trim()) {
            own = fixedRoute();
            route = "fixed";
            if (!own.route) {
              return send(res, 409, {
                error: `固定的语音总结模型没法用：${own.why}`,
                code: "no_route",
                why: own.why,
                hint: "到 设置 → 语音总结 换一个有端点的 Provider/模型，或改回「跟随会话模型」",
              });
            }
          } else {
            own = { route: null, why: "" };
            route = "voice";
          }
          const model = own.route?.model || cfg.model || SUMMARY_MODEL_DEFAULT;
          const r = await summarizeForSpeech({
            text: spoken,
            maxChars,
            // 全文版用自己那份提示词：设置页那份是给「压成 N 字」用的，混用会让它照摘要的规矩办事。
            prompt: mode === "full" ? SUMMARY_FULL_PROMPT_DEFAULT : (cfg.prompt.trim() || SUMMARY_PROMPT_DEFAULT),
            ...(mode === "full" ? { maxOutputTokens: fullBudget } : {}),
            model,
            timeoutSec: cfg.timeoutSec,
            // Thinking stays ON for qwen3 models, capped at 200 tokens (operator's call, #36):
            // a little reasoning reads the sentence better than none, and 200 keeps it from
            // wandering the way the default 4000 did (measured 235 output tokens on a 40-char ask).
            thinkingBudget: /^qwen3/i.test(model) ? SUMMARY_THINKING_BUDGET : undefined,
            // A side call whose answer is a few spoken sentences: no thinking budget on TokenHub Hy.
            reasoningEffort: summaryReasoningEffort(own.route?.provider),
            endpoint: own.route ? { baseUrl: own.route.baseUrl, apiKey: own.route.apiKey } : undefined,
          });
          // Newlines are the one thing the model keeps ignoring: 「不要换行」 in the prompt is a
          // request, so the answer is normalised here — the note clamps to two lines and the TTS
          // chunker reads sentence by sentence, and a stray blank line costs both of them.
          const text = r.text.replace(/\s*\n+\s*/g, " ").replace(/\s{2,}/g, " ").trim();
          return send(res, 200, {
            ok: true, via: "model", text, chars: text.length,
            // echo the bucket: the note prints 「约 150 字」 and a summary that silently used the
            // configured number would make the menu look broken
            maxChars,
            mode,
            ms: r.ms, model,
            // which account this call was billed to — the note prints it, and a fallback that
            // silently used the OTHER provider would be a lie about the cost
            route,
            provider: own.route?.provider ?? "dashscope",
            routeNote: own.route ? own.route.source : (cfg.followSession ? own.why : "语音端点（设置 → 语音）"),
          });
        } catch (e) {
          // 409 = nothing is configured, 504 = we gave up waiting, 502 = the endpoint said no.
          // None of them may be papered over with the original text: a fallback that looks like a
          // summary is worse than an honest failure the UI can offer to retry.
          // #85: an upstream 4xx is the vendor telling us something ACTIONABLE (`model_not_allowed`,
          // a rejected key, a rate limit) — passing it out as 502 reads as 「语音网关挂了」 and sends
          // the operator to the wrong place. Those travel verbatim; only a real 5xx is our 502.
          const err = e as { code?: string; message?: string; upstreamStatus?: number };
          const up = err.upstreamStatus;
          const status = err.code === "not_configured" ? 409
            : err.code === "timeout" ? 504
              : up && up >= 400 && up < 500 ? up
                : 502;
          return send(res, status, {
            error: String(err.message ?? e),
            code: err.code ?? "upstream",
            ...(up ? { upstream_status: up } : {}),
          });
        }
      }
      if (req.method === "POST" && sub === "/fork") {
        try {
          // forking a cold session resumes it first (the call has to reach a live agent)
          const info = await mgr.fork(id);
          emit(sessionsEvent());
          return send(res, 200, info);
        } catch (e) {
          const msg = describeAcpError(e);
          if (/no such session|unknown session/.test(msg)) return send(res, 404, { error: msg });
          return send(res, /mid-turn|not ready/.test(msg) ? 409 : 400, { error: msg });
        }
      }
      if (req.method === "POST" && sub === "/model") {
        const body = await readJson(req);
        const modelId = String(body.modelId ?? "").trim();
        if (!modelId) return send(res, 400, { error: "modelId is required" });
        // #176: plain web click = switch + set profile default ("global"); the scope menu's
        // session-only branch sends scope:"session". Busy sessions queue (pending), never 409.
        if (body.scope !== undefined && body.scope !== "session" && body.scope !== "global") {
          return send(res, 400, { error: `scope must be "session" or "global", got ${JSON.stringify(body.scope)}` });
        }
        const scope = body.scope === "session" ? "session" : "global";
        try {
          return send(res, 200, await mgr.setModel(id, modelId, { scope }));
        } catch (e) {
          const msg = describeAcpError(e);
          // 409: the slot exists but has no live agent to switch (resume first)
          return send(res, /not ready|resume it first/.test(msg) ? 409 : 400, { error: msg });
        }
      }
      if (req.method === "POST" && sub === "/context-limit") {
        const body = await readJson(req);
        const raw = body.limit;
        const limit = raw === null || raw === "" || raw === undefined ? null : Number(raw);
        if (limit !== null && (!Number.isFinite(limit) || limit <= 0)) {
          return send(res, 400, { error: "limit must be a positive number of tokens (or null to clear)" });
        }
        return send(res, 200, mgr.setContextLimit(id, limit, {
          remember: body.remember === true,
          forgetModel: body.forgetModel === true,
        }));
      }
      if (req.method === "POST" && sub === "/mode") {
        const body = await readJson(req);
        await mgr.setMode(id, String(body.modeId));
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && sub === "/cancel") {
        // REST twin of the WS "cancel" command (API symmetry: QA#21 found the
        // endpoint missing, so scripted checks could not stop a turn)
        if (!mgr.hasSession(id)) return send(res, 404, { error: `no such session: ${id}` });
        await mgr.cancel(id, { kind: "user" });
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && sub === "/permission") {
        const body = await readJson(req);
        const requestId = String(body.requestId ?? "");
        if (!requestId) return send(res, 400, { error: "requestId required" });
        const ok = mgr.respondPermission(id, requestId, (body.decision as PermissionDecision) ?? { outcome: "cancelled" }, {
          optionKind: typeof body.optionKind === "string" ? body.optionKind : undefined,
          signature: typeof body.signature === "string" ? body.signature : undefined,
        });
        if (!ok) return send(res, 404, { error: `no pending permission: ${requestId}` });
        return send(res, 200, { ok: true });
      }
      if (sub === "/question" && req.method === "POST") {
        const body = await readJson(req);
        const requestId = String(body.requestId ?? "");
        if (!requestId) return send(res, 400, { error: "requestId required" });
        const decision = (body.decision as QuestionDecision | undefined) ?? { action: "decline" };
        if (!mgr.respondQuestion(id, requestId, decision)) {
          return send(res, 404, { error: `no pending question: ${requestId}`, code: "question_expired" });
        }
        return send(res, 200, { ok: true });
      }
      if (sub === "/side") {
        if (req.method === "GET") return send(res, 200, { items: mgr.btwThread(id) });
        if (req.method === "DELETE") return send(res, 200, { items: mgr.clearBtwThread(id) });
        if (req.method === "POST") {
          const body = await readJson(req);
          const question = String(body.question ?? "");
          if (!question.trim()) return send(res, 400, { error: "question required" });
          try {
            const items = await mgr.btwAsk(id, question);
            return send(res, 200, { items });
          } catch (e) {
            const msg = describeAcpError(e);
            if (/not running|resume it first/.test(msg)) return send(res, 409, { error: msg, code: "not_running" });
            if (/does not support/.test(msg)) return send(res, 409, { error: msg, code: "unsupported" });
            if (/还在回答中/.test(msg)) return send(res, 409, { error: msg, code: "busy" });
            return send(res, 400, { error: msg });
          }
        }
      }
    }
    if (url.pathname === "/api/brand" && req.method === "GET") {
      // Public on purpose (like /healthz and /api/version): display metadata only — the login
      // page itself needs the name and tagline before anyone is signed in. No paths are exposed.
      const b = getBrand();
      return send(res, 200, {
        name: b.name, shortName: b.shortName, description: b.description,
        tagline: b.tagline, themeColor: b.themeColor, source: b.source,
        default: b.isDefault, version: b.version,
      });
    }
    if (url.pathname === "/api/version" && req.method === "GET") {
      // Which bundle the server is serving RIGHT NOW. A page compares this with the script it
      // actually loaded: a WebView (the Android app) or a tab left open across a deploy keeps
      // running the JS it loaded, and then "the fix isn't there" is indistinguishable from
      // "the fix is broken" — measured, and it cost a whole round.
      let asset: string | null = null;
      try {
        const html = fs.readFileSync(path.join(WEB_DIST, "index.html"), "utf8");
        asset = html.match(/\/assets\/index-([A-Za-z0-9_-]+)\.js/)?.[1] ?? null;
      } catch { /* no build on disk (dev server without dist) */ }
      // …and `dev`: WHICH INSTANCE this is. Only two things in the UI care, and both are about
      // keeping a QA backend out of the operator's way — the mock agent shows up in the new-session
      // form on a dev instance only. The marker is the dev runner's own environment (`DEV_TREE`,
      // written by scripts/dev.sh; also HERMES_STUDIO_DEV=1 for a launcher of one's own); the live
      // launcher sets neither, so live answers false. An instance-level fact, so it rides the
      // endpoint that already describes the instance rather than every backend row.
      const dev = Boolean(process.env.DEV_TREE) || process.env.HERMES_STUDIO_DEV === "1";
      // `commit`: the code THIS process booted from (see BOOT_COMMIT). It is the only honest answer
      // to "did the release actually land", because the tree can be moved under a running server.
      return send(res, 200, { version: STUDIO_VERSION, asset, dev, commit: BOOT_COMMIT });
    }
    if (url.pathname.startsWith("/api/")) return send(res, 404, { error: "not_found" });
    return serveStatic(req, res);
  } catch (err) {
    // "no such X" is a client error, not a server fault (QA#24)
    const msg = String((err as Error)?.message ?? err);
    const code = /no such session|no pending permission/.test(msg) ? 404 : 500;
    return send(res, code, { error: msg });
  }
};

/** `content-disposition` for a real download. Two `filename`s on purpose: the plain one is what a
 *  pre-RFC-5987 client reads (non-ASCII folded to `_`, quotes and backslashes neutralised so the
 *  header cannot be broken open), and `filename*` carries the real name — spaces and Chinese
 *  included — for every browser in support today. */
function attachmentOf(filePath: string): string {
  const name = path.posix.basename(filePath) || "download";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** 忙只有两条出口：稍后重试，或确认要插话（--steer；旧名 --interrupt）。0.44.4 issue #131：0.44.3 的
 *  隐式排队是错误设计，已整体撤回——忙目标一律 409，消息不投递、不排队、不登记。只回一个
 *  `target_busy` 码，调用方（多数是另一个 agent）才会盲试——实测连试 11 次。文案写全：**无论
 *  带不带 --reply-on-done 都一样**，指路 --steer / 稍后重发。 */
const targetBusyBody = (to: string, interruptible = true): Record<string, unknown> => ({
  error: COCKPIT_ERRORS.targetBusy,
  code: COCKPIT_ERRORS.targetBusy,
  queued: false,
  registered: false,
  message: interruptible
    ? `目标会话 ${to} 正忙；需要现在就说请带 --steer（0.55.0 起把这句话塞进它正在跑的回合，不取消重开），否则请等这一轮结束后重发。`
    : `目标会话 ${to} 正在跑一个回合。请稍后重试；这个动作不支持抢占。`,
  hint: interruptible ? "retry_later | --steer to insert into the running turn" : "retry_later",
});

/** 面板操作哪个 hermes 目标：`?backend=<id>` 指定，否则第一个 kind=hermes 的 backend 行。
 *  home/profile 直接取那一行的语义（与 spawn 时给 agent 的完全一致），所以面板显示的作业就是
 *  那个后端真会跑的那批。 */
function cronTargetOf(url: URL): CronTarget | null {
  const rows = store.listBackends();
  const want = url.searchParams.get("backend");
  const row = want ? rows.find((r) => r.id === want) : rows.find((r) => r.kind === "hermes");
  if (!row || row.kind !== "hermes") return null;
  return {
    home: (row.home ?? "").trim() || HERMES_DEFAULT_HOME,
    profile: (row.profile ?? "").trim() || null,
    // 行里的 cmd 通常是 `hermes`（PATH 解析）或一个绝对路径；两者 execFile 都认。
    cmd: (row.cmd ?? "").trim() || "hermes",
  };
}

/** Account usage uses the SAME backend row semantics as cron (home/profile/cmd) plus the row's
 *  env, because credential resolution happens in the runtime CLI and a row may point PYTHONPATH
 *  at a custom fork tree. A non-hermes backend (mock/qoder) has no Hermes account usage → null. */
function accountUsageTargetOf(url: URL): AccountUsageTarget | null {
  const rows = store.listBackends();
  const want = url.searchParams.get("backend");
  const row = want ? rows.find((r) => r.id === want) : rows.find((r) => r.kind === "hermes");
  if (!row || row.kind !== "hermes") return null;
  const plan = planFor(row);
  return {
    backend: row.id,
    home: plan.home || HERMES_DEFAULT_HOME,
    profile: (row.profile ?? "").trim() || null,
    cmd: (row.cmd ?? "").trim() || "hermes",
    env: { ...(row.env ?? {}) },
    // Read on every request (cached per day key in the service) so saving the Settings select
    // changes the `--cycle-start-day` argument on the next picker read, without a restart.
    openaiCycleStartDay: getSettings().prefs.openaiCycleStartDay,
  };
}

const accountUsage = createAccountUsageService();

const httpServer = createServer(handleRequest);

// ---- WebSocket ----
// noServer + a manual upgrade hook: the handshake must be authenticated *before*
// it becomes a socket. A browser cannot set headers on a WS handshake, so auth
// rides on the cookie (sent automatically, same-origin) — or ?token= for scripts.
const wss = new WebSocketServer({ noServer: true });
// Bound to the single HTTP listener; this handler reads the cookie / ?token=, never the scheme.
const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
  const url = new URL(req.url ?? "/", "http://x");
  // The companion's socket carries its own device token in the query — a phone cannot set
  // headers on a handshake any more than a browser can — so it is checked before the
  // operator's cookie/Basic gate.
  if (url.pathname === "/api/notify/ws") {
    notify.handleUpgrade(req, socket, head);
    return;
  }
  // The IDE's own sockets ride the same whitelist step (issue #77 rule 2): HTTP forwarded but upgrade
  // refused is an IDE whose editor never finishes loading, with nothing in the UI to say why.
  if (url.pathname !== "/ws" && url.pathname !== "/ws/term" && url.pathname !== "/ws/asr" && url.pathname !== "/ws/tts" && !ide.ownsPath(url.pathname)) {
    socket.destroy();
    return;
  }
  if (!auth.verifyBasic(req.headers.authorization)) {
    // Same outer lock as HTTP: browsers resend cached Basic credentials on the
    // handshake, so a logged-in browser passes; anything else gets nothing.
    socket.write(`HTTP/1.1 401 Unauthorized\r\nwww-authenticate: ${auth.basicRealm()}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    socket.destroy();
    return;
  }
  if (!auth.authenticate(req.headers, url)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    socket.destroy();
    return;
  }
  // Web IDE sockets (issue #77), after the same cookie check the cockpit's own sockets pass — an
  // unauthenticated upgrade gets the 401 above, never a pipe to the IDE.
  if (ide.handleUpgrade(req, socket, head, url)) return;
  if (url.pathname === "/ws/term") {
    termWss.handleUpgrade(req, socket, head, (ws) => termWss.emit("connection", ws, req, url));
    return;
  }
  if (url.pathname === "/ws/asr") {
    asrWss.handleUpgrade(req, socket, head, (ws) => asrWss.emit("connection", ws, req, url));
    return;
  }
  if (url.pathname === "/ws/tts") {
    ttsWss.handleUpgrade(req, socket, head, (ws) => ttsWss.emit("connection", ws, req, url));
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
};
httpServer.on("upgrade", handleUpgrade);
wss.on("connection", (ws) => {
  const clientId = randomUUID().slice(0, 8);
  // Any frame — including a pong — proves the peer is alive (see the heartbeat below).
  (ws as WebSocket & { isAlive?: boolean }).isAlive = true;
  ws.on("pong", () => { (ws as WebSocket & { isAlive?: boolean }).isAlive = true; });
  clients.set(clientId, { ws, lastSeen: new Map() });
  const sendEvt = (e: ServerEvent) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(e));
  };
  sendEvt({ t: "hello", clientId, resumed: false });
  sendEvt(sessionsEvent());
  sendEvt(watchService.snapshotEvent()); // Activity surface state (watches + reminders)
  workflow.snapshot(); // 新连接补发实例快照，Agent工作流面板与会话列表各自独立

  // One gate per connection: frames on a socket are FIFO, their dispatch is not (issue #74).
  const gate = createFrameGate();
  ws.on("message", async (data) => {
    let cmd: ClientCommand;
    try {
      cmd = JSON.parse(String(data)) as ClientCommand;
    } catch {
      return;
    }
    try {
      switch (cmd.t) {
        case "resume": {
          // AC6: replay missed messages per session after client's lastSeq.
          // `partial: true` tells the client to MERGE into what it already
          // rendered — a rebuild from this tail would drop the pre-drop prefix
          // (QA#17: 26 chars vanished after a mid-turn reconnect).
          //
          // The tail starts a few rows BEFORE the client's lastSeq, because that seq is the last row the
          // client HOLDS, not the last version of it: a streamed reply is folded into one row that keeps
          // its seq, and a tool call's output lands after the call row exists — both GROW after the client
          // last saw them. Re-sending a row the client already has is free (the client re-applies it by
          // identity), while missing the tail of a grown row leaves a bubble frozen mid-sentence.
          const RESUME_OVERLAP = 8;
          for (const [sid, seq] of Object.entries(cmd.lastSeq)) {
            const msgs = store.messagesAfter(sid, Math.max(0, seq - RESUME_OVERLAP) - 1);
            if (msgs.length) sendEvt({ t: "messages", sessionId: sid, messages: msgs, hasMore: false, partial: true });
          }
          sendEvt(sessionsEvent());
          if (typeof cmd.watchCursor === "number" && cmd.watchCursor > 0) {
            const out = watchService.changesSince(cmd.watchCursor);
            for (const c of out.changes) {
              sendEvt({ t: "watch", watch: c.watch as import("../../shared/src/index.js").WatchView, cursor: c.seq });
            }
            sendEvt(watchService.snapshotEvent());
          } else {
            sendEvt(watchService.snapshotEvent());
          }
          break;
        }
        case "prompt": {
          // Deferred behind the control frames already in flight on this socket FOR THIS SESSION,
          // and not serialized behind other prompts: the agent owns turn order (issue #74).
          const held = gate.afterControl(cmd.sessionId, () => {
            void runPrompt(cmd.sessionId, cmd.text, cmd.attachments ?? [], cmd.steer === true || cmd.interrupt === true, cmd.pid, cmd.rowId, cmd.via);
          });
          // Held, not lost: the page's ack budget (8s) would otherwise expire while a cold
          // `set_model` is still probing, and it would report a message that IS about to run as
          // "not delivered" — inviting a retry that sends it twice.
          if (held && cmd.pid) sendEvt({ t: "prompt-held", sessionId: cmd.sessionId, pid: cmd.pid });
          break;
        }
        case "cancel": {
          // 同一个入口，同一条真相（#107/#108）：操作者的停也要能落到「别处起的那一轮」上，并且
          // 停没停要回话 —— 以前这里只是 `mgr.cancel`，冷槽位直接被拒，页面上什么都不会变。
          const outcome = await mgr.stopTurn(cmd.sessionId, { kind: "user" });
          // #109: 三种回执各说各的。`stopping` 不是失败 —— 硬中断要等回合边界，2.5 s 内看不到
          // 租约消失是**成功停**的常态；写成「还在跑」会让操作者去点第二、第三次。
          if (outcome.status === "stopping") {
            emit({ t: "message", message: {
              seq: -1, sessionId: cmd.sessionId, kind: "meta",
              payload: { text: "stop sent — the turn ends as soon as the step it is in finishes" },
              createdAt: Date.now(),
            } });
          }
          if (outcome.status === "unconfirmed") {
            emit({ t: "message", message: {
              seq: -1, sessionId: cmd.sessionId, kind: "meta",
              payload: { text: outcome.woke
                ? "the slot was woken, but the stop could not be delivered — the turn is still running"
                : "the stop could not be delivered — the turn is still running" },
              createdAt: Date.now(),
            } });
          }
          if (outcome.status !== "nothing_running") emit(sessionsEvent());
          break;
        }
        case "set-mode":
          await gate.control(cmd.sessionId, () => mgr.setMode(cmd.sessionId, cmd.modeId));
          break;
        case "set-config":
          await gate.control(cmd.sessionId, () => mgr.setConfig(cmd.sessionId, cmd.configId, cmd.value));
          break;
        case "set-model":
          await gate.control(cmd.sessionId, () => mgr.setModel(cmd.sessionId, cmd.modelId, {
            fromReplay: cmd.fromReplay === true,
            // #176: the picker sends the scope of the action (plain click = global, scope menu's
            // first item = session); an old client that omits it keeps the #62 global behaviour.
            scope: cmd.scope === "session" ? "session" : "global",
          }));
          break;
        case "respond-permission": {
          const applied = mgr.respondPermission(cmd.sessionId, cmd.requestId, cmd.decision, {
            optionKind: cmd.optionKind,
            signature: cmd.signature,
          });
          // The answer reached nobody: the request is gone (our own timeout, or the agent gave
          // up first). Tell the page, so the click has a visible outcome either way.
          if (!applied) sendEvt({ t: "permission-expired", requestId: cmd.requestId, sessionId: cmd.sessionId });
          break;
        }
        case "respond-question": {
          const applied = mgr.respondQuestion(cmd.sessionId, cmd.requestId, cmd.decision);
          if (!applied) sendEvt({ t: "question-expired", requestId: cmd.requestId, sessionId: cmd.sessionId });
          break;
        }
        /** ---- Agent工作流 2.0 ---- */
        case "workflow-save-def": {
          workflow.saveDef(cmd.def);
          break;
        }
        case "workflow-delete-def": {
          workflow.deleteDef(cmd.defId);
          break;
        }
        case "workflow-start": {
          const root = sessionRoot("") ?? { path: process.cwd(), workspace: null };
          const cwd = cmd.cwd && cmd.cwd.trim() ? cmd.cwd : root.path;
          const created = workflow.start(cmd.defId, cmd.input, cwd, cmd.backend, cmd.setup, cmd.attachments);
          // 明确回执新实例 id：面板据此选中刚发起的那一个，不靠列表顺序/时序猜（试玩 #1）。
          sendEvt({ t: "workflow-started", instanceId: created.id });
          break;
        }
        case "workflow-gate-decide": {
          workflow.decide(cmd.instanceId, cmd.nodeId, cmd.decision, cmd.decisionId, cmd.mode, cmd.comment);
          break;
        }
        case "workflow-continue": {
          workflow.continue(cmd.instanceId);
          break;
        }
        case "workflow-cancel": {
          workflow.cancel(cmd.instanceId);
          break;
        }
        case "workflow-node-chat": {
          await workflow.chat(cmd.instanceId, cmd.nodeId, cmd.text);
          break;
        }
        default:
          break;
      }
    } catch (e) {
      // #132: this frame used to be the ONLY trace of an agent-side refusal — nothing was logged,
      // so "the screen showed revision_conflict" was unfalsifiable from the server side. Log the
      // raw text (what a bug report needs) and send the operator-facing sentence (what a person
      // needs); the page keeps showing a banner either way.
      const raw = describeAcpError(e);
      console.log(`[hermes-studio] ws ${cmd?.t ?? "?"} failed: ${raw}`);
      sendEvt({ t: "error", error: explainAcpError(e) });
    }
  });
  ws.on("close", () => clients.delete(clientId));
});

// ---- liveness: the half-open socket ---------------------------------------------------------
// A TCP connection that dies without a FIN (Wi-Fi switch, laptop sleep, NAT timeout) stays OPEN in
// BOTH ends: the page's `send()` succeeds into the void, and this server keeps a client that will
// never read again. There is no traffic to fail on, so nothing above this line can notice — and the
// operator's message is written into a socket nobody owns, with no bubble and no error (issue #26,
// measured live 2026-10-11 with the network cut). Ping/pong is the only detector the protocol gives
// us: browsers answer `ping` automatically, so a missing pong means the peer is gone.
//
// 20s, not 60s: the window between "socket died" and "page knows" is exactly how long a prompt can
// vanish, and the ack timeout on the client (8s) covers what happens inside one beat. An idle
// cockpit costs 3 tiny frames a minute.
const HEARTBEAT_MS = Number(process.env.HERMES_STUDIO_WS_HEARTBEAT_MS ?? "") || 20_000;
const heartbeat = setInterval(() => {
  for (const [id, client] of clients) {
    const ws = client.ws as WebSocket & { isAlive?: boolean };
    if (ws.isAlive === false) {
      // No pong since the last beat: the peer is not there. `terminate()` (not `close()`) because a
      // half-open peer never answers the closing handshake either — this is the only way out.
      ws.terminate();
      clients.delete(id);
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* already gone; the next beat reaps it */ }
  }
}, HEARTBEAT_MS);
heartbeat.unref();


// ---- the workspace panel's terminal -----------------------------------------
// A shell is a stream, so it gets its own socket instead of riding the event bus:
// one socket = one shell, and closing the socket (or the tab) kills the shell.
const termWss = new WebSocketServer({ noServer: true });
termWss.on("connection", (ws: WebSocket, _req: IncomingMessage, url: URL) => {
  const sessionId = url.searchParams.get("sessionId") ?? "";
  const root = sessionRoot(sessionId);
  if (!root) {
    ws.send(JSON.stringify({ t: "term-error", error: `no such session: ${sessionId}` }));
    ws.close();
    return;
  }
  let term: ReturnType<typeof terms.start> | null = null;
  try {
    // The client sends its viewport size on the socket URL: the pty must be born at the right size
    // (the shell reads it when it paints the first prompt). Later changes arrive as term-resize.
    const cols = Number(url.searchParams.get("cols") || 0);
    const rows = Number(url.searchParams.get("rows") || 0);
    term = terms.start(root.path, cols && rows ? { cols, rows } : undefined);
  } catch (e) {
    ws.send(JSON.stringify({ t: "term-error", error: String((e as Error)?.message ?? e) }));
    ws.close();
    return;
  }
  const session = term;
  // ---- backpressure, half two: OUR OWN socket queue ---------------------------
  // The page's watermarks (see ToolPanel's TerminalTab) can only count bytes that REACH it;
  // everything still queued in this process is invisible from there. A slow page plus a fast
  // producer therefore grows node's send queue without bound — measured on a `yes` flood: ~340 MB
  // queued in seconds while the page only ever received ~106 frames/s. So the socket's own backlog
  // is an independent brake, OR-ed with the client's request into one pause state, and the chain it
  // walks back is the same one: stop reading the child -> the pty helper blocks in write(1) -> the
  // shell blocks in write(2).
  const NET_HIGH = 1 << 20; // 1 MiB queued -> stop draining the pty
  const NET_LOW = 256 * 1024;
  let clientPaused = false;
  let socketPaused = false;
  let paused = false;
  const applyPause = (): void => {
    const want = clientPaused || socketPaused;
    if (want === paused) return;
    paused = want;
    if (want) session.pause();
    else session.resume();
  };
  const send = (msg: unknown): void => {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(msg));
    if (!socketPaused && ws.bufferedAmount >= NET_HIGH) {
      socketPaused = true;
      applyPause();
    }
  };
  // `ws` emits no drain event for its send queue, so the way back up is a cheap poll that only
  // runs while we are actually holding the pty back.
  const backlogTimer = setInterval(() => {
    if (socketPaused && ws.bufferedAmount <= NET_LOW) {
      socketPaused = false;
      applyPause();
    }
  }, 100);
  // The buffered tail goes out first, so a reconnect (or a second tab) lands on the scrollback the
  // way ttyd's RESUME does instead of a blank screen.
  if (session.buffer) send({ t: "term-data", id: session.id, data: session.buffer });
  send({ t: "term-ready", id: session.id, cwd: session.cwd, pid: session.pid, tty: session.tty });
  const onData = (chunk: string): void => send({ t: "term-data", id: session.id, data: chunk });
  session.subscribers.add(onData);
  session.child.on("exit", () => send({ t: "term-exit", id: session.id }));
  ws.on("message", (data) => {
    let cmd: { t?: string; data?: string; cols?: number; rows?: number };
    try {
      cmd = JSON.parse(String(data));
    } catch {
      return;
    }
    if (cmd.t === "term-input" && typeof cmd.data === "string") {
      try {
        session.child.stdin?.write(cmd.data);
      } catch (e) {
        send({ t: "term-error", error: `write failed: ${String((e as Error)?.message ?? e)}` });
      }
    } else if (cmd.t === "term-resize" && typeof cmd.cols === "number" && typeof cmd.rows === "number") {
      session.resize(cmd.cols, cmd.rows);
    } else if (cmd.t === "term-pause") {
      // The page's emulator fell behind: hold the pty so the backlog cannot grow there instead.
      clientPaused = true;
      applyPause();
    } else if (cmd.t === "term-resume") {
      clientPaused = false;
      applyPause();
    } else if (cmd.t === "term-close") {
      terms.kill(session.id);
      ws.close();
    }
  });
  const cleanup = (): void => {
    clearInterval(backlogTimer);
    session.subscribers.delete(onData);
    terms.kill(session.id);
  };
  ws.on("close", cleanup);
  ws.on("error", cleanup);
});

// ---- dictation: the streaming ASR path ---------------------------------------
// DashScope's streaming recogniser is a WebSocket that authenticates with a header,
// which a browser cannot set on a handshake — and the key must not leave the server
// anyway. So the browser streams 16 kHz mono PCM to us and we own the upstream socket.
// One socket = one utterance; closing it finalises the task.
const asrWss = new WebSocketServer({ noServer: true });
asrWss.on("connection", (ws: WebSocket, _req: IncomingMessage, url: URL) => {
  const reply = (m: unknown): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  };
  const caps = voiceCapabilities().stt as { server?: boolean; streaming?: boolean; model?: string | null };
  if (!caps.streaming) {
    reply({ t: "asr-error", error: "streaming ASR is off (settings: provider \u767e\u70bc + a streaming model)" });
    ws.close();
    return;
  }
  const sessionId = url.searchParams.get("sessionId") || undefined;
  const words = hotwordsFor(store, sessionId);
  const openedAt = Date.now();
  // —— 就绪前的音频必须攒着，不能丢 ——
  // 浏览器一按下麦克风就发帧，而服务端到百炼的识别任务还要建链（实测 0.25–0.5 s，网络差时几秒）。
  // 上游在 task-started 之前收到的音频会被忽略，`dashscope.sendAudio` 对还没 OPEN 的 socket 也是直接
  // 丢——于是「开口的头一两句」静默消失，人看到的是「第三句才出字」。这里先收进有上限的环形缓冲，
  // `started` resolve 后按序回放，再转直播。上限 30 s（16 kHz mono s16le = 960 000 B）：正常建链远小于
  // 它，真的堆满说明上游已经不可用，丢最老的比把内存吃光强，丢了多少要记进日志。
  const PREROLL_MAX_BYTES = 16_000 * 2 * 30;
  const preroll: Buffer[] = [];
  let prerollBytes = 0;
  let prerollDropped = 0;
  let audioReady = false;
  /** The operator pressed stop before the upstream task existed. Defer it: sending finish-task now
   *  makes the vendor reject the task and throws away every buffered opening word — the exact thing
   *  this buffering is here to save. */
  let stopRequested = false;
  let firstPartialLogged = false;
  let frames = 0;
  let bytes = 0;
  /** Frames actually handed to an upstream task (frames minus what the preroll cap dropped). */
  let sent = 0;
  console.log(`[asr] open session=${sessionId ?? "-"} model=${caps.model ?? "?"}`);
  let live: ReturnType<typeof openDashscopeStream>;
  try {
    live = openDashscopeStream({
      vocabulary: vocabularyOf(words),
      context: dictationContext(store, sessionId),
      onPartial: (text) => {
        if (!firstPartialLogged) {
          firstPartialLogged = true;
          console.log(`[asr] first partial session=${sessionId ?? "-"} after ${Date.now() - openedAt}ms`);
        }
        reply({ t: "asr-partial", text });
      },
      onFinal: (text) => reply({ t: "asr-final", text }),
      onError: (error) => { console.warn(`[asr] error session=${sessionId ?? "-"} after ${Date.now() - openedAt}ms: ${error}`); reply({ t: "asr-error", error }); },
      onClose: () => {
        console.log(`[asr] done session=${sessionId ?? "-"} after ${Date.now() - openedAt}ms, frames=${frames} sent=${sent} bytes=${bytes}`);
        reply({ t: "asr-done" });
        // one socket = one utterance: end it here so the browser's next dictation starts
        // from a clean run-task instead of reusing a finished task id.
        setTimeout(() => { try { ws.close(); } catch { /* already gone */ } }, 120);
      },
    });
  } catch (e) {
    reply({ t: "asr-error", error: String((e as Error)?.message ?? e) });
    ws.close();
    return;
  }
  const stream = live;
  void stream.started
    .then(() => {
      // 先把攒下的音频按序送出去，再宣布 ready —— 浏览器看到 ready 时，它之前发出的每一帧都已经
      // 交给上游了（顺序不能反：ready 之后到达的帧会直接直播，插到回放前面）。
      audioReady = true;
      const replayedFrames = preroll.length;
      const replayedBytes = prerollBytes;
      for (const buf of preroll) { stream.sendAudio(buf); sent += 1; }
      preroll.length = 0;
      prerollBytes = 0;
      console.log(`[asr] ready session=${sessionId ?? "-"} after ${Date.now() - openedAt}ms, replayed ${replayedFrames} frame(s)/${replayedBytes}B`
        + (prerollDropped ? `, dropped ${prerollDropped}B (preroll cap)` : ""));
      reply({
        t: "asr-ready",
        model: caps.model ?? null,
        hotwords: words.slice(0, 12).map((h) => h.word),
        hotwordCount: words.length,
      });
      // The operator already pressed stop while we were connecting: now that the task exists, hand
      // over the buffered audio and finish. This is the "timed out / hung up during the handshake"
      // path — before this the task was finished before it started and the audio was dropped.
      if (stopRequested) {
        try { stream.stop(); } catch { /* already closed */ }
      }
    })
    .catch((e: unknown) => {
      preroll.length = 0;
      prerollBytes = 0;
      console.warn(`[asr] start failed session=${sessionId ?? "-"} after ${Date.now() - openedAt}ms,`
        + ` discarding ${frames} buffered frame(s): ${String((e as Error)?.message ?? e)}`);
      reply({ t: "asr-error", error: String((e as Error)?.message ?? e) });
    });
  ws.on("message", (data: Buffer, isBinary: boolean) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      frames += 1;
      bytes += buf.length;
      if (audioReady) { stream.sendAudio(buf); sent += 1; return; }
      // Keep the OPENING words when the buffer is full: dropping the oldest would delete exactly the
      // sentence this whole buffer exists for. A cap overrun means the upstream is not coming back,
      // so the newest frames are the ones we can afford to lose.
      if (prerollBytes + buf.length > PREROLL_MAX_BYTES) { prerollDropped += buf.length; return; }
      preroll.push(buf);
      prerollBytes += buf.length;
      return;
    }
    try {
      const cmd = JSON.parse(String(data)) as { t?: string };
      if (cmd.t === "asr-stop") {
        if (audioReady) stream.stop();
        else stopRequested = true;   // finish once the buffered audio has been replayed
      }
    } catch { /* malformed control frame: ignore */ }
  });
  const done = (): void => {
    // Nobody is listening any more: no point creating the task, and no point finishing one politely.
    preroll.length = 0;
    prerollBytes = 0;
    try { stream.stop(); } catch { /* already closed */ }
  };
  ws.on("close", done);
  ws.on("error", done);
});

// ---- narration: the streaming TTS path ----------------------------------------
// The mirror image of dictation above, and it exists for the same reason: the synthesis
// WebSocket authenticates with a header a browser may not set, and the key must stay here.
// The browser sends {say|end|cancel} control frames and receives the audio as BINARY frames
// (s16le mono PCM at `sampleRate`), so it can schedule samples exactly instead of waiting for
// a whole clip and decoding it.
//
// One connection carries a whole reply: its sentences are fed as they arrive, and the browser
// can start playing the first one while the rest is still being generated. `cancel` abandons
// the task upstream (which stops the billing for what has not been generated yet) and leaves
// the connection usable for the next reply — the dial costs 200-650 ms, the task start ~50 ms.
const ttsWss = new WebSocketServer({ noServer: true });
ttsWss.on("connection", (ws: WebSocket, _req: IncomingMessage) => {
  const reply = (m: unknown): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  };
  const tts = voiceCapabilities().tts as { server?: boolean; streaming?: boolean; sampleRate?: number | null };
  if (!tts.streaming) {
    reply({ t: "tts-error", error: "streaming TTS is off (settings: 百炼 + 流式合成)" });
    ws.close();
    return;
  }
  let conn: DashscopeTtsConnection | null = null;
  let task: ReturnType<DashscopeTtsConnection["runTask"]> | null = null;
  try {
    conn = new DashscopeTtsConnection({
      onClose: (why) => {
        reply({ t: "tts-closed", why });
        try { ws.close(); } catch { /* already gone */ }
      },
    });
  } catch (e) {
    reply({ t: "tts-error", error: String((e as Error)?.message ?? e) });
    ws.close();
    return;
  }
  const live = conn;
  const audio = (pcm: Buffer): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(pcm, { binary: true });
  };
  const handlers = {
    onReady: (format: "pcm", sampleRate: number) => reply({ t: "tts-ready", format, sampleRate }),
    onAudio: audio,
    onSentence: (index: number, text: string) => reply({ t: "tts-sentence", index, text: text.slice(0, 80) }),
    onDone: (characters: number) => reply({ t: "tts-done", characters }),
    // Terminal, not advisory: `#fail` has already closed the upstream socket, and the page only
    // settles a run on `tts-done` or a close. Reporting the error and leaving /ws/tts open left
    // speak() waiting forever — lamp on, no audio, and the documented HTTP fallback never ran.
    // `#fail` closes the connection itself and reports "failed"; closing here first would win the
    // race and leave `tts-closed` saying "closed by caller", which is the opposite of what happened.
    onError: (error: string) => {
      reply({ t: "tts-error", error });
      task = null;
    },
  };
  const start = (rate?: number): void => {
    try {
      task = live.runTask(handlers, { rate });
    } catch (e) {
      // Same invariant as a failed task: report it AND end the bridge. Leaving /ws/tts open after
      // a start we could not honour is the exact shape that stranded the page before.
      reply({ t: "tts-error", error: String((e as Error)?.message ?? e) });
      task = null;
      try { live.close(); } catch { /* already gone */ }
    }
  };
  ws.on("message", (data: Buffer, isBinary: boolean) => {
    if (isBinary) return;                        // the browser sends no audio here
    let cmd: { t?: string; text?: string; rate?: number };
    try { cmd = JSON.parse(String(data)) as typeof cmd; } catch { return; }
    if (cmd.t === "tts-start") { start(typeof cmd.rate === "number" ? cmd.rate : undefined); return; }
    if (!task) return;
    if (cmd.t === "tts-say") task.say(String(cmd.text ?? ""));
    else if (cmd.t === "tts-end") task.end();
    else if (cmd.t === "tts-cancel") { task.cancel(); task = null; }
  });
  const done = (): void => {
    try { task?.cancel(); } catch { /* already gone */ }
    task = null;
    try { live.close(); } catch { /* already gone */ }
  };
  ws.on("close", done);
  ws.on("error", done);
});

// ---- graceful exit: SIGTERM children before we die (design.md §8-1) ----
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    console.log(`[hermes-studio] ${sig}: shutting down sessions`);
    runtimeRef.current?.close?.();
    watchService.close();
    await mgr.shutdown();
    const shells = terms.killAll();
    if (shells) console.log(`[hermes-studio] killed ${shells} terminal shell(s)`);
    store.close();
    process.exit(0);
  });
}

httpServer.listen(PORT, "0.0.0.0", () => {
  installSafetyNet(); // we own the port: from here on, survive per-request errors
  console.log(`[hermes-studio-server] http://0.0.0.0:${PORT} (web dist: ${WEB_DIST})`);
  // Which directory a boot actually opened is the one fact that must never be guessed:
  // a wrong answer here reads as "my sessions are gone" and every other log line is fine.
  console.log(`[hermes-studio-server] data dir: ${DATA_DIR}  (${DATA_DIR_SOURCE})`
    + (DATA_DIR === REPO_DATA_DIR
      ? `\n[hermes-studio-server]   this install defaults to ${DEFAULT_DATA_DIR}; HERMES_STUDIO_DATA=${DEFAULT_DATA_DIR} moves it (a new dir starts with an empty session list)`
      : ""));
  console.log(`[hermes-studio-server] brand: ${BRAND.name}  (${BRAND.source}${BRAND.isDefault ? ", default" : ""})`);
  // Auth state belongs in the boot log: "is this thing locked, and with which
  // password?" is the first question anyone asks when it is on a LAN.
  if (!authStatus.enabled) {
    console.warn("[hermes-studio-server] ⚠ HERMES_STUDIO_AUTH=off — every visitor can drive your agents. Local dev only.");
  } else if (authStatus.usingDefaultPassword) {
    console.warn(
      `[hermes-studio-server] ⚠ auth ON with the DEFAULT password (${auth.AUTH_DEFAULT_USERNAME}/${auth.AUTH_DEFAULT_PASSWORD}). `
      + "Anyone on this network can spawn agents in any directory.\n"
      + "[hermes-studio-server]   set HERMES_STUDIO_PASSWORD (or HERMES_STUDIO_PASSWORD_HASH) before exposing the port.",
    );
  } else {
    console.log(`[hermes-studio-server] auth on: user "${authStatus.username}", ${Math.round(authStatus.sessionTtlMs / 86400000)}d sessions`);
  }
  if (authStatus.tokenFile) console.log(`[hermes-studio-server] machine token: ${authStatus.tokenFile} (curl -H "Authorization: Bearer $(cat …)")`);
  const basic = auth.basicAuthConfig();
  console.log(basic
    ? `[hermes-studio-server] HTTP Basic ON (user "${basic.user}") — every path, including /healthz and the WS upgrade`
    : "[hermes-studio-server] HTTP Basic off (set HERMES_STUDIO_BASIC_AUTH=user:pass before exposing a tunnel)");
  // A wrong/absent dist used to fail silently: the browser's service worker served a stale
  // shell, every request looked fine, and the operator just saw a blank page (QA R36).
  // Say it out loud at boot instead.
  if (!fs.existsSync(path.join(WEB_DIST, "index.html"))) {
    console.error(
      `[hermes-studio-server] ⚠ web build missing at ${WEB_DIST} — the UI will 404 (API still works).\n`
      + (fs.existsSync(path.resolve(HERE, "../../web/src"))
        ? `[hermes-studio-server]   build it with:  NODE_ENV=development npm run build -w @hermes-studio/web`
        : `[hermes-studio-server]   this package looks damaged (no prebuilt bundle) — reinstall it:  npm i -g agentus@latest`),
    );
  }
});
httpServer.on("error", (err) => {
  console.error(`[hermes-studio] cannot listen on ${PORT}: ${(err as Error).message}`);
  process.exit(1); // fail fast: never linger as a listener-less zombie
});

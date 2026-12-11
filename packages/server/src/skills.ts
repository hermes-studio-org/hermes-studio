// Skills page — server side. v0.41.0 requirement B.
//
// The MERGE is Hermes' own: `skills-catalog.py` runs in a fresh Hermes process and asks
// `tools.skills_tool._skill_catalog()` (project → local → create_dir → external, with
// shadow/ambiguous resolution). This module never re-implements that merge. It only
// decorates the merged catalog with `.usage.json`, sorts it, checks scopes/paths and
// performs backed-up writes. Nothing here reads a collection of skill directories by
// itself except when the caller explicitly injects a catalog fixture (QA only).
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { HERMES_DEFAULT_HOME } from "./acp/registry.js";

export class SkillsError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "SkillsError";
    this.status = status;
    this.code = code;
  }
}

export interface SkillScope {
  /** HERMES_HOME the operator's browser asked for (the data root). */
  home: string;
  /** Hermes profile; `default` is the home itself. */
  profile: string;
  /** Effective root: `<home>` or `<home>/profiles/<profile>`. */
  root: string;
  skillsRoot: string;
  configPath: string;
  usagePath: string;
  /** What the page must show loudly: choosing the wrong profile shows someone else's skills. */
  label: string;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(HERE, "skills-catalog.py");

/** Resolve the scope from the request. Never fall through to an inherited HERMES_HOME
 *  silently: the page labels exactly which home+profile it is showing. */
export function resolveScope(input: {
  home?: string | null;
  profile?: string | null;
  env?: NodeJS.ProcessEnv;
}): SkillScope {
  const env = input.env ?? process.env;
  const rawHome = String(input.home ?? "").trim();
  let home: string;
  if (rawHome) {
    if (!path.isAbsolute(rawHome)) throw new SkillsError(400, "bad_home", "home must be an absolute path");
    if (rawHome.split(path.sep).includes("..")) throw new SkillsError(400, "bad_home", "home must not contain '..'");
    home = path.resolve(rawHome);
  } else {
    const seed = String(env.HERMES_STUDIO_HERMES_HOME ?? env.HERMES_HOME ?? "").trim();
    home = seed && path.isAbsolute(seed) ? path.resolve(seed) : path.join(homedir(), ".hermes");
  }
  const profile = String(input.profile ?? "default").trim() || "default";
  if (profile === ".." || profile.includes("/") || profile.includes("\\")) {
    throw new SkillsError(400, "bad_profile", "profile must be a single name");
  }
  const root = profile === "default" ? home : path.join(home, "profiles", profile);
  return {
    home, profile, root,
    skillsRoot: path.join(root, "skills"),
    configPath: path.join(root, "config.yaml"),
    usagePath: path.join(root, "skills", ".usage.json"),
    label: `${home} · ${profile}`,
  };
}

/**
 * Scope for a SESSION's skill detail. The usage preview knows only a session id; resolving the
 * skill against the server's inherited HERMES_HOME is what made the popover say 读取失败 on a
 * real home. The session's backend row is the authority — the same row that spawned the agent and
 * therefore owns the skill directories it actually sees.
 */
export function scopeForSession(
  store: {
    getSession(id: string): { backend: string } | undefined;
    getBackend(id: string): { home?: string | null; profile?: string | null } | null;
  },
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  defaultHome = HERMES_DEFAULT_HOME,
): SkillScope {
  const row = store.getSession(sessionId);
  if (!row) throw new SkillsError(404, "session_not_found", `unknown session: ${sessionId}`);
  const backend = store.getBackend(row.backend);
  if (!backend) throw new SkillsError(404, "backend_not_found", `unknown backend row: ${row.backend}`);
  // A null home on a builtin row means "the operator's default home" — the same value spawn uses.
  // Never fall through to process.env.HERMES_HOME here: that can point at a different home than
  // the one the agent was actually spawned with, which is the original 读取失败 shape.
  return resolveScope({ home: backend.home ?? defaultHome, profile: backend.profile ?? null, env });
}

export interface UsageEntry {
  use_count: number;
  last_used_at?: string | number | null;
  locked?: boolean;
  pinned?: boolean;
}

export type UsageMap = Record<string, UsageEntry>;

/** Raw Hermes usage reader. `.usage.json` has use/view/patch; only `use_count` is
 *  promoted into our rows. A corrupt file is an explicit error, not an empty list. */
export function readUsage(usagePath: string): UsageMap {
  if (!fs.existsSync(usagePath)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(usagePath, "utf8"));
  } catch (e) {
    throw new SkillsError(500, "usage_unreadable", `cannot read ${usagePath}: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SkillsError(500, "usage_unreadable", `${usagePath} is not a JSON object`);
  }
  const out: UsageMap = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    const rec = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    out[name] = {
      use_count: Number.isFinite(Number(rec.use_count)) ? Number(rec.use_count) : 0,
      last_used_at: (rec.last_used_at ?? null) as UsageEntry["last_used_at"],
      locked: Boolean(rec.locked),
      pinned: Boolean(rec.pinned),
    };
  }
  return out;
}

export interface CatalogSkill {
  name: string;
  declaredName?: string;
  description?: string;
  category?: string | null;
  source?: string;
  tier?: string;
  status?: string;
  disabled?: boolean;
  locked?: boolean;
  pinned?: boolean;
  path?: string | null;
  root?: string | null;
  sourcePath?: string | null;
}

export interface SkillRow {
  name: string;
  description: string;
  category: string;
  /** hub / bundled / external / agent / local / project — from Hermes' own metadata. */
  source: string;
  tier: string;
  status: string;
  disabled: boolean;
  locked: boolean;
  pinned: boolean;
  /** THE usage number. view_count and patch_count are deliberately not part of a row. */
  useCount: number;
  /** epoch ms, derived only from Hermes' `last_used_at`. */
  lastUsedAt: number;
  path: string | null;
  root: string | null;
  sourcePath: string | null;
}

function timeOf(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? t : 0;
}

/** Decorate Hermes' merged catalog. `usage` contributes `use_count` only. */
export function decorateSkills(catalog: CatalogSkill[], usage: UsageMap): SkillRow[] {
  return catalog.map((s) => {
    const key = s.declaredName || s.name;
    const u = usage[key] ?? usage[s.name] ?? { use_count: 0 };
    return {
      name: s.name,
      description: s.description ?? "",
      category: s.category ?? "",
      source: s.source ?? "local",
      tier: s.tier ?? "local",
      status: s.status ?? "",
      disabled: Boolean(s.disabled),
      locked: Boolean(s.locked) || Boolean(u.locked),
      pinned: Boolean(s.pinned) || Boolean(u.pinned),
      useCount: Number.isFinite(u.use_count) ? u.use_count : 0,
      lastUsedAt: timeOf(u.last_used_at),
      path: s.path ?? null,
      root: s.root ?? null,
      sourcePath: s.sourcePath ?? null,
    };
  });
}

export type SortMode = "usage" | "name" | "recent";

/** Sort happens in the render layer over the ONE payload; no extra request per filter. */
export function sortSkills(rows: SkillRow[], mode: SortMode): SkillRow[] {
  const copy = [...rows];
  if (mode === "name") return copy.sort((a, b) => a.name.localeCompare(b.name));
  if (mode === "recent") return copy.sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name));
  // DEFAULT. Never substitute view_count/patch_count here — that is the whole feature.
  return copy.sort((a, b) => b.useCount - a.useCount || a.name.localeCompare(b.name));
}

export interface ExternalDirEntry {
  raw: string;
  expanded: string;
  exists: boolean;
  isDir: boolean;
  duplicate: boolean;
  /** The three anomalies the brief requires spelled out, not silently skipped. */
  issue: "missing" | "notdir" | "duplicate" | null;
  fromEnv?: boolean;
}

function expandPath(raw: string, home: string): string {
  let out = raw.trim();
  if (out === "~") out = home;
  else if (out.startsWith("~/")) out = path.join(home, out.slice(2));
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, k: string) => process.env[k] ?? "");
  return path.isAbsolute(out) ? path.resolve(out) : path.resolve(home, out);
}

/** Compare the CONFIGURED paths with the paths that actually take effect.
 *  Three distinct anomalies: nonexistent / not a directory / duplicate of local (or of
 *  an earlier entry). */
export function inspectExternalDirs(
  configured: string[],
  scope: SkillScope,
  effective: string[] = [],
): ExternalDirEntry[] {
  const seen = new Set<string>();
  const localReal = (() => { try { return fs.realpathSync(scope.skillsRoot); } catch { return path.resolve(scope.skillsRoot); } })();
  seen.add(localReal);
  const all: { raw: string; fromEnv?: boolean }[] = configured.map((r) => ({ raw: String(r) }));
  for (const d of effective) if (!all.some((e) => expandPath(e.raw, scope.home) === d)) all.push({ raw: d, fromEnv: true });

  return all.map(({ raw, fromEnv }) => {
    const expanded = expandPath(raw, scope.home);
    let exists = false;
    let isDir = false;
    let real = expanded;
    try {
      const st = fs.statSync(expanded);
      exists = true;
      isDir = st.isDirectory();
      real = fs.realpathSync(expanded);
    } catch { /* reported below, never swallowed */ }
    const duplicate = seen.has(real);
    if (!duplicate) seen.add(real);
    const issue: ExternalDirEntry["issue"] = duplicate ? "duplicate" : !exists ? "missing" : !isDir ? "notdir" : null;
    return { raw, expanded, exists, isDir, duplicate, issue, ...(fromEnv ? { fromEnv: true } : {}) };
  });
}

/** realpath containment for EVERY skill file read or edit. A symlink out of the
 *  allowed root is a 403, not a resolved path. */
export function assertWithinRoot(root: string, candidate: string): string {
  let realRoot: string;
  let realCandidate: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch (e) {
    throw new SkillsError(400, "root_missing", `skill root does not exist: ${root} (${(e as Error).message})`);
  }
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch (e) {
    throw new SkillsError(404, "not_found", `path does not exist: ${candidate} (${(e as Error).message})`);
  }
  if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + path.sep)) {
    throw new SkillsError(403, "escape", `path escapes the skill root: ${candidate}`);
  }
  return realCandidate;
}

export interface SkillFileEntry { path: string; name: string; isDir: boolean; }

/** scripts/references/templates/assets tree, with realpath checks on every entry. */
export function listSkillFiles(skillDir: string, limit = 300, skipped: string[] = []): SkillFileEntry[] {
  const safeRoot = assertWithinRoot(skillDir, skillDir);
  const out: SkillFileEntry[] = [];
  const wanted = new Set(["scripts", "references", "templates", "assets"]);
  for (const name of wanted) {
    const dir = path.join(safeRoot, name);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    const stack: { dir: string; prefix: string }[] = [{ dir, prefix: name }];
    while (stack.length && out.length < limit) {
      const cur = stack.pop()!;
      for (const ent of fs.readdirSync(cur.dir, { withFileTypes: true })) {
        if (out.length >= limit) break;          // one huge references/ dir must not blow past the cap
        const full = path.join(cur.dir, ent.name);
        let st: fs.Stats;
        try { st = fs.lstatSync(full); } catch { continue; }
        if (st.isSymbolicLink()) {
          // A stale or malicious symlink must not make the WHOLE detail pane fail — skip that file.
          try { assertWithinRoot(safeRoot, full); } catch { skipped.push(path.relative(safeRoot, full)); continue; }
        }
        const rel = `${cur.prefix}/${ent.name}`;
        let isDir: boolean;
        try { isDir = st.isDirectory() || (st.isSymbolicLink() && fs.statSync(full).isDirectory()); }
        catch { skipped.push(path.relative(safeRoot, full)); continue; }
        out.push({ path: rel, name: ent.name, isDir });
        if (isDir && out.length < limit) stack.push({ dir: full, prefix: rel });
      }
    }
  }
  return out;
}

function readCatalogFixture(file: string): CatalogEnvelope {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as CatalogEnvelope;
  if (!parsed || !Array.isArray(parsed.skills)) throw new SkillsError(500, "fixture_bad", `${file} has no skills[]`);
  return parsed;
}

export interface CatalogEnvelope {
  ok?: boolean;
  error?: string;
  home?: string;
  skillsDir?: string;
  skills: CatalogSkill[];
  externalDirs?: string[];
  createDir?: string | null;
  counts?: Record<string, number>;
}

export type RuntimeRunner = (file: string, args: string[], opts: {
  encoding: "utf8"; timeout: number; stdio: ["ignore", "pipe", "pipe"]; maxBuffer?: number;
}) => string;

const defaultRuntimeRunner: RuntimeRunner = (file, args, opts) =>
  execFileSync(file, args, opts as Parameters<typeof execFileSync>[2] as never) as string;

type Runtime = { python: string; root: string };

let runtimeCache: { key: string; value: Runtime } | null = null;

function failureReason(e: unknown): string {
  const err = e as { stderr?: Buffer | string; stdout?: Buffer | string; message?: string };
  const raw = [err?.stderr, err?.stdout, err?.message, e]
    .map((part) => String(part ?? "").trim())
    .find(Boolean) ?? "unknown error";
  return raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0]?.slice(0, 180) ?? "unknown error";
}

function isFile(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function parseRuntimeCommand(out: string): Runtime {
  let argv: unknown;
  try { argv = JSON.parse(out); }
  catch { throw new Error("output was not a runtime-command JSON array"); }
  if (!Array.isArray(argv) || typeof argv[0] !== "string" || !argv[0]) {
    throw new Error("runtime-command JSON had no executable path");
  }
  const code = argv.find((a) => typeof a === "string" && a.includes("sys.path.insert"));
  const root = typeof code === "string"
    ? /sys\.path\.insert\(0,\s*['"]([^'"]+)['"]\)/.exec(code)?.[1] ?? ""
    : "";
  if (!root) throw new Error("runtime-command JSON had no sys.path.insert root");
  return { python: argv[0], root };
}

function installDirectory(out: string): string {
  const dir = /^Install directory:\s*(.+?)\s*$/m.exec(out)?.[1]?.trim() ?? "";
  if (!dir) throw new Error("--version did not print an Install directory line");
  if (!isDirectory(dir)) throw new Error(`install directory is not a directory: ${dir}`);
  return dir;
}

function isDirectory(dir: string): boolean {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/**
 * Read one Studio knob under its current name, then its pre-rename alias.
 *
 * The project renamed `AGENTUS_*` to `HERMES_STUDIO_*`; `shared/src/env-alias.mjs` mirrors the OLD
 * name onto the NEW one at import time, which only helps modules that import it AND only when the
 * operator still exports the old spelling. Both directions have to work, because a cockpit started
 * with `HERMES_STUDIO_HERMES_CMD` (the documented one) would otherwise fall back to `hermes` on
 * PATH — a different install, which then fails its own dependency check and takes the whole skills
 * catalog down with it.
 */
function knob(env: NodeJS.ProcessEnv, name: string, legacy: string): string {
  return String(env[name] ?? env[legacy] ?? "").trim();
}

/**
 * Resolve the python + Hermes source root used by the catalog helper.
 *
 * Installations differ: a fork launcher (`.hermes/bin/hermes`) understands
 * `--print-runtime-command`, but a shell wrapper that execs the CLI does not. Walk the whole
 * chain and keep every failure reason so an operator sees what was tried, not a bare JSON error.
 * HERMES_STUDIO_SKILLS_PYTHON / _HERMES_ROOT (or the AGENTUS_* spelling) override whatever
 * discovery finds.
 */
export function resolveHermesRuntime(
  env: NodeJS.ProcessEnv = process.env,
  run: RuntimeRunner = defaultRuntimeRunner,
): Runtime {
  const cmd = knob(env, "HERMES_STUDIO_HERMES_CMD", "AGENTUS_HERMES_CMD") || "hermes";
  const explicitPython = knob(env, "HERMES_STUDIO_SKILLS_PYTHON", "AGENTUS_SKILLS_PYTHON");
  const explicitRoot = knob(env, "HERMES_STUDIO_SKILLS_HERMES_ROOT", "AGENTUS_SKILLS_HERMES_ROOT");
  const attempts: string[] = [];
  const opts = { encoding: "utf8" as const, timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
  const attempt = (label: string, fn: () => Runtime | string): Runtime | string | null => {
    try { return fn(); }
    catch (e) { attempts.push(`${label}: ${failureReason(e)}`); return null; }
  };
  const merged = (found: Runtime): Runtime => ({
    python: explicitPython || found.python,
    root: explicitRoot || found.root,
  });

  // Explicit overrides win outright when both halves are supplied — no subprocess needed.
  if (explicitPython && explicitRoot) return { python: explicitPython, root: explicitRoot };

  // 1. The configured command itself.
  const direct = attempt(`${cmd} --print-runtime-command`, () => parseRuntimeCommand(run(cmd, ["--print-runtime-command"], opts)));
  if (direct && typeof direct !== "string") return merged(direct);

  // 2. Ask the same command where it is installed, then use that install's launcher.
  const version = attempt(`${cmd} --version`, () => run(cmd, ["--version"], opts));
  if (typeof version === "string") {
    const dir = attempt(`parse install directory from ${cmd} --version`, () => installDirectory(version));
    if (typeof dir === "string") {
      const launcher = path.join(dir, ".hermes", "bin", "hermes");
      if (isFile(launcher)) {
        const viaLauncher = attempt(`${launcher} --print-runtime-command`, () => parseRuntimeCommand(run(launcher, ["--print-runtime-command"], opts)));
        if (viaLauncher && typeof viaLauncher !== "string") return merged(viaLauncher);
      } else {
        attempts.push(`${launcher}: launcher not found`);
      }
      // 3. Last automatic resort: the install's own venv Python plus its source root.
      const venvPython = path.join(dir, ".venv", "bin", "python");
      if (isFile(venvPython)) return merged({ python: explicitPython || venvPython, root: explicitRoot || dir });
      attempts.push(`${venvPython}: venv python not found`);
    }
  }

  // A single explicit override can still finish the job when discovery yielded only one half.
  if (explicitRoot) {
    const venvPython = explicitPython || path.join(explicitRoot, ".venv", "bin", "python");
    if (isFile(venvPython)) return { python: venvPython, root: explicitRoot };
    attempts.push(`${venvPython}: explicit root's venv python not found`);
  }

  throw new SkillsError(502, "runtime_unknown",
    `cannot resolve the Hermes runtime; tried: ${attempts.join("; ") || "no candidates"}`);
}

function hermesRuntime(env: NodeJS.ProcessEnv): Runtime {
  const cmd = knob(env, "HERMES_STUDIO_HERMES_CMD", "AGENTUS_HERMES_CMD") || "hermes";
  const key = JSON.stringify([cmd, knob(env, "HERMES_STUDIO_SKILLS_PYTHON", "AGENTUS_SKILLS_PYTHON"),
    knob(env, "HERMES_STUDIO_SKILLS_HERMES_ROOT", "AGENTUS_SKILLS_HERMES_ROOT")]);
  if (runtimeCache?.key === key) return runtimeCache.value;
  return (runtimeCache = { key, value: resolveHermesRuntime(env) }).value;
}

/** One merged catalog from Hermes itself. Fixture injection is QA-only. */
export function loadCatalog(scope: SkillScope, env: NodeJS.ProcessEnv = process.env): CatalogEnvelope {
  const fixture = String(env.AGENTUS_SKILLS_CATALOG_FIXTURE ?? "").trim();
  if (fixture) return readCatalogFixture(fixture);
  const { python, root } = hermesRuntime(env);
  let stdout: string;
  try {
    stdout = execFileSync(python, [HELPER], {
      env: {
        ...env,
        HERMES_HOME: scope.root,
        PYTHONPATH: [root, env.PYTHONPATH].filter(Boolean).join(path.delimiter),
      },
      encoding: "utf8", timeout: 25_000, maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    const err = e as { stderr?: Buffer | string; message?: string };
    throw new SkillsError(502, "catalog_failed", `Hermes catalog failed: ${String(err.stderr ?? err.message ?? e).slice(0, 500)}`);
  }
  let result: CatalogEnvelope;
  try { result = JSON.parse(stdout) as CatalogEnvelope; }
  catch { throw new SkillsError(502, "catalog_failed", "Hermes catalog returned non-JSON"); }
  if (!result.ok) throw new SkillsError(502, "catalog_failed", result.error ?? "unknown catalog error");
  return result;
}

/** Back up BEFORE writing. Both files this page can write (config.yaml / .usage.json)
 *  get a timestamped sibling so a bad edit is one `mv` away from undone. */
export function backupFile(file: string, stamp = Date.now()): string {
  if (!fs.existsSync(file)) return "";
  const backup = `${file}.bak.${stamp}`;
  fs.copyFileSync(file, backup);
  return backup;
}

function configDocument(configPath: string): YAML.Document {
  if (!fs.existsSync(configPath)) return YAML.parseDocument("{}");
  try { return YAML.parseDocument(fs.readFileSync(configPath, "utf8")); }
  catch (e) { throw new SkillsError(500, "config_unreadable", `cannot read ${configPath}: ${(e as Error).message}`); }
}

function saveConfig(configPath: string, doc: YAML.Document): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, doc.toString({ lineWidth: 0 }), { mode: 0o600 });
}

function readConfig(configPath: string): Record<string, unknown> {
  if (!fs.existsSync(configPath)) return {};
  try {
    const doc = YAML.parse(fs.readFileSync(configPath, "utf8"));
    return doc && typeof doc === "object" && !Array.isArray(doc) ? doc as Record<string, unknown> : {};
  } catch (e) { throw new SkillsError(500, "config_unreadable", `cannot read ${configPath}: ${(e as Error).message}`); }
}

function writeUsage(scope: SkillScope, usage: Record<string, unknown>): void {
  fs.mkdirSync(scope.skillsRoot, { recursive: true });
  fs.writeFileSync(scope.usagePath, JSON.stringify(usage, null, 2) + "\n", { mode: 0o600 });
}

function findSkill(scope: SkillScope, name: string, env: NodeJS.ProcessEnv): { row: SkillRow; scope: SkillScope } {
  const cat = loadCatalog(scope, env);
  const row = decorateSkills(cat.skills, readUsage(scope.usagePath)).find((s) => s.name === name || s.name === name.replace(/:/g, "/"));
  if (!row) throw new SkillsError(404, "skill_not_found", `skill not found in this scope: ${name}`);
  return { row, scope };
}

function confirmOf(body: Record<string, unknown>, expected: string, present: boolean): void {
  if (!present || String(body.confirm ?? "") !== expected) {
    throw new SkillsError(400, "confirm_required", `write refused: pass confirm="${expected}"`);
  }
}

// A server-side, short-lived unlock grant. The frontend's `unlocked` flag is only a hint — without
// this gate an operator (or any script with the session cookie) could skip the UI's 解锁 button and
// write an external skill directly. `/unlock` mints the grant; every mutating route checks it.
const unlockGrants = new Map<string, number>();
const unlockKey = (scope: SkillScope, name: string): string => `${scope.root}\u0000${name}`;
function grantUnlock(scope: SkillScope, name: string): void {
  unlockGrants.set(unlockKey(scope, name), Date.now() + 60_000);
}
function assertWritable(row: { source: string; locked: boolean; name: string }, scope: SkillScope): void {
  const native = row.source === "local" || row.source === "agent";
  const key = unlockKey(scope, row.name);
  if (native && !row.locked) return;
  const until = unlockGrants.get(key) ?? 0;
  if (until > Date.now()) return;              // explicit 解锁 within the last minute
  if (until) unlockGrants.delete(key);
  throw new SkillsError(403, "readonly", `skill is read-only (${row.source}${row.locked ? ", locked" : ""}) — unlock first`);
}

export interface SkillsPayload {
  scope: { home: string; profile: string; root: string; label: string };
  skills: SkillRow[];
  categories: { name: string; count: number }[];
  sources: { name: string; count: number }[];
  externalDirs: ExternalDirEntry[];
  errors: string[];
}

export function listPayload(scope: SkillScope, env: NodeJS.ProcessEnv = process.env): SkillsPayload {
  const cat = loadCatalog(scope, env);
  const usage = readUsage(scope.usagePath);
  const rows = sortSkills(decorateSkills(cat.skills, usage), "usage");
  const cfg = readConfig(scope.configPath);
  const skillsCfg = cfg.skills && typeof cfg.skills === "object" && !Array.isArray(cfg.skills)
    ? cfg.skills as Record<string, unknown> : {};
  const rawDirs = Array.isArray(skillsCfg.external_dirs)
    ? skillsCfg.external_dirs.map(String)
    : typeof skillsCfg.external_dirs === "string" && skillsCfg.external_dirs.trim()
      ? [skillsCfg.external_dirs] : [];
  const errors: string[] = [];
  if (!fs.existsSync(scope.usagePath)) errors.push(`.usage.json not found at ${scope.usagePath} — usage counts are 0`);
  return {
    scope: { home: scope.home, profile: scope.profile, root: scope.root, label: scope.label },
    skills: rows,
    categories: Object.entries(rows.reduce<Record<string, number>>((m, r) => {
      const k = r.category || "(general)"; m[k] = (m[k] ?? 0) + 1; return m;
    }, {})).map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name)),
    sources: Object.entries(rows.reduce<Record<string, number>>((m, r) => {
      m[r.source] = (m[r.source] ?? 0) + 1; return m;
    }, {})).map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name)),
    externalDirs: inspectExternalDirs(rawDirs, scope, cat.externalDirs ?? []),
    errors,
  };
}

export interface UsagePayload {
  scope: { home: string; profile: string; label: string };
  usage: Record<string, { useCount: number; lastUsedAt: number }>;
  top: SkillRow[];
  byDay: { date: string; count: number }[];
  totalUses: number;
}

export function usagePayload(scope: SkillScope, days = 7, env: NodeJS.ProcessEnv = process.env): UsagePayload {
  const cat = loadCatalog(scope, env);
  const rows = decorateSkills(cat.skills, readUsage(scope.usagePath));
  const top = sortSkills(rows, "usage").slice(0, 20);
  const since = Date.now() - Math.max(1, Math.min(365, days)) * 86_400_000;
  const byDay = new Map<string, number>();
  for (const r of rows) {
    if (r.lastUsedAt >= since) {
      const date = new Date(r.lastUsedAt).toISOString().slice(0, 10);
      byDay.set(date, (byDay.get(date) ?? 0) + 1);
    }
  }
  return {
    scope: { home: scope.home, profile: scope.profile, label: scope.label },
    usage: Object.fromEntries(rows.map((r) => [r.name, { useCount: r.useCount, lastUsedAt: r.lastUsedAt }])),
    top,
    byDay: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, count })),
    totalUses: rows.reduce((n, r) => n + r.useCount, 0),
  };
}

/**
 * Read one skill's SKILL.md inside an explicit scope. Shared by the global skills page and the
 * session-scoped usage preview: both must resolve the SAME catalog row, not the server's inherited
 * home. QA catalog fixtures flow through loadCatalog as before.
 */
export function skillContent(
  scope: SkillScope,
  name: string,
  fileParam: string | null,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  if (!name) throw new SkillsError(400, "name_required", "name is required");
  const { row } = findSkill(scope, name, env);
  if (!row.path || !row.root) throw new SkillsError(404, "not_found", "skill has no file on disk");
  let target = row.path;
  if (fileParam) {
    const skillDir = path.dirname(row.path);
    const joined = path.resolve(skillDir, fileParam);
    if (joined !== skillDir && !joined.startsWith(skillDir + path.sep)) {
      throw new SkillsError(400, "bad_file", "file must be relative to the skill directory");
    }
    target = joined;
  }
  const safe = assertWithinRoot(row.root, target);
  const content = fs.readFileSync(safe, "utf8");
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
  const skippedFiles: string[] = [];
  return {
    name: row.name,
    path: fileParam ?? "SKILL.md",
    content,
    frontmatter: frontmatter?.[1] ?? "",
    markdown: frontmatter ? content.slice(frontmatter[0].length) : content,
    files: fileParam ? [] : listSkillFiles(path.dirname(safe), 300, skippedFiles),
    skippedFiles,
    source: row.source,
    readonly: row.source !== "local" && row.source !== "agent",
  };
}

/** All /api/skills* routes. Returns true when it handled the request. */
export async function skillsApi(
  url: URL,
  method: string,
  body: Record<string, unknown>,
  send: (code: number, value: unknown) => void,
): Promise<boolean> {
  const p = url.pathname;
  if (!p.startsWith("/api/skills")) return false;
  try {
    const q = {
      home: url.searchParams.get("home"),
      profile: url.searchParams.get("profile"),
    };
    const is = (m: string) => method === m;
    if (p === "/api/skills" && is("GET")) {
      return send(200, listPayload(resolveScope(q))), true;
    }
    if (p === "/api/skills/usage" && is("GET")) {
      const days = Number(url.searchParams.get("days") ?? 7);
      return send(200, usagePayload(resolveScope(q), days)), true;
    }
    if (p === "/api/skills/content" && is("GET")) {
      const scope = resolveScope(q);
      return send(200, skillContent(scope,
        String(url.searchParams.get("name") ?? ""), url.searchParams.get("file"), process.env)), true;
    }
    if (p === "/api/skills/toggle" && is("PUT")) {
      confirmOf(body, "SAVE", true);
      const scope = resolveScope(q);
      const name = String(body.name ?? "");
      const enabled = Boolean(body.enabled);
      if (!name) throw new SkillsError(400, "name_required", "name is required");
      const { row } = findSkill(scope, name, process.env);
      assertWritable(row, scope);
      const backup = backupFile(scope.configPath);
      const doc = configDocument(scope.configPath);
      const skillsNode = doc.getIn(["skills"], true) ?? doc.createNode({});
      doc.setIn(["skills"], skillsNode);
      const disabledRaw = doc.getIn(["skills", "disabled"], true);
      const disabled = new Set<string>();
      if (Array.isArray(disabledRaw)) for (const v of disabledRaw) disabled.add(String(v));
      else if (typeof disabledRaw === "string" && disabledRaw.trim()) {
        try { for (const v of JSON.parse(disabledRaw) as string[]) disabled.add(String(v)); }
        catch { disabled.add(disabledRaw.trim()); }
      }
      if (enabled) disabled.delete(name); else disabled.add(name);
      doc.setIn(["skills", "disabled"], doc.createNode([...disabled]));
      saveConfig(scope.configPath, doc);
      return send(200, { ok: true, name, enabled, backup: Boolean(backup) }), true;
    }
    if (p === "/api/skills/external-dirs" && is("GET")) {
      const scope = resolveScope(q);
      const cfg = readConfig(scope.configPath);
      const skillsCfg = cfg.skills && typeof cfg.skills === "object" && !Array.isArray(cfg.skills)
        ? cfg.skills as Record<string, unknown> : {};
      const dirs = Array.isArray(skillsCfg.external_dirs) ? skillsCfg.external_dirs.map(String) : [];
      return send(200, { dirs, entries: inspectExternalDirs(dirs, scope) }), true;
    }
    if (p === "/api/skills/external-dirs" && is("PUT")) {
      confirmOf(body, "SAVE", true);
      const scope = resolveScope(q);
      const dirs = Array.isArray(body.dirs) ? body.dirs.map((d) => String(d).trim()).filter(Boolean) : [];
      const backup = backupFile(scope.configPath);
      const doc = configDocument(scope.configPath);
      doc.setIn(["skills"], doc.getIn(["skills"], true) ?? doc.createNode({}));
      doc.setIn(["skills", "external_dirs"], doc.createNode([...new Set(dirs)]));
      saveConfig(scope.configPath, doc);
      return send(200, {
        ok: true, dirs: [...new Set(dirs)], entries: inspectExternalDirs(dirs, scope), backup: Boolean(backup),
      }), true;
    }
    if (p === "/api/skills/file" && is("PUT")) {
      confirmOf(body, "SAVE", true);
      const scope = resolveScope(q);
      const name = String(body.name ?? "");
      const { row } = findSkill(scope, name, process.env);
      assertWritable(row, scope);
      if (!row.path || !row.root) throw new SkillsError(404, "not_found", "skill has no file on disk");
      const safe = assertWithinRoot(row.root, row.path);
      const backup = backupFile(safe);
      fs.writeFileSync(safe, String(body.content ?? ""), "utf8");
      return send(200, { ok: true, name, backup: Boolean(backup) }), true;
    }
    if (p === "/api/skills/unlock" && is("PUT")) {
      confirmOf(body, "UNLOCK", true);
      const scope = resolveScope(q);
      const name = String(body.name ?? "");
      if (!name) throw new SkillsError(400, "name_required", "name is required");
      const raw = fs.existsSync(scope.usagePath) ? JSON.parse(fs.readFileSync(scope.usagePath, "utf8")) as Record<string, unknown> : {};
      const rec = raw[name] && typeof raw[name] === "object" ? raw[name] as Record<string, unknown> : {};
      const backup = backupFile(scope.usagePath);
      rec.locked = false;
      raw[name] = rec;
      writeUsage(scope, raw);
      grantUnlock(scope, name);
      return send(200, { ok: true, name, backup: Boolean(backup), grantSeconds: 60 }), true;
    }
    if (p === "/api/skills" && is("DELETE")) {
      confirmOf(body, "DELETE", true);
      const scope = resolveScope(q);
      const name = String(body.name ?? "");
      const { row } = findSkill(scope, name, process.env);
      assertWritable(row, scope);
      if (!row.path || !row.root) throw new SkillsError(404, "not_found", "skill has no file on disk");
      const skillDir = assertWithinRoot(row.root, path.dirname(row.path));
      // Never delete outright: move into the profile's own .archive (Hermes' convention).
      const archive = path.join(scope.skillsRoot, ".archive");
      fs.mkdirSync(archive, { recursive: true });
      const dest = path.join(archive, `${path.basename(skillDir)}-${Date.now()}`);
      fs.renameSync(skillDir, dest);
      return send(200, { ok: true, name, archivedTo: dest }), true;
    }
    return send(404, { error: "not_found" }), true;
  } catch (e) {
    if (e instanceof SkillsError) return send(e.status, { error: e.code, message: e.message }), true;
    return send(500, { error: "internal", message: String((e as Error)?.message ?? e) }), true;
  }
}

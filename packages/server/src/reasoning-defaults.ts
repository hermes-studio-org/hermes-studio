// Per-model, route-scoped reasoning defaults for a Hermes profile.
//
// The fork reads `<HERMES_HOME>/reasoning-model-defaults.json` (or
// `<HERMES_HOME>/profiles/<profile>/reasoning-model-defaults.json`) through
// agent/reasoning_defaults.py. The cockpit writes the same file so a default saved from the new-chat
// page is the value the next session inherits, not a client-side preference that disappears.
//
// The entry is a route decision: canonical model family (the `-900k` picker alias shares its base
// model), normalized provider, normalized endpoint and api mode. Lookup in the fork fails closed
// when an entry names an endpoint the session cannot prove.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { normalizeProviderAlias } from "./model-default.js";

export interface ReasoningDefaultEntry {
  provider: string;
  model: string;
  api_mode: string;
  base_url: string;
  effort: string;
}

export interface ReasoningDefaultsFile {
  ok: boolean;
  file: string | null;
  defaults: ReasoningDefaultEntry[];
  reason?: string;
}

export interface ReasoningDefaultInput {
  provider?: string | null;
  model?: string | null;
  baseUrl?: string | null;
  apiMode?: string | null;
  effort?: string | null;
}

const FILE_NAME = "reasoning-model-defaults.json";

function rootDir(home: string | null | undefined, profile: string | null | undefined): string | null {
  if (!home) return null;
  const p = profile ? String(profile).trim() : "";
  return p ? path.join(home, "profiles", p) : home;
}

function defaultsFile(backend: string, home: string | null | undefined, profile: string | null | undefined): string | null {
  if (backend !== "hermes") return null;
  const root = rootDir(home, profile);
  return root ? path.join(root, FILE_NAME) : null;
}

export function canonicalReasoningModel(model: unknown): string {
  let slug = String(model ?? "").trim().toLowerCase().split("/").pop() ?? "";
  const colon = slug.indexOf(":");
  if (colon > 0) {
    const left = slug.slice(0, colon);
    const right = slug.slice(colon + 1);
    if (left && right && !left.startsWith("custom")) slug = right.split("/").pop() ?? right;
  }
  return slug.replace(/-900k$/, "");
}

function normalizeBaseUrl(url: unknown): string {
  return String(url ?? "").trim().toLowerCase().replace(/\/+$/, "");
}

function normalizeApiMode(mode: unknown): string {
  return String(mode ?? "").trim().toLowerCase();
}

function normalizeEntry(raw: unknown): ReasoningDefaultEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  const model = canonicalReasoningModel(e.model);
  const effort = String(e.effort ?? "").trim().toLowerCase();
  if (!model || !effort) return null;
  return {
    provider: normalizeProviderAlias(String(e.provider ?? "")),
    model,
    api_mode: normalizeApiMode(e.api_mode ?? e.apiMode),
    base_url: normalizeBaseUrl(e.base_url ?? e.baseUrl),
    effort,
  };
}

function sameRoute(a: ReasoningDefaultEntry, b: ReasoningDefaultEntry): boolean {
  return a.model === b.model && a.provider === b.provider && a.api_mode === b.api_mode && a.base_url === b.base_url;
}

export function readReasoningDefaults(
  backend: string,
  home: string | null | undefined,
  profile: string | null | undefined,
): ReasoningDefaultsFile {
  const file = defaultsFile(backend, home, profile);
  if (!file) return { ok: false, file: null, defaults: [], reason: `${backend}: no known profile home` };
  if (!existsSync(file)) return { ok: true, file, defaults: [] };
  try {
    const doc = JSON.parse(readFileSync(file, "utf8")) as { defaults?: unknown } | null;
    const rows = Array.isArray(doc?.defaults) ? doc.defaults : [];
    return { ok: true, file, defaults: rows.map(normalizeEntry).filter((e): e is ReasoningDefaultEntry => Boolean(e)) };
  } catch (e) {
    return { ok: false, file, defaults: [], reason: `unreadable: ${(e as Error).message}` };
  }
}

function writeEntries(file: string, entries: ReasoningDefaultEntry[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, defaults: entries }, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

export function saveReasoningDefault(
  backend: string,
  home: string | null | undefined,
  profile: string | null | undefined,
  input: ReasoningDefaultInput,
): { ok: boolean; changed: boolean; file: string | null; entry?: ReasoningDefaultEntry; reason?: string } {
  const file = defaultsFile(backend, home, profile);
  if (!file) return { ok: false, changed: false, file: null, reason: `${backend}: no known profile home` };
  const entry = normalizeEntry({
    provider: input.provider, model: input.model, base_url: input.baseUrl,
    api_mode: input.apiMode, effort: input.effort,
  });
  if (!entry) return { ok: false, changed: false, file, reason: "model and effort are required" };
  if (!["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"].includes(entry.effort)) {
    return { ok: false, changed: false, file, reason: `unsupported effort: ${entry.effort}` };
  }
  const read = readReasoningDefaults(backend, home, profile);
  if (!read.ok) return { ok: false, changed: false, file, reason: read.reason };
  const next = read.defaults.filter((e) => !sameRoute(e, entry)).concat(entry);
  writeEntries(file, next);
  return { ok: true, changed: true, file, entry };
}

export function clearReasoningDefault(
  backend: string,
  home: string | null | undefined,
  profile: string | null | undefined,
  input: ReasoningDefaultInput,
): { ok: boolean; changed: boolean; file: string | null; reason?: string } {
  const file = defaultsFile(backend, home, profile);
  if (!file) return { ok: false, changed: false, file: null, reason: `${backend}: no known profile home` };
  const wanted = normalizeEntry({
    provider: input.provider, model: input.model, base_url: input.baseUrl,
    api_mode: input.apiMode, effort: input.effort ?? "medium",
  });
  if (!wanted) return { ok: false, changed: false, file, reason: "model is required" };
  const read = readReasoningDefaults(backend, home, profile);
  if (!read.ok) return { ok: false, changed: false, file, reason: read.reason };
  const next = read.defaults.filter((e) => !sameRoute(e, wanted));
  const changed = next.length !== read.defaults.length;
  if (changed) writeEntries(file, next);
  return { ok: true, changed, file };
}

export interface ProfileReasoningDefaults {
  global: string;
  overrides: Record<string, string>;
  provider: string;
  baseUrl: string;
  apiMode: string;
}

/** The profile's own reasoning knobs (config.yaml) for the start page's inherited-value read. */
export function readProfileReasoningDefaults(
  backend: string,
  home: string | null | undefined,
  profile: string | null | undefined,
): ProfileReasoningDefaults {
  const empty: ProfileReasoningDefaults = { global: "", overrides: {}, provider: "", baseUrl: "", apiMode: "" };
  if (backend !== "hermes" || !home) return empty;
  const root = rootDir(home, profile);
  if (!root) return empty;
  try {
    const doc = parseYaml(readFileSync(path.join(root, "config.yaml"), "utf8")) as {
      agent?: { reasoning_effort?: unknown; reasoning_overrides?: unknown };
      model?: { provider?: unknown; base_url?: unknown; api_mode?: unknown };
    } | null;
    const agent = doc?.agent ?? {};
    const overridesRaw = agent.reasoning_overrides;
    const overrides: Record<string, string> = {};
    if (overridesRaw && typeof overridesRaw === "object") {
      for (const [k, v] of Object.entries(overridesRaw as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim()) overrides[k] = v.trim().toLowerCase();
      }
    }
    const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
    return {
      global: text(agent.reasoning_effort).toLowerCase(),
      overrides,
      provider: text(doc?.model?.provider),
      baseUrl: text(doc?.model?.base_url),
      apiMode: text(doc?.model?.api_mode),
    };
  } catch {
    return empty;
  }
}

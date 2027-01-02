// Read-only provider account usage (Codex quota windows, DeepSeek prepaid balance).
//
// The cockpit does NOT reimplement credential resolution or provider API calls: every read is
// `hermes usage --provider <slug> --json` against the backend's own home/profile/env, exactly as a
// terminal query would run. This module's only jobs are:
//   · pick the backend's CLI with the same candidate order as cron/gateway;
//   · normalize the JSON into one stable, additive contract for the web UI;
//   · cache successes briefly (60 s) and failures shorter (20 s), deduping concurrent reads;
//   · fail SILENTLY: a missing credential, unsupported provider, old runtime or timeout simply
//     omits that provider from `providers` — it never breaks the model picker.
import { execFile } from "node:child_process";
import type { AccountUsageBalance, AccountUsageBalanceEntry, AccountUsageKind, AccountUsageResponse, AccountUsageSpend, AccountUsageView, AccountUsageWindow } from "../../shared/src/index.js";
import { cliCandidates } from "./gateway.js";
import { clampOpenaiCycleStartDay } from "./settings.js";
import type { CronTarget } from "./cron/jobs.js";

/** Providers Studio knows how to display. Extend both this list and the UI renderers together. */
export const ACCOUNT_USAGE_PROVIDERS = ["openai-codex", "deepseek", "openai-api"] as const;

export const ACCOUNT_USAGE_SUCCESS_TTL_MS = 60_000;
export const ACCOUNT_USAGE_FAILURE_TTL_MS = 20_000;
const CLI_TIMEOUT_MS = 18_000;

export interface AccountUsageTarget extends CronTarget {
  backend: string;
  /** Backend-row env (e.g. PYTHONPATH to a fork tree); HERMES_HOME always wins over it. */
  env?: Record<string, string>;
  /** Studio preference `prefs.openaiCycleStartDay` (1..28, 1 = natural month). Only forwarded to
   *  the CLI for provider `openai-api`; clamped again here so a hand-written target cannot pass
   *  a nonsense day. */
  openaiCycleStartDay?: number;
}

export interface CLIResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** spawn error code (`ENOENT`) when execFile itself failed */
  spawnCode?: string | null;
  timedOut?: boolean;
}

export type UsageRunner = (
  cmd: string,
  args: string[],
  opts: { timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<CLIResult>;

const runExecFile: UsageRunner = (cmd, args, { timeoutMs, env }) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: timeoutMs, env, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
    const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: number | string | null } | null;
    resolve({
      ok: !e,
      stdout: String(stdout ?? ""),
      stderr: String(stderr ?? ""),
      spawnCode: typeof e?.code === "string" ? e.code : null,
      timedOut: Boolean(e && (e.killed || e.signal === "SIGTERM")),
    });
  });
});

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const asText = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const asFinite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const asNonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);

function normalizeWindow(raw: unknown): AccountUsageWindow | null {
  const o = asRecord(raw);
  const label = asText(o?.label);
  if (!o || !label) return null;
  return {
    label,
    used_percent: asFinite(o.used_percent),
    resets_at: asText(o.resets_at),
    detail: asText(o.detail),
  };
}

function normalizeBalanceEntry(raw: unknown): AccountUsageBalanceEntry | null {
  const o = asRecord(raw);
  const currency = asText(o?.currency);
  if (!o || !currency) return null;
  const str = (v: unknown): string => {
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
    return typeof v === "string" ? v.trim() : "";
  };
  return {
    currency,
    total_balance: str(o.total_balance),
    granted_balance: str(o.granted_balance),
    topped_up_balance: str(o.topped_up_balance),
  };
}

function normalizeBalance(raw: unknown): AccountUsageBalance | null {
  const o = asRecord(raw);
  if (!o) return null;
  const entries = (Array.isArray(o.entries) ? o.entries : [])
    .map(normalizeBalanceEntry)
    .filter((e): e is AccountUsageBalanceEntry => Boolean(e));
  return { available: Boolean(o.available), entries };
}

function normalizeSpend(raw: unknown): AccountUsageSpend | null {
  const o = asRecord(raw);
  if (!o) return null;
  const amount = asFinite(o.amount);
  const currency = asText(o.currency);
  const cycleStart = asText(o.cycle_start);
  const cycleEnd = asText(o.cycle_end);
  if (amount === null || !currency || !cycleStart || !cycleEnd) return null;
  const today = asFinite(o.today_amount);
  return {
    amount,
    currency,
    cycle_start: cycleStart,
    cycle_end: cycleEnd,
    today_amount: today,
  };
}

const USAGE_KINDS = new Set<string>(["windows", "balance", "spend"]);
function normalizeKind(raw: unknown): AccountUsageKind | null {
  return typeof raw === "string" && USAGE_KINDS.has(raw) ? (raw as AccountUsageKind) : null;
}

/** Shape one CLI JSON document into the web contract, or null when it is not usable at all.
 *  Unknown/newer extra fields are ignored; missing additive fields fall back to null. */
export function normalizeAccountUsage(raw: unknown): AccountUsageView | null {
  const o = asRecord(raw);
  const provider = asText(o?.provider);
  if (!o || !provider) return null;
  const windows = (Array.isArray(o.windows) ? o.windows : [])
    .map(normalizeWindow)
    .filter((w): w is AccountUsageWindow => Boolean(w));
  const details = (Array.isArray(o.details) ? o.details : [])
    .map((d) => (typeof d === "string" ? d.trim() : ""))
    .filter(Boolean);
  const balance = normalizeBalance(o.balance);
  const spend = normalizeSpend(o.spend);
  const doc: AccountUsageView = {
    provider,
    source: asText(o.source) ?? "",
    title: asText(o.title) ?? "Account limits",
    plan: asText(o.plan),
    fetched_at: asText(o.fetched_at) ?? new Date().toISOString(),
    windows,
    details,
    unavailable_reason: asText(o.unavailable_reason),
    reset_credits: asNonNegInt(o.reset_credits),
    balance,
    spend,
    kind: normalizeKind(o.kind),
  };
  const hasMeaning = Boolean(
    doc.windows.length || doc.balance?.entries.length || doc.details.length || doc.balance || doc.spend,
  );
  return hasMeaning ? doc : null;
}

/** Which failure shapes mean "this binary is not a usable hermes CLI" (try the next candidate),
 *  versus "the CLI ran and told us there is no usage" (stop here — other candidates use the same
 *  runtime data, and retrying only hides a real zero). */
function unusableBinary(r: CLIResult): boolean {
  if (r.ok) return false;
  if (r.spawnCode === "ENOENT" || r.spawnCode === "EACCES") return true;
  // A timeout means the binary exists but the provider read was slow; trying the next candidate
  // would only stack more timeouts, so treat it as a resolved-but-failed read.
  if (r.timedOut) return false;
  const err = r.stderr.toLowerCase();
  return /invalid choice.*usage|no such command.*usage|unknown command.*usage|unrecognized arguments|usage: .*hermes/.test(err)
    || /command not found|no such file or directory/.test(err);
}

export interface AccountUsageServiceOptions {
  runner?: UsageRunner;
  candidates?: (t: CronTarget) => string[];
  successTtlMs?: number;
  failureTtlMs?: number;
  now?: () => number;
}

export interface AccountUsageService {
  /** Read the requested providers for one backend target. Never throws. */
  get(target: AccountUsageTarget, providers?: readonly string[]): Promise<AccountUsageResponse>;
  /** Test/dev aid; production has no manual refresh UI yet. */
  clear(): void;
}

export function createAccountUsageService(opts: AccountUsageServiceOptions = {}): AccountUsageService {
  const runner = opts.runner ?? runExecFile;
  const candidatesFor = opts.candidates ?? cliCandidates;
  const successTtl = opts.successTtlMs ?? ACCOUNT_USAGE_SUCCESS_TTL_MS;
  const failureTtl = opts.failureTtlMs ?? ACCOUNT_USAGE_FAILURE_TTL_MS;
  const now = opts.now ?? (() => Date.now());

  type Entry = { expires: number; doc: AccountUsageView | null };
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<AccountUsageView | null>>();
  // Resolved binary per target home/profile/cmd — the same order cron/gateway use, cached so a
  // provider that has no credential does not re-probe every candidate on each picker open.
  const cliCache = new Map<string, string>();

  const targetKey = (t: AccountUsageTarget): string =>
    `${t.backend}|${t.home}|${t.profile ?? ""}|${t.cmd}|`
    + JSON.stringify(Object.entries(t.env ?? {}).sort(([a], [b]) => a.localeCompare(b)))
    // The OpenAI API spend window depends on the preference, so a changed cycle day must be a
    // different cache entry and a fresh CLI read (existing providers ignore it).
    + `|openaiCycleStartDay=${clampOpenaiCycleStartDay(t.openaiCycleStartDay)}`;
  const cacheKey = (t: AccountUsageTarget, provider: string): string => `${targetKey(t)}|${provider}`;

  const childEnv = (t: AccountUsageTarget): NodeJS.ProcessEnv => ({
    ...process.env,
    ...(t.env ?? {}),
    HERMES_HOME: t.home,
  });

  async function readProvider(t: AccountUsageTarget, provider: string): Promise<AccountUsageView | null> {
    const tKey = targetKey(t);
    const known = cliCache.get(tKey);
    const all = candidatesFor(t);
    const ordered = known ? [known, ...all.filter((c) => c !== known)] : all;
    const args = ["usage", "--provider", provider, "--json"];
    // OpenAI API spend is the only provider with a billing-cycle knob; every other provider's
    // argument list stays byte-for-byte what it was.
    if (provider === "openai-api") {
      args.push("--cycle-start-day", String(clampOpenaiCycleStartDay(t.openaiCycleStartDay)));
    }
    if (t.profile) args.push("-p", t.profile);
    const env = childEnv(t);

    for (const cmd of ordered) {
      const r = await runner(cmd, args, { timeoutMs: CLI_TIMEOUT_MS, env });
      if (r.ok) {
        cliCache.set(tKey, cmd);
        try {
          return normalizeAccountUsage(JSON.parse(r.stdout));
        } catch {
          return null;
        }
      }
      if (unusableBinary(r)) continue;
      // The binary ran and answered (e.g. "no credential is configured"): remember it and stop.
      cliCache.set(tKey, cmd);
      return null;
    }
    return null;
  }

  async function one(t: AccountUsageTarget, provider: string): Promise<AccountUsageView | null> {
    const key = cacheKey(t, provider);
    const hit = cache.get(key);
    if (hit && hit.expires > now()) return hit.doc;
    const pending = inflight.get(key);
    if (pending) return pending;
    const p = (async () => {
      let doc: AccountUsageView | null = null;
      try {
        doc = await readProvider(t, provider);
      } catch {
        doc = null;
      }
      cache.set(key, { expires: now() + (doc ? successTtl : failureTtl), doc });
      return doc;
    })().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  return {
    async get(target, providers = ACCOUNT_USAGE_PROVIDERS): Promise<AccountUsageResponse> {
      const allowed = providers.filter((p): p is string => (ACCOUNT_USAGE_PROVIDERS as readonly string[]).includes(p));
      const wanted = [...new Set(allowed)];
      const out: Record<string, AccountUsageView> = {};
      // Sequential on purpose: the first call resolves the CLI binary and caches it for the
      // second provider; with two providers the extra latency is negligible next to a picker open.
      for (const provider of wanted) {
        const doc = await one(target, provider);
        if (doc) out[provider] = doc;
      }
      return { backend: target.backend, at: now(), providers: out };
    },
    clear(): void {
      cache.clear();
      inflight.clear();
      cliCache.clear();
    },
  };
}

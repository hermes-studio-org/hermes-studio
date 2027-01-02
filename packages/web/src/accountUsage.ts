// Provider account usage for the model picker (issue #175).
//
// The server endpoint /api/account-usage?backend=<id> asks the runtime (`hermes usage --json`)
// for each supported provider and returns only the providers that answered. The UI has no
// intelligence about credentials or APIs: it shows whatever arrived in the provider's GROUP
// header, hides providers with no data, and expands a small details panel on click.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { AccountUsageSpend, AccountUsageView, AccountUsageWindow } from "../../shared/src/index";

export type AccountUsageMap = Record<string, AccountUsageView>;
export type UsageTone = "ok" | "warn" | "crit";

const EMPTY: AccountUsageMap = {};
const FRESH_MS = 30_000; // the server caches for 60s; this is only a client-side throttle
const RETRY_MS = 15_000;

type Entry = { at: number; providers: AccountUsageMap };
let cache: Record<string, Entry> = {};
let errors: Record<string, number> = {};
let inflight: Record<string, Promise<void> | null> = {};
let version = 0;
const listeners = new Set<() => void>();

function emit(): void {
  version += 1;
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function load(backend: string): Promise<void> {
  if (!backend) return Promise.resolve();
  const now = Date.now();
  const hit = cache[backend];
  if (hit && now - hit.at < FRESH_MS) return Promise.resolve();
  const active = inflight[backend];
  if (active) return active;
  const failedAt = errors[backend];
  if (failedAt && now - failedAt < RETRY_MS) return Promise.resolve();
  const p = fetch(`/api/account-usage?backend=${encodeURIComponent(backend)}`, {
    headers: { accept: "application/json" },
    credentials: "same-origin",
  })
    .then((r) => {
      if (!r.ok) throw new Error(`account-usage ${r.status}`);
      return r.json() as Promise<{ providers?: AccountUsageMap }>;
    })
    .then((j) => {
      const providers = j && typeof j.providers === "object" && j.providers ? j.providers : {};
      cache = { ...cache, [backend]: { at: Date.now(), providers } };
      delete errors[backend];
      emit();
    })
    .catch(() => {
      // Silent by product requirement (#175): no credential / no data / runtime too old simply
      // means no usage decoration. Keep a short backoff so every picker open does not re-hit it.
      errors = { ...errors, [backend]: Date.now() };
      emit();
    })
    .finally(() => {
      delete inflight[backend];
    });
  inflight = { ...inflight, [backend]: p };
  return p;
}

/** Usage map for one backend, fetched when `enabled` (picker open) and cached briefly. */
export function useAccountUsage(backend: string, enabled: boolean): AccountUsageMap {
  const snapVersion = useSyncExternalStore(subscribe, () => version, () => 0);
  useEffect(() => {
    if (!enabled || !backend) return;
    void load(backend);
  }, [backend, enabled, snapVersion]);
  return useMemo(() => cache[backend]?.providers ?? EMPTY, [backend, snapVersion]);
}

/** Reset module cache (tests / QA page reload helpers). */
export function clearAccountUsageCache(): void {
  cache = {};
  errors = {};
  inflight = {};
  emit();
}

const slugify = (s: string): string =>
  s.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/[^a-z0-9.-]/g, "");

/** Match a provider group (which may be labelled from the agent's description, e.g.
 *  "DeepSeek" or "OpenAI Codex") to the account-usage document whose key is the slug
 *  ("deepseek", "openai-codex"). Model-id prefixes are authoritative; the group label is a
 *  fallback so grouping label differences never hide usage. */
export function usageForGroup(
  usage: AccountUsageMap,
  provider: string,
  models: readonly { modelId: string }[],
): AccountUsageView | null {
  const keys = Object.keys(usage);
  if (!keys.length) return null;
  const bySlug = new Map<string, AccountUsageView>();
  for (const [key, doc] of Object.entries(usage)) {
    bySlug.set(slugify(key), doc);
    if (doc?.provider) bySlug.set(slugify(doc.provider), doc);
  }
  // 1) model-id prefix: openai-codex:gpt-… / deepseek:deepseek-…
  for (const m of models) {
    const id = String(m.modelId || "").toLowerCase();
    const prefix = id.includes(":") ? id.split(":")[0] : id.includes("/") ? id.split("/")[0] : "";
    const hit = prefix ? bySlug.get(slugify(prefix)) : undefined;
    if (hit) return hit;
  }
  // 2) group label ("OpenAI Codex" → openai-codex, "DeepSeek" → deepseek)
  return bySlug.get(slugify(provider)) ?? null;
}

/** Remaining percentage from the runtime's USED percentage (null = not reported). */
export function remainingPercent(usedPercent: number | null): number | null {
  if (usedPercent === null || !Number.isFinite(usedPercent)) return null;
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
}

export function usageTone(usedPercent: number | null): UsageTone {
  if (usedPercent === null || !Number.isFinite(usedPercent)) return "ok";
  if (usedPercent >= 100) return "crit";
  if (usedPercent >= 80) return "warn";
  return "ok";
}

/** Countdown to a reset instant: `now`, `12m`, `2:40` (h:mm), or `4d 3h`. */
export function resetCountdown(resetsAt: string | null, nowMs = Date.now()): string {
  if (!resetsAt) return "";
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at)) return "";
  const diff = at - nowMs;
  if (diff <= 0) return "now";
  const mins = Math.max(1, Math.ceil(diff / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}:${String(mins % 60).padStart(2, "0")}`;
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return `${days}d${remH ? ` ${remH}h` : ""}`;
}

export function formatMoney(currency: string, total: string): string {
  const cur = (currency || "").toUpperCase();
  const value = (total || "").trim();
  if (cur === "CNY" || cur === "RMB") return `¥${value}`;
  if (cur === "USD") return `$${value}`;
  return `${cur ? `${cur} ` : ""}${value}`;
}

/** The most constraining window: highest USED percentage, first wins ties. */
export function bottleneckWindow(windows: readonly AccountUsageWindow[]): AccountUsageWindow | null {
  let best: AccountUsageWindow | null = null;
  let bestUsed = -Infinity;
  for (const w of windows) {
    if (w.used_percent === null || !Number.isFinite(w.used_percent)) continue;
    if (w.used_percent > bestUsed) {
      best = w;
      bestUsed = w.used_percent;
    }
  }
  return best;
}

export interface UsageSummary {
  text: string;
  title: string;
  tone: UsageTone;
}

/** Compact group-header summary. Null when the document has nothing glanceable yet. */
export function summaryForUsage(doc: AccountUsageView | null, nowMs = Date.now()): UsageSummary | null {
  if (!doc) return null;
  const bottleneck = bottleneckWindow(doc.windows);
  if (bottleneck && bottleneck.used_percent !== null) {
    const remaining = remainingPercent(bottleneck.used_percent) ?? 0;
    const countdown = resetCountdown(bottleneck.resets_at, nowMs);
    const used = Math.round(bottleneck.used_percent);
    const resetText = bottleneck.resets_at
      ? `resets in ${countdown || bottleneck.resets_at}`
      : (bottleneck.detail || "no reset time");
    return {
      text: countdown ? `${remaining}% · ${countdown}` : `${remaining}%`,
      title: `${doc.provider} ${bottleneck.label}: ${used}% used · ${resetText}`,
      tone: usageTone(bottleneck.used_percent),
    };
  }
  const balance = doc.balance;
  if (balance?.entries.length) {
    const first = balance.entries[0];
    const extra = balance.entries.length > 1 ? ` +${balance.entries.length - 1}` : "";
    const money = formatMoney(first.currency, first.total_balance);
    const title = balance.entries
      .map((e) => `${e.currency} ${e.total_balance} (granted ${e.granted_balance}, topped up ${e.topped_up_balance})`)
      .join(" · ");
    return {
      // Balance is always labelled (never a bare amount): it is not the same thing as spend.
      text: `余额 ${money}${extra}${balance.available ? "" : " · unavailable"}`,
      title: `${doc.title}: ${title}${balance.available ? "" : " · not available for API calls"}`,
      tone: balance.available ? "ok" : "crit",
    };
  }
  if (doc.spend) {
    const cycle = spendCycleText(doc.spend.cycle_start, doc.spend.cycle_end);
    const today = doc.spend.today_amount !== null
      ? ` · 今日 ${formatSpend(doc.spend.currency, doc.spend.today_amount)}`
      : "";
    return {
      // Spend is ALWAYS "本周期消费" — never "余额" (it is money spent, not money left).
      text: spendSummaryText(doc.spend),
      title: `${doc.title}: 本周期消费 ${formatSpend(doc.spend.currency, doc.spend.amount)} · ${cycle}${today}`,
      tone: "ok",
    };
  }
  return null;
}

/** Whether the provider's account looks quota-exhausted (any reported window at 100% used).
 *  A spend-only document is a bill, not a quota: it never marks models unavailable. */
export function isQuotaExhausted(doc: AccountUsageView | null): boolean {
  if (!doc) return false;
  if (doc.kind === "spend" || (doc.spend && !doc.windows.length && !doc.balance)) return false;
  if (doc.balance && !doc.balance.available) return true;
  return doc.windows.some((w) => w.used_percent !== null && w.used_percent >= 100);
}

/** Spend amount with exactly two decimals, currency-aware (`$0.50`, `¥0.50`, `EUR 0.50`). */
export function formatSpend(currency: string, amount: number): string {
  const n = Number.isFinite(amount) ? amount : 0;
  return formatMoney(currency, n.toFixed(2));
}

/** Human-readable billing-cycle span for the spend detail block. */
export function spendCycleText(cycleStart: string, cycleEnd: string): string {
  return `${cycleStart} – ${cycleEnd}`;
}

/** Group-header label for OpenAI API spend. Never says "余额". */
export function spendSummaryText(spend: AccountUsageSpend): string {
  return `本周期消费 ${formatSpend(spend.currency, spend.amount)}`;
}

// #175: pure UI helper checks for the model-picker usage summaries/details.
//
//   npx tsx scripts/qa/account-usage-ui-units.mts
import type { AccountUsageView } from "../../packages/shared/src/index.ts";
import {
  bottleneckWindow, formatMoney, isQuotaExhausted, remainingPercent, resetCountdown,
  summaryForUsage, usageForGroup, usageTone,
} from "../../packages/web/src/accountUsage.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

const codex = (over: Partial<AccountUsageView> = {}): AccountUsageView => ({
  provider: "openai-codex",
  source: "usage_api",
  title: "Account limits",
  plan: "Plus",
  fetched_at: "2026-12-27T12:00:00Z",
  windows: [
    { label: "Session", used_percent: 37, resets_at: "2026-12-27T14:40:00Z", detail: null },
    { label: "Weekly", used_percent: 12.5, resets_at: "2027-01-01T15:00:00Z", detail: null },
  ],
  details: ["You have 1 reset banked - use /usage reset to activate", "Credits balance: $12.50"],
  unavailable_reason: null,
  reset_credits: 1,
  balance: null,
  ...over,
});
const deepseek = (over: Partial<AccountUsageView> = {}): AccountUsageView => ({
  provider: "deepseek",
  source: "balance_api",
  title: "DeepSeek balance",
  plan: null,
  fetched_at: "2026-12-27T12:00:00Z",
  windows: [],
  details: ["Balance: CNY 33.12 (granted 0.00, topped up 33.12)"],
  unavailable_reason: null,
  reset_credits: null,
  balance: {
    available: true,
    entries: [{ currency: "CNY", total_balance: "33.12", granted_balance: "0.00", topped_up_balance: "33.12" }],
  },
  ...over,
});
const NOW = Date.parse("2026-12-27T12:00:00Z");

// ---- math / formatting --------------------------------------------------------------------
check("remaining = 100 - used", remainingPercent(37) === 63 && remainingPercent(12.5) === 88);
check("remaining clamps to 0..100", remainingPercent(120) === 0 && remainingPercent(-5) === 100 && remainingPercent(null) === null);
check("tone thresholds: ≥100 crit, ≥80 warn, else ok",
  usageTone(100) === "crit" && usageTone(80) === "warn" && usageTone(79.9) === "ok" && usageTone(null) === "ok");
check("countdown formats h:mm under a day", resetCountdown("2026-12-27T14:40:00Z", NOW) === "2:40",
  resetCountdown("2026-12-27T14:40:00Z", NOW));
check("countdown formats days once ≥24h", resetCountdown("2027-01-01T15:00:00Z", NOW) === "5d 3h",
  resetCountdown("2027-01-01T15:00:00Z", NOW));
check("countdown formats minutes under an hour", resetCountdown("2026-12-27T12:12:00Z", NOW) === "12m");
check("countdown handles past/invalid", resetCountdown("2026-12-27T11:59:00Z", NOW) === "now"
  && resetCountdown(null, NOW) === "" && resetCountdown("nonsense", NOW) === "");
check("money formats CNY/USD/other", formatMoney("CNY", "33.12") === "¥33.12"
  && formatMoney("USD", "1.00") === "$1.00" && formatMoney("EUR", "2.00") === "EUR 2.00");

// ---- group matching -----------------------------------------------------------------------
const usage = { "openai-codex": codex(), deepseek: deepseek() };
check("matches by model-id prefix even when the group label is a display name",
  usageForGroup(usage, "OpenAI Codex", [{ modelId: "openai-codex:gpt-5.2" }])?.provider === "openai-codex");
check("matches DeepSeek by model-id prefix", usageForGroup(usage, "DeepSeek", [{ modelId: "deepseek:deepseek-chat" }])?.provider === "deepseek");
check("model prefix wins over a conflicting group label",
  usageForGroup(usage, "OpenAI Codex", [{ modelId: "deepseek:deepseek-chat" }])?.provider === "deepseek");
check("label fallback works when ids do not carry the provider",
  usageForGroup(usage, "OpenAI Codex", [{ modelId: "gpt-5.2" }])?.provider === "openai-codex");
check("unrelated group gets no usage", usageForGroup(usage, "OpenRouter", [{ modelId: "openrouter:foo" }]) === null);
check("empty usage map → null", usageForGroup({}, "DeepSeek", [{ modelId: "deepseek:chat" }]) === null);

// ---- summaries ----------------------------------------------------------------------------
const s = summaryForUsage(codex(), NOW);
check("Codex summary uses bottleneck + countdown", s?.text === "63% · 2:40" && s.tone === "ok" && /Session/.test(s.title),
  JSON.stringify(s));
const weeklyWarn = summaryForUsage(codex({
  windows: [
    { label: "Session", used_percent: 37, resets_at: "2026-12-27T14:40:00Z", detail: null },
    { label: "Weekly", used_percent: 82, resets_at: "2027-01-01T15:00:00Z", detail: null },
  ],
}), NOW);
check("more-used Weekly window becomes the summary and warns", weeklyWarn?.text === "18% · 5d 3h" && weeklyWarn.tone === "warn",
  JSON.stringify(weeklyWarn));
check("bottleneck picks highest used_percent", bottleneckWindow(codex().windows)?.label === "Session");
const exhausted = summaryForUsage(codex({
  windows: [{ label: "Session", used_percent: 100, resets_at: "2026-12-27T14:40:00Z", detail: null }],
}), NOW);
check("100% used shows 0% in crit", exhausted?.text === "0% · 2:40" && exhausted.tone === "crit", JSON.stringify(exhausted));

const dsSummary = summaryForUsage(deepseek(), NOW);
check("DeepSeek summary shows balance", dsSummary?.text === "¥33.12" && dsSummary.tone === "ok", JSON.stringify(dsSummary));
const dsOff = summaryForUsage(deepseek({
  balance: {
    available: false,
    entries: [{ currency: "CNY", total_balance: "0.00", granted_balance: "0.00", topped_up_balance: "0.00" }],
  },
}), NOW);
check("unavailable DeepSeek balance is crit and labelled", dsOff?.tone === "crit" && dsOff.text.includes("unavailable"),
  JSON.stringify(dsOff));
const multi = summaryForUsage(deepseek({
  balance: {
    available: true,
    entries: [
      { currency: "CNY", total_balance: "33.12", granted_balance: "0.00", topped_up_balance: "33.12" },
      { currency: "USD", total_balance: "1.00", granted_balance: "0.00", topped_up_balance: "1.00" },
    ],
  },
}), NOW);
check("multiple currencies show +N", multi?.text === "¥33.12 +1", JSON.stringify(multi));
check("summary is null for null / empty docs",
  summaryForUsage(null, NOW) === null
  && summaryForUsage(codex({ windows: [], details: [], reset_credits: null }), NOW) === null);

check("exhausted detection: 100% window, unavailable balance, but not normal docs",
  isQuotaExhausted(codex({ windows: [{ label: "Session", used_percent: 100, resets_at: null, detail: null }] })) === true
  && isQuotaExhausted(deepseek({ balance: { available: false, entries: [] } })) === true
  && isQuotaExhausted(codex()) === false && isQuotaExhausted(deepseek()) === false && isQuotaExhausted(null) === false);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);

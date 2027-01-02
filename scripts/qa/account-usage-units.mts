// #175: server-side account-usage unit checks.
//
// Covers the stable normalization contract and the read/cache/CLI-resolution invariants the web
// picker relies on:
//   · Codex windows + structured reset_credits, DeepSeek structured balance;
//   · additive fields absent on an older runtime become null, never NaN/undefined;
//   · wrong candidate binaries are skipped, a resolved binary is remembered;
//   · successes cache 60s, failures 20s, concurrent reads share one spawn;
//   · unsupported providers / invalid JSON / thrown runners omit the provider, never throw.
//
//   npx tsx scripts/qa/account-usage-units.mts
import {
  ACCOUNT_USAGE_PROVIDERS,
  createAccountUsageService,
  normalizeAccountUsage,
  type AccountUsageTarget,
  type CLIResult,
  type UsageRunner,
} from "../../packages/server/src/account-usage.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

const codexRaw = {
  provider: "openai-codex",
  source: "usage_api",
  title: "Account limits",
  plan: "Plus",
  fetched_at: "2026-09-19T07:58:55+00:00",
  windows: [
    { label: "Session", used_percent: 37.0, resets_at: "2026-09-19T21:00:00+00:00", detail: null },
    { label: "Weekly", used_percent: 12.5, resets_at: "2026-09-25T09:00:00+00:00", detail: null },
  ],
  details: ["You have 1 reset banked - use /usage reset to activate"],
  unavailable_reason: null,
  reset_credits: 1,
  balance: null,
};
const deepseekRaw = {
  provider: "deepseek",
  source: "balance_api",
  title: "DeepSeek balance",
  plan: null,
  fetched_at: "2026-12-27T09:37:55+00:00",
  windows: [],
  details: ["Balance: CNY 33.12 (granted 0.00, topped up 33.12)"],
  unavailable_reason: null,
  reset_credits: null,
  balance: {
    available: true,
    entries: [{ currency: "CNY", total_balance: "33.12", granted_balance: "0.00", topped_up_balance: "33.12" }],
  },
};
const spendRaw = {
  provider: "openai-api",
  kind: "spend",
  source: "spend_api",
  title: "OpenAI API spend",
  plan: null,
  fetched_at: "2027-01-02T09:00:00+00:00",
  windows: [],
  details: ["Spend: $0.50 (cycle 2026-12-15..2027-01-14)"],
  unavailable_reason: null,
  reset_credits: null,
  balance: null,
  spend: {
    amount: 0.5,
    currency: "usd",
    cycle_start: "2026-12-15",
    cycle_end: "2027-01-14",
    today_amount: 0.12,
  },
};

// ---- normalization ------------------------------------------------------------------------
const codex = normalizeAccountUsage(codexRaw);
check("Codex document keeps both windows", codex?.windows.length === 2 && codex.windows[0].label === "Session");
check("Codex used_percent stays USED (37.0, not 63)", codex?.windows[0].used_percent === 37.0);
check("Codex reset_credits is structured", codex?.reset_credits === 1 && codex?.balance === null);
const ds = normalizeAccountUsage(deepseekRaw);
check("DeepSeek balance is structured", ds?.balance?.available === true
  && ds.balance.entries[0].currency === "CNY" && ds.balance.entries[0].total_balance === "33.12");
check("DeepSeek has no windows and reset_credits null", ds?.windows.length === 0 && ds?.reset_credits === null);
const oldRuntime = normalizeAccountUsage({ ...codexRaw, reset_credits: undefined, balance: undefined });
check("older runtime missing additive fields → null, not undefined",
  oldRuntime !== null && oldRuntime.reset_credits === null && oldRuntime.balance === null);
const nullWindow = normalizeAccountUsage({
  ...codexRaw,
  windows: [{ label: "Weekly", used_percent: null, resets_at: null, detail: "not reported" }],
  details: [],
  reset_credits: null,
});
check("null used_percent/resets_at survive for the UI to render as —",
  nullWindow?.windows[0].used_percent === null && nullWindow.windows[0].resets_at === null
  && nullWindow.windows[0].detail === "not reported");
check("invalid JSON shapes return null",
  normalizeAccountUsage(null) === null && normalizeAccountUsage({}) === null
  && normalizeAccountUsage({ provider: "x", windows: [], details: [], balance: null }) === null);
check("malformed balance entries are dropped",
  normalizeAccountUsage({ ...deepseekRaw, balance: { available: true, entries: ["bad", { currency: "" }, { currency: "USD", total_balance: 2 }] } })
    ?.balance?.entries.length === 1);
check("supported provider list is Codex + DeepSeek + OpenAI API",
  ACCOUNT_USAGE_PROVIDERS.join(",") === "openai-codex,deepseek,openai-api");

// ---- OpenAI API spend normalization -------------------------------------------------------
const spend = normalizeAccountUsage(spendRaw);
check("OpenAI API spend document normalizes spend + kind",
  spend?.provider === "openai-api" && spend.kind === "spend"
  && spend.source === "spend_api" && spend.windows.length === 0 && spend.balance === null
  && spend.spend?.amount === 0.5 && spend.spend.currency === "usd"
  && spend.spend.cycle_start === "2026-12-15" && spend.spend.cycle_end === "2027-01-14"
  && spend.spend.today_amount === 0.12);
check("spend today_amount may be null",
  normalizeAccountUsage({ ...spendRaw, spend: { ...spendRaw.spend, today_amount: null } })?.spend?.today_amount === null);
check("spend-only document is meaningful even without windows/balance/details",
  normalizeAccountUsage({ ...spendRaw, details: [], windows: [], balance: null })?.spend?.amount === 0.5);
check("malformed spend degrades to null (document still carries kind/details)",
  normalizeAccountUsage({ ...spendRaw, spend: { amount: "0.5", currency: "usd", cycle_start: "x", cycle_end: "y", today_amount: 1 } })?.spend === null
  && normalizeAccountUsage({ ...spendRaw, spend: { amount: 0.5, currency: "", cycle_start: "a", cycle_end: "b", today_amount: null } })?.spend === null
  && normalizeAccountUsage({ ...spendRaw, spend: { amount: Number.NaN, currency: "usd", cycle_start: "a", cycle_end: "b", today_amount: null } })?.spend === null);
check("malformed kind degrades to null, valid kinds survive",
  normalizeAccountUsage({ ...spendRaw, kind: "weird" })?.kind === null
  && normalizeAccountUsage({ ...spendRaw, kind: "windows" })?.kind === "windows"
  && normalizeAccountUsage({ ...spendRaw, kind: "balance" })?.kind === "balance");
check("old documents normalize spend/kind to null (additive fields, old shape unaffected)",
  codex !== null && codex.spend === null && codex.kind === null
  && ds !== null && ds.spend === null && ds.kind === null);

// ---- service: candidate skip + CLI cache + success cache ---------------------------------
const target: AccountUsageTarget = {
  backend: "hermes", home: "/tmp/usage-home", profile: "work", cmd: "/tmp/usage-cli",
  env: { PYTHONPATH: "/tmp/fork-tree" },
};
const calls: { cmd: string; args: string[]; env: NodeJS.ProcessEnv; timeoutMs: number }[] = [];
let clock = 1_000_000;
const runner: UsageRunner = async (cmd, args, opts) => {
  calls.push({ cmd, args, env: opts.env, timeoutMs: opts.timeoutMs });
  if (cmd === "broken") return { ok: false, stdout: "", stderr: "hermes: error: invalid choice: 'usage'", spawnCode: null };
  const provider = args[args.indexOf("--provider") + 1];
  const raw = provider === "openai-codex" ? codexRaw : provider === "deepseek" ? deepseekRaw : provider === "openai-api" ? spendRaw : null;
  return raw
    ? { ok: true, stdout: JSON.stringify(raw), stderr: "" }
    : { ok: false, stdout: "", stderr: "No account usage available for provider 'x': no credential is configured for it.", spawnCode: null };
};
const service = createAccountUsageService({
  runner,
  candidates: () => ["broken", "good"],
  now: () => clock,
  successTtlMs: 60_000,
  failureTtlMs: 20_000,
});
const first = await service.get(target, ["openai-codex", "deepseek"]);
check("both providers returned", first.providers["openai-codex"]?.reset_credits === 1
  && first.providers.deepseek?.balance?.entries[0].total_balance === "33.12");
check("wrong binary skipped, resolved binary remembered for the second provider",
  calls.length === 3 && calls[0].cmd === "broken" && calls[1].cmd === "good" && calls[2].cmd === "good",
  calls.map((c) => c.cmd).join(" → "));
check("args include provider, --json and the profile flag",
  calls[1].args.join(" ") === "usage --provider openai-codex --json -p work", calls[1].args.join(" "));
check("child env gets row env and HERMES_HOME (home wins)", calls[1].env.HERMES_HOME === target.home
  && calls[1].env.PYTHONPATH === "/tmp/fork-tree");
check("CLI timeout is bounded", calls[1].timeoutMs > 0 && calls[1].timeoutMs <= 30_000, String(calls[1].timeoutMs));

// ---- service: --cycle-start-day is passed for openai-api ONLY, clamped 1..28 ---------------
const spendCalls: { args: string[] }[] = [];
const spendRunner: UsageRunner = async (_cmd, args) => {
  spendCalls.push({ args });
  const provider = args[args.indexOf("--provider") + 1];
  const raw = provider === "openai-api" ? spendRaw : provider === "deepseek" ? deepseekRaw : codexRaw;
  return { ok: true, stdout: JSON.stringify(raw), stderr: "" };
};
const spendService = createAccountUsageService({ runner: spendRunner, candidates: () => ["hermes"] });
const spendTarget: AccountUsageTarget = { ...target, openaiCycleStartDay: 15 };
const spendFirst = await spendService.get(spendTarget, ["openai-api", "deepseek", "openai-codex"]);
check("openai-api gets --cycle-start-day 15 (and keeps provider/json/profile args)",
  spendCalls[0]?.args.join(" ") === "usage --provider openai-api --json --cycle-start-day 15 -p work",
  spendCalls[0]?.args.join(" "));
check("existing providers keep their exact previous args (no --cycle-start-day)",
  spendCalls[1]?.args.join(" ") === "usage --provider deepseek --json -p work"
  && spendCalls[2]?.args.join(" ") === "usage --provider openai-codex --json -p work",
  spendCalls.map((c) => c.args.join(" ")).join(" | "));
check("openai-api spend document comes back normalized",
  spendFirst.providers["openai-api"]?.spend?.amount === 0.5 && spendFirst.providers["openai-api"]?.kind === "spend");

// default day = 1 when preference absent, and out-of-range values clamp to 1..28
spendService.clear();
await spendService.get({ ...target }, ["openai-api"]);
check("missing preference defaults to --cycle-start-day 1",
  spendCalls.at(-1)?.args.join(" ") === "usage --provider openai-api --json --cycle-start-day 1 -p work",
  spendCalls.at(-1)?.args.join(" "));
spendService.clear();
await spendService.get({ ...target, openaiCycleStartDay: 0 }, ["openai-api"]);
check("preference below range clamps to 1",
  spendCalls.at(-1)?.args.join(" ").includes("--cycle-start-day 1 ") === true, spendCalls.at(-1)?.args.join(" "));
spendService.clear();
await spendService.get({ ...target, openaiCycleStartDay: 99 }, ["openai-api"]);
check("preference above range clamps to 28",
  spendCalls.at(-1)?.args.join(" ").includes("--cycle-start-day 28 ") === true, spendCalls.at(-1)?.args.join(" "));

// Changing the preference changes the cache key, so the next read uses the new CLI arg at once.
spendService.clear();
await spendService.get({ ...target, openaiCycleStartDay: 1 }, ["openai-api"]);
const beforeDayChange = spendCalls.length;
await spendService.get({ ...target, openaiCycleStartDay: 20 }, ["openai-api"]);
check("changing the cycle preference triggers a fresh CLI call with the new day",
  spendCalls.length === beforeDayChange + 1
  && spendCalls.at(-1)?.args.join(" ").includes("--cycle-start-day 20 ") === true,
  spendCalls.at(-1)?.args.join(" "));

const beforeCache = calls.length;
const second = await service.get(target, ["openai-codex", "deepseek"]);
check("success is cached within 60s (no new spawns)", calls.length === beforeCache && second.providers.deepseek?.provider === "deepseek");
clock += 60_001;
await service.get(target, ["deepseek"]);
check("expired success refetches using the remembered binary (no broken re-probe)",
  calls.length === beforeCache + 1 && calls.at(-1)?.cmd === "good", `${calls.length - beforeCache} new calls`);

// ---- service: failure cache, unsupported providers, timeouts, thrown runners -------------
const failCalls: string[] = [];
const failService = createAccountUsageService({
  now: () => 5_000,
  failureTtlMs: 20_000,
  candidates: () => ["hermes"],
  runner: async (cmd, args) => {
    failCalls.push(`${cmd}:${args[args.indexOf("--provider") + 1]}`);
    if (args.includes("openai-codex")) {
      return { ok: false, stdout: "", stderr: "No account usage available for provider 'openai-codex': no credential is configured for it.", spawnCode: null };
    }
    return { ok: false, stdout: "", stderr: "", spawnCode: "ENOENT" };
  },
});
const failed = await failService.get(target, ["openai-codex", "deepseek", "anthropic"]);
check("missing credential / unsupported provider omitted, no throw", Object.keys(failed.providers).length === 0);
check("unsupported provider is never spawned", failCalls.length === 2 && !failCalls.some((c) => c.includes("anthropic")),
  failCalls.join(","));
await failService.get(target, ["openai-codex"]);
check("failure cached briefly (no spawn within 20s)", failCalls.length === 2, failCalls.join(","));

let timeoutCalls = 0;
const timeoutService = createAccountUsageService({
  candidates: () => ["slow", "backup"],
  runner: async () => { timeoutCalls++; return { ok: false, stdout: "", stderr: "", timedOut: true }; },
});
const timed = await timeoutService.get(target, ["openai-codex"]);
check("timeout counts as resolved-failed, does not stack candidate timeouts",
  Object.keys(timed.providers).length === 0 && timeoutCalls === 1, `calls=${timeoutCalls}`);

let throwCalls = 0;
const throwService = createAccountUsageService({
  candidates: () => ["throws"],
  runner: async () => { throwCalls++; throw new Error("boom"); },
});
const thrown = await throwService.get(target, ["openai-codex"]);
check("a throwing runner omits the provider instead of rejecting",
  Object.keys(thrown.providers).length === 0 && throwCalls === 1);

let badJsonCalls = 0;
const badJsonService = createAccountUsageService({
  candidates: () => ["garbled"],
  runner: async () => { badJsonCalls++; return { ok: true, stdout: "{ not json", stderr: "" }; },
});
const garbled = await badJsonService.get(target, ["openai-codex"]);
check("garbled stdout is ignored silently", Object.keys(garbled.providers).length === 0 && badJsonCalls === 1);

// ---- service: concurrent open dedupes one spawn -------------------------------------------
let release: (r: CLIResult) => void = () => {};
let releasePromise: Promise<void> | null = null;
let concurrentCalls = 0;
const concurrentService = createAccountUsageService({
  candidates: () => ["hermes"],
  runner: async () => {
    concurrentCalls++;
    return new Promise<CLIResult>((resolve) => { release = resolve; });
  },
});
const p1 = concurrentService.get(target, ["openai-codex"]);
const p2 = concurrentService.get(target, ["openai-codex"]);
await new Promise((r) => setTimeout(r, 0));
release({ ok: true, stdout: JSON.stringify(codexRaw), stderr: "" });
const [c1, c2] = await Promise.all([p1, p2]);
check("two concurrent reads share one CLI spawn", concurrentCalls === 1 && c1.providers["openai-codex"]?.plan === "Plus"
  && c2.providers["openai-codex"]?.plan === "Plus", `calls=${concurrentCalls}`);
void releasePromise;

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);

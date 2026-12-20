// v0.62.4 watchdog E2E: slow tool work, stalled observer release, hard cap, single-flight,
// stale wake after repeated watchdog failures. Real Studio server + mock ACP backend + real
// runtime timers. The legacy 0.62.3 timeout env vars are set to 1500ms/300ms on purpose: the new
// engine must ignore them (deprecation log) and supervise by stall/hard instead.
// Run: npx tsx scripts/qa/proactivity-watchdog.mts
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ""}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ""}`); }
};

const PORT = 19700 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), `proactivity-watchdog-${PORT}-`));
const data = path.join(root, "data");
const home = path.join(root, "home");
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(home, { recursive: true });
const dbPath = path.join(data, "hermes-studio.sqlite");

let child!: ChildProcess;
let log = "";
const serverEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    HERMES_HOME: path.join(home, ".hermes"),
    HERMES_STUDIO_PORT: String(PORT),
    HERMES_STUDIO_DATA: data,
    HERMES_STUDIO_DEV: "1",
    HERMES_STUDIO_WATCH_RUNTIME: "1",
    HERMES_STUDIO_WATCH_RUNTIME_MS: "80",
    HERMES_STUDIO_WATCH_TICK_MS: "50",
    HERMES_STUDIO_SENSOR_SETTLE_MS: "90",
    HERMES_STUDIO_WAKE_READY_MS: "5000",
    HERMES_STUDIO_WATCH_DIGEST_MS: "120",
    HERMES_STUDIO_WATCH_OBSERVER: "1",
    HERMES_STUDIO_WATCH_OBSERVER_BACKEND: "mock",
    // Deprecated 0.62.3 knobs: must be ignored by 0.62.4 (would kill the 2.2s slow-tool look).
    HERMES_STUDIO_WATCH_OBSERVER_TIMEOUT_MS: "1500",
    HERMES_STUDIO_WATCH_OBSERVER_COLD_START_MS: "300",
    // v0.62.4 supervision: 600ms no-progress watchdog, 3.5s wide hard cap.
    HERMES_STUDIO_WATCH_OBSERVER_STALL_MS: "600",
    HERMES_STUDIO_WATCH_OBSERVER_HARD_MS: "3500",
    MOCK_READ_ONLY_MODE: "1",
  };
  for (const k of ["HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE", "STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_TOKEN", "STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_SESSION", "STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_ENDPOINT"]) delete env[k];
  return env;
};
const startServer = async (): Promise<void> => {
  child = spawn(process.execPath, ["--import", "tsx", "packages/server/src/index.ts"], {
    cwd: REPO, env: serverEnv(), stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (b) => { log += String(b); });
  child.stderr?.on("data", (b) => { log += String(b); });
  await sleep(250);
  for (let i = 0; i < 250; i++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${log.slice(-1200)}`);
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* booting */ }
    await sleep(100);
  }
  throw new Error(`server did not come up: ${log.slice(-800)}`);
};
const stopServer = async (): Promise<void> => {
  if (!child || child.exitCode !== null) return;
  const done = new Promise<void>((res) => child.once("exit", () => res()));
  child.kill("SIGTERM");
  await Promise.race([done, sleep(5000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
  await sleep(250);
};
const token = (): string => fs.readFileSync(path.join(data, "auth.token"), "utf8").trim();
const api = async (p: string, init: RequestInit = {}, bearer?: string): Promise<{ status: number; body: any }> => {
  const r = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer ?? token()}`, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
const waitFor = async <T,>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 7000, step = 70): Promise<T | null> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v as T;
    await sleep(step);
  }
  return null;
};
const q = (sql: string, ...args: unknown[]): any[] => {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all(...args) as any[]; } finally { db.close(); }
};
const mkSession = async (title: string): Promise<string> => {
  const r = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title }) });
  if (!r.body?.id) throw new Error(`create session failed: ${r.status} ${JSON.stringify(r.body)}`);
  const id = String(r.body.id);
  await waitFor(async () => {
    const s = await api("/api/sessions");
    return (s.body?.live ?? []).some((x: any) => x.id === id && x.status === "ready");
  }, 8000);
  return id;
};
const messages = async (sid: string): Promise<any[]> => ((await api(`/api/sessions/${sid}/messages`)).body?.messages ?? []);
const watchOf = async (id: string): Promise<any> => (await api(`/api/watches/${id}`)).body;
const mkWatch = async (body: Record<string, unknown>): Promise<any> => {
  const r = await api("/api/watches", { method: "POST", body: JSON.stringify(body) });
  if (r.status !== 201 && r.status !== 200) throw new Error(`create watch failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.watch;
};
const patrolRuns = async (wid: string): Promise<any[]> => {
  const w = await watchOf(wid);
  return (w?.runs ?? []).filter((r: any) => r.kind === "patrol");
};
const waitRuns = (wid: string, n: number, pred?: (runs: any[]) => boolean, ms = 9000): Promise<any[] | null> =>
  waitFor(async () => {
    const runs = await patrolRuns(wid);
    return runs.length >= n && (!pred || pred(runs)) ? runs : null;
  }, ms);
const triggerPatrol = async (wid: string): Promise<{ status: number; body: any }> =>
  api(`/api/watches/${wid}/patrol`, { method: "POST", body: "{}" });
const observerRows = (wid: string): any[] => q("select * from watch_observers where watch_id = ?", wid);
const sessionRow = (sid: string): any => q("select * from sessions where id = ?", sid)[0] ?? null;
const observerPrompts = async (sid: string): Promise<any[]> => {
  const ms = await messages(sid);
  return ms.filter((m: any) => m.kind === "user" && String(m.payload?.text ?? "").includes("You are a READ-ONLY Patrol observer"));
};
const basePatrolWatch = (title: string, targetId: string, ownerId: string, instruction: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  title, mode: "patrol", targets: [{ id: targetId, kind: "session" }], ownerSessionId: ownerId,
  instruction,
  patrol: { enabled: true, intervalMs: 600_000, idleBackoffMs: 600_000 },
  wakePolicy: { mode: "never" }, staleAfterMs: 600_000,
  ...extra,
});

try {
  await startServer();
  check("env: legacy TIMEOUT_MS/COLD_START_MS are deprecated and ignored",
    log.includes("HERMES_STUDIO_WATCH_OBSERVER_TIMEOUT_MS is deprecated") && log.includes("HERMES_STUDIO_WATCH_OBSERVER_COLD_START_MS is deprecated"),
    JSON.stringify(log.split("\n").filter((l) => l.includes("deprecated")).slice(0, 2)));
  const owner = await mkSession("wd-owner");
  const target = await mkSession("wd-target");

  // 1) Slow tool work with periodic progress: longer than the legacy 1500ms timeout, completes.
  const wSlow = await mkWatch(basePatrolWatch("slow-tool", target, owner, "[[patrol:slow:2200:200:quiet:slow tool finished]]"));
  const trigSlow = await triggerPatrol(wSlow.id);
  const slowRuns = await waitRuns(wSlow.id, 1, undefined, 9000);
  const slowRun = slowRuns?.[0];
  const slowDetail = await watchOf(wSlow.id);
  check("slow tool: look longer than legacy short timeout completes under progress watchdog",
    trigSlow.status === 200 && Boolean(slowRun) && slowRun.error == null && slowRun.decision === "quiet"
      && /slow tool finished/.test(String(slowRun.summary)) && Number(slowRun.durationMs ?? 0) >= 1900
      && !String(slowDetail?.runtimeNote ?? "").includes("degraded") && slowDetail?.state === "active",
    JSON.stringify({ run: slowRun ?? null, runtimeNote: slowDetail?.runtimeNote ?? null, state: slowDetail?.state ?? null }));

  // 2) Stalled observer: busy, no progress for 600ms → aborted, releases fork/session, degraded,
  //    deterministic fallback quiet (no false attention).
  const wStall = await mkWatch(basePatrolWatch("stall-release", target, owner, "[[patrol:stall:30000]]"));
  await triggerPatrol(wStall.id);
  const stallObsSid = String(await waitFor(async () => (await watchOf(wStall.id))?.observer?.observerSessionId ?? null, 3000, 30) ?? "");
  const stallRuns = await waitRuns(wStall.id, 1, undefined, 6000);
  const stallRun = stallRuns?.[0];
  const stallDetail = await watchOf(wStall.id);
  const stallReleased = await waitFor(async () =>
    observerRows(wStall.id).length === 0 && (!stallObsSid || !sessionRow(stallObsSid)) ? true : null, 3000, 50);
  check("watchdog: stalled observer is aborted, marked degraded, releases its session, falls back quiet",
    Boolean(stallRun) && /observer_error: observer stalled: no progress for 600ms/.test(String(stallRun.error))
      && stallRun.decision === "fallback" && stallRun.verdict === "quiet"
      && String(stallDetail?.runtimeNote ?? "").includes("degraded") && stallDetail?.state === "active"
      && !(stallDetail?.attentions ?? []).some((a: any) => String(a.fingerprint ?? "").startsWith("patrol"))
      && Boolean(stallObsSid) && Boolean(stallReleased),
    JSON.stringify({ run: stallRun ?? null, obsSid: stallObsSid, released: Boolean(stallReleased), runtimeNote: stallDetail?.runtimeNote ?? null, attentions: stallDetail?.attentions ?? [] }));

  // 3) Hard cap: continuous progress never stalls, but the wide 3.5s cap bounds the look; fallback
  //    quiet (never attention), release observer, degraded.
  const wHard = await mkWatch(basePatrolWatch("hard-cap", target, owner, "[[patrol:slow:8000:200:attention:never]]"));
  await triggerPatrol(wHard.id);
  const hardObsSid = String(await waitFor(async () => (await watchOf(wHard.id))?.observer?.observerSessionId ?? null, 3000, 30) ?? "");
  const hardRuns = await waitRuns(wHard.id, 1, undefined, 9000);
  const hardRun = hardRuns?.[0];
  const hardDetail = await watchOf(wHard.id);
  const hardReleased = await waitFor(async () =>
    observerRows(wHard.id).length === 0 && (!hardObsSid || !sessionRow(hardObsSid)) ? true : null, 3000, 50);
  check("hard-cap: continuously progressing look is bounded, falls back quiet and releases its session",
    Boolean(hardRun) && /observer_error: observer hard limit exceeded \(3500ms\)/.test(String(hardRun.error))
      && Number(hardRun.durationMs ?? 0) >= 3000 && Number(hardRun.durationMs ?? 0) < 5500
      && hardRun.decision === "fallback" && hardRun.verdict === "quiet"
      && String(hardDetail?.runtimeNote ?? "").includes("degraded")
      && !(hardDetail?.attentions ?? []).some((a: any) => String(a.fingerprint ?? "").startsWith("patrol"))
      && Boolean(hardObsSid) && Boolean(hardReleased),
    JSON.stringify({ run: hardRun ?? null, obsSid: hardObsSid, released: Boolean(hardReleased), runtimeNote: hardDetail?.runtimeNote ?? null, attentions: hardDetail?.attentions ?? [] }));

  // 4) Single-flight: manual patrol while a look is in flight returns skipped/inFlight and does
  //    not queue a second look; one observer session / one run only.
  const wSf = await mkWatch(basePatrolWatch("single-flight", target, owner, "[[patrol:slow:2200:200:quiet:single flight done]]"));
  await triggerPatrol(wSf.id);
  const sfObsSid = String(await waitFor(async () => (await watchOf(wSf.id))?.observer?.observerSessionId ?? null, 3000, 30) ?? "");
  const skip1 = await triggerPatrol(wSf.id);
  const skip2 = await triggerPatrol(wSf.id);
  const sfRuns = await waitRuns(wSf.id, 1, undefined, 9000);
  const sfRun = sfRuns?.[0];
  await sleep(700);
  const sfRunsAfter = await patrolRuns(wSf.id);
  const sfPrompts = sfObsSid ? await observerPrompts(sfObsSid) : [];
  const sfDetail = await watchOf(wSf.id);
  check("single-flight: manual patrol while in flight is skipped and queues no second look",
    skip1.status === 200 && skip1.body?.skipped === true && skip1.body?.inFlight === true
      && skip2.status === 200 && skip2.body?.skipped === true
      && Boolean(sfRun) && sfRun.error == null && /single flight done/.test(String(sfRun.summary))
      && sfRunsAfter.length === 1 && sfPrompts.length === 1
      && Number(sfDetail?.nextRunAt ?? 0) > Date.now() + 100_000,
    JSON.stringify({ skip1: skip1.body, skip2: skip2.body, runs: sfRunsAfter.length, prompts: sfPrompts.length, nextRunAt: sfDetail?.nextRunAt ?? null }));

  // 5) Stale after repeated watchdog failures: lastLookAt is a success heartbeat, so endless
  //    stalls age out to stale attention and wake the owner (not silent).
  const wStale = await mkWatch({
    title: "stale-watchdog", mode: "patrol", targets: [], ownerSessionId: owner,
    instruction: "[[patrol:stall:30000]]",
    patrol: { enabled: true, intervalMs: 200, idleBackoffMs: 200, maxChecks: 0, noChangeAfterChecks: 0 },
    staleAfterMs: 2500, escalateAfterMs: 600_000,
    wakePolicy: { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 },
  });
  await triggerPatrol(wStale.id);
  const staleDetail = await waitFor(async () => {
    const d = await watchOf(wStale.id);
    const attn = (d?.attentions ?? []).some((a: any) => a.fingerprint === "stale");
    const wake = (d?.wakeAttempts ?? []).some((a: any) => a.delivered === true && a.reason === "attention");
    const runs = (d?.runs ?? []).filter((r: any) => r.kind === "patrol" && /observer stalled/.test(String(r.error ?? "")));
    return attn && wake && runs.length >= 1 ? d : null;
  }, 14_000, 80);
  const ownerMsgs = await messages(owner);
  const ownerWake = ownerMsgs.some((m: any) => m.kind === "user" && String(m.payload?.text ?? "").includes("系统关注回推") && String(m.payload?.text ?? "").includes(wStale.id));
  const staleAttentions = (staleDetail?.attentions ?? []).filter((a: any) => a.fingerprint === "stale");
  check("stale: repeated watchdog failures reach stale attention and wake the owner",
    Boolean(staleDetail) && staleAttentions.length === 1
      && staleAttentions[0]?.urgency === "now" && ownerWake
      && (staleDetail?.wakeAttempts ?? []).some((a: any) => a.delivered === true && a.reason === "attention")
      && String(staleDetail?.runtimeNote ?? "").includes("degraded")
      && (staleDetail?.runs ?? []).some((r: any) => r.kind === "patrol" && /observer stalled/.test(String(r.error ?? ""))),
    JSON.stringify({ found: Boolean(staleDetail), staleAttentions, ownerWake, wakeAttempts: (staleDetail?.wakeAttempts ?? []).map((a: any) => ({ reason: a.reason, delivered: a.delivered })), runtimeNote: staleDetail?.runtimeNote ?? null, patrolErrors: (staleDetail?.runs ?? []).filter((r: any) => r.kind === "patrol").map((r: any) => r.error) }));
} catch (e) {
  fail++;
  console.log(`FAIL  e2e aborted: ${String((e as Error)?.stack ?? e)}`);
} finally {
  await stopServer();
  console.log(`\nproactivity-watchdog: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

// v0.62.3 Stale attention → unified event channel → owner wake (#161).
// Unit: WatchService.tick stale detection must call onAttention (once, fingerprint stale) and keep
// the watch in state stale without advancing its heartbeat. E2E: a real runtime turns an aged
// watch stale, delivers exactly one attention wake under wakePolicy=both, and never wakes under
// wakePolicy=never while still recording the attention.
// Run: npx tsx scripts/qa/proactivity-stale-wake.mts
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store, type SessionRow } from "../../packages/server/src/store/store.ts";
import { WatchService } from "../../packages/server/src/watch/service.ts";
import type { ProactivitySettings, ServerEvent } from "../../packages/shared/src/index.ts";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ""}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ""}`); }
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), "proactivity-stale-"));

// ---------- unit: WatchService.tick stale path uses the unified onAttention hook ----------
{
  const store = new Store(path.join(root, "unit.sqlite"));
  store.upsertSession({
    id: "s1", backend: "mock" as SessionRow["backend"], acpSessionId: null, cwd: root,
    title: "stale-owner", status: "ready" as SessionRow["status"], pid: null,
    createdAt: 1, closedAt: null, archivedAt: null,
  } as SessionRow);
  let now = Date.now();
  const proactivity: ProactivitySettings = { enabled: true, level: "default", quietHours: { enabled: false, start: "22:00", end: "08:00" } };
  const calls: Array<{ state: string; fp: string; urgency: string }> = [];
  const svc = new WatchService({
    store,
    emit: (_e: ServerEvent) => {},
    getProactivity: () => proactivity,
    publishNotice: () => {},
    dismissNotice: () => {},
    now: () => now,
    digestMs: 60_000,
    onAttention: (watch, attention) => calls.push({
      state: watch.state, fp: attention.fingerprint, urgency: attention.urgency ?? "now",
    }),
  });
  const created = svc.create({
    title: "stale-unit", mode: "patrol", patrol: { enabled: false }, ownerSessionId: "s1",
    staleAfterMs: 100, escalateAfterMs: 1e12,
    wakePolicy: { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 },
  }).watch;
  now += 200;
  svc.tick(now);
  const cur = store.getWatch(created.id)!;
  const attn = cur.attentions.find((a) => a.fingerprint === "stale");
  const outbox = store.getOutboxBySource(`attn:${created.id}:stale`);
  check("stale unit: tick records stale state + urgency=now attention and calls onAttention once",
    cur.state === "stale" && attn?.urgency === "now" && calls.length === 1
      && calls[0]?.state === "stale" && calls[0]?.fp === "stale" && calls[0]?.urgency === "now"
      && Boolean(outbox),
    JSON.stringify({ state: cur.state, attn, calls, outbox: outbox?.sourceKey ?? null }));

  svc.tick(now + 100);
  const after = store.getWatch(created.id)!;
  const staleEvents = store.listWatchEvents(created.id).filter((e) => e.kind === "attention" && e.fingerprint === "stale");
  check("stale unit: repeated tick does not duplicate attention, event, outbox or onAttention",
    calls.length === 1 && after.attentions.filter((a) => a.fingerprint === "stale").length === 1
      && staleEvents.length === 1 && Boolean(store.getOutboxBySource(`attn:${created.id}:stale`)) && after.state === "stale",
    JSON.stringify({ calls: calls.length, attentions: after.attentions.map((a) => a.fingerprint), events: staleEvents.length, state: after.state }));
}

// ---------- E2E: runtime wake policy + exactly-once delivery ----------
const PORT = 19700 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const data = path.join(root, "data");
const home = path.join(root, "home");
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(home, { recursive: true });
let child!: ChildProcess;
let log = "";
const startServer = async (): Promise<void> => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home, HERMES_HOME: path.join(home, ".hermes"),
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: data, HERMES_STUDIO_DEV: "1",
    HERMES_STUDIO_WATCH_RUNTIME: "1", HERMES_STUDIO_WATCH_RUNTIME_MS: "50",
    HERMES_STUDIO_WATCH_TICK_MS: "30",
    HERMES_STUDIO_WATCH_OBSERVER: "0",
    HERMES_STUDIO_WATCH_DIGEST_MS: "120",
    HERMES_STUDIO_WAKE_BUSY_DEBOUNCE_MS: "80",
    HERMES_STUDIO_WAKE_READY_MS: "5000",
    HERMES_STUDIO_WAKE_COALESCE_MS: "0",
  };
  for (const k of ["HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE", "STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_TOKEN", "STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_SESSION", "STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_ENDPOINT"]) delete env[k];
  child = spawn(process.execPath, ["--import", "tsx", "packages/server/src/index.ts"], {
    cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (b) => { log += String(b); });
  child.stderr?.on("data", (b) => { log += String(b); });
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${log.slice(-800)}`);
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* wait */ }
    await sleep(100);
  }
  throw new Error(`server did not come up: ${log.slice(-800)}`);
};
const stopServer = async (): Promise<void> => {
  if (!child || child.exitCode !== null) return;
  const done = new Promise<void>((res) => child.once("exit", () => res()));
  child.kill("SIGTERM");
  await Promise.race([done, sleep(4000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
  await sleep(150);
};
const token = (): string => fs.readFileSync(path.join(data, "auth.token"), "utf8").trim();
const api = async (p: string, init: RequestInit = {}): Promise<{ status: number; body: any }> => {
  const r = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
const waitFor = async <T,>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 6000, step = 60): Promise<T | null> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v as T;
    await sleep(step);
  }
  return null;
};
const mkSession = async (title: string): Promise<string> => {
  const r = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title }) });
  const id = String(r.body?.id ?? "");
  if (!id) throw new Error(`create session failed: ${r.status} ${JSON.stringify(r.body)}`);
  await waitFor(async () => (await api("/api/sessions")).body?.live?.some((x: any) => x.id === id && x.status === "ready"), 8000);
  return id;
};
const userTexts = async (sid: string): Promise<string[]> =>
  ((await api(`/api/sessions/${sid}/messages`)).body?.messages ?? [])
    .filter((m: any) => m.kind === "user").map((m: any) => String(m.payload?.text ?? ""));
const watchOf = async (id: string): Promise<any> => (await api(`/api/watches/${id}`)).body;
const mkWatch = async (body: Record<string, unknown>): Promise<any> => {
  const r = await api("/api/watches", { method: "POST", body: JSON.stringify(body) });
  if (r.status !== 201 && r.status !== 200) throw new Error(`create watch failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.watch;
};

try {
  await startServer();
  const owner = await mkSession("stale-owner");
  const w = await mkWatch({
    title: "stale-wake", mode: "patrol", ownerSessionId: owner, patrol: { enabled: false },
    staleAfterMs: 150, escalateAfterMs: 600000,
    wakePolicy: { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 },
  });
  const staleW = await waitFor(async () => {
    const d = await watchOf(w.id);
    return d?.state === "stale" ? d : null;
  }, 3000);
  const woke = await waitFor(async () => {
    const d = await watchOf(w.id);
    return (d?.wakeAttempts ?? []).some((a: any) => a.delivered) ? d : null;
  }, 6000);
  const ownerWoke = (await userTexts(owner)).some((t) => t.includes("系统关注回推") && t.includes(w.id));
  check("stale: urgency=now attention enters the unified channel and wakes the owner",
    Boolean(staleW) && (staleW?.attentions ?? []).some((a: any) => a.fingerprint === "stale" && a.urgency === "now")
      && Boolean(woke) && (woke?.wakeAttempts ?? []).some((a: any) => a.delivered) && ownerWoke,
    JSON.stringify({ state: staleW?.state, attn: staleW?.attentions, wakes: woke?.wakeAttempts, ownerWoke, log: log.slice(-300) }));

  await sleep(500);
  const after = await watchOf(w.id);
  const staleAttnEvents = (after?.events ?? []).filter((e: any) => e.kind === "attention" && e.fingerprint === "stale");
  const wakeTexts = (await userTexts(owner)).filter((t) => t.includes("系统关注回推") && t.includes(w.id));
  check("stale: repeated ticks keep one attention and one delivered wake (no duplicate wake)",
    after?.state === "stale" && (after?.attentions ?? []).filter((a: any) => a.fingerprint === "stale").length === 1
      && staleAttnEvents.length === 1 && (after?.wakeAttempts ?? []).filter((a: any) => a.delivered).length === 1
      && wakeTexts.length === 1,
    JSON.stringify({ state: after?.state, attn: after?.attentions, events: staleAttnEvents.length, wakes: after?.wakeAttempts, wakeTexts: wakeTexts.length }));

  const wNever = await mkWatch({
    title: "stale-never", mode: "patrol", ownerSessionId: owner, patrol: { enabled: false },
    staleAfterMs: 150, escalateAfterMs: 600000,
    wakePolicy: { mode: "never", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 },
  });
  const neverStale = await waitFor(async () => {
    const d = await watchOf(wNever.id);
    return d?.state === "stale" ? d : null;
  }, 3000);
  await sleep(400);
  const neverAfter = await watchOf(wNever.id);
  check("stale: wakePolicy=never records attention but never wakes",
    Boolean(neverStale) && (neverAfter?.attentions ?? []).some((a: any) => a.fingerprint === "stale")
      && (neverAfter?.wakeAttempts ?? []).length === 0,
    JSON.stringify({ state: neverAfter?.state, attn: neverAfter?.attentions, wakes: neverAfter?.wakeAttempts }));
} catch (e) {
  fail++;
  console.log(`FAIL  e2e aborted: ${String((e as Error)?.stack ?? e)}`);
} finally {
  await stopServer();
  console.log(`\nproactivity-stale-wake: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

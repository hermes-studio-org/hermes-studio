// v0.62.0 Fork Patrol E2E: warm hidden readonly observer fork lifecycle.
// Real temp Studio server + mock ACP backend + real runtime timers. Covers:
//   - fork called once per watch/session target and reused warm (prefix-cache friendly)
//   - hidden system session (not in user session lists), read-only mode + readonly token enforcement
//   - incremental evidence delta + persisted cursor; handoff sheet + notes field
//   - fork refused / unavailable → fresh scratch observer fallback (never breaks patrol)
//   - target change / dead observer session → re-fork; pause keeps warm; terminal/stop/delete releases
//   - mapping survives a server restart and keeps driving the same warm fork
// Run: npx tsx scripts/qa/proactivity-fork.mts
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

const PORT = 19300 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), `proactivity-fork-${PORT}-`));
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
    // Cold fork/resume models a real backend process spawn: longer than the normal look timeout,
    // shorter than the cold-start allowance. Existing mock forks remain immediate.
    HERMES_STUDIO_WATCH_OBSERVER_TIMEOUT_MS: "1500",
    HERMES_STUDIO_WATCH_OBSERVER_COLD_START_MS: "6000",
    MOCK_FORK_SLOW_MS: process.env.QA_FORK_SLOW_MS ?? "2500",
    // Fresh observer sessions are only created on no-target/fallback patrols; make them as slow
    // as a real cold spawn so the no-target first look must use the cold-start allowance (#159).
    MOCK_FRESH_NEW_SLOW_MS: process.env.QA_FRESH_NEW_SLOW_MS ?? "2500",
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
const readonlyToken = (): string => fs.readFileSync(path.join(data, "readonly.token"), "utf8").trim();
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
const promptSession = async (sid: string, text: string): Promise<void> => {
  const r = await api(`/api/sessions/${sid}/prompt`, { method: "POST", body: JSON.stringify({ text }) });
  if (r.status >= 300) throw new Error(`prompt ${sid} failed: ${r.status} ${JSON.stringify(r.body)}`);
};
const messages = async (sid: string): Promise<any[]> => ((await api(`/api/sessions/${sid}/messages`)).body?.messages ?? []);
const promptAndWait = async (sid: string, text: string, marker?: string): Promise<boolean> => {
  const before = (await messages(sid)).filter((m: any) => m.kind === "turn-usage").length;
  await promptSession(sid, text);
  const got = await waitFor(async () => {
    const ms = await messages(sid);
    const usage = ms.filter((m: any) => m.kind === "turn-usage").length;
    const hasAgent = ms.some((m: any) => m.kind === "agent" && (!marker || JSON.stringify(m.payload).includes(marker)));
    return usage > before && hasAgent ? true : null;
  }, 7000);
  return Boolean(got);
};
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
const triggerPatrol = async (wid: string): Promise<void> => {
  const r = await api(`/api/watches/${wid}/patrol`, { method: "POST", body: "{}" });
  if (r.status !== 200) throw new Error(`patrol now failed: ${r.status} ${JSON.stringify(r.body)}`);
};
const observerRows = (wid: string): any[] => q("select * from watch_observers where watch_id = ?", wid);
const sessionRow = (sid: string): any => q("select * from sessions where id = ?", sid)[0] ?? null;
const observerPrompts = async (sid: string): Promise<any[]> => {
  const ms = await messages(sid);
  const out: any[] = [];
  for (const m of ms) {
    if (m.kind !== "user") continue;
    const text = String(m.payload?.text ?? "");
    if (!text.includes("You are a READ-ONLY Patrol observer")) continue;
    const line = text.lastIndexOf('\n{"watchId"');
    if (line < 0) continue;
    try {
      const input = JSON.parse(text.slice(line + 1));
      const ev = JSON.parse(String(input.evidence ?? "{}"));
      out.push({ input, ev });
    } catch { /* not an observer prompt */ }
  }
  return out;
};
const waitReleased = (wid: string, obsSid?: string): Promise<boolean | null> =>
  waitFor(async () => {
    const map = q("select 1 from watch_observers where watch_id = ?", wid);
    const cursors = q("select 1 from watch_patrol_cursors where watch_id = ?", wid);
    const notes = q("select 1 from watch_observer_notes where watch_id = ?", wid);
    const sess = obsSid ? q("select 1 from sessions where id = ?", obsSid) : [];
    return !map.length && !cursors.length && !notes.length && !sess.length ? true : null;
  }, 6000);

const baseWatch = (title: string, targetId: string, ownerId: string): Record<string, unknown> => ({
  title, mode: "patrol", targets: [{ id: targetId, kind: "session" }], ownerSessionId: ownerId,
  patrol: { enabled: true, intervalMs: 600_000, idleBackoffMs: 600_000 },
  wakePolicy: { mode: "never" },
});

try {
  await startServer();
  const owner = await mkSession("fork-owner");
  const target = await mkSession("fork-target");
  const initialPromptOk = await promptAndWait(target, "初始现场 [[patrol:quiet]]", "初始现场");
  check("setup: target session has initial evidence output", initialPromptOk);
  const targetMaxBefore = Number(q("select coalesce(max(seq),0) as s from messages where session_id = ?", target)[0]?.s ?? 0);

  const w = await mkWatch(baseWatch("Fork 巡检", target, owner));
  await triggerPatrol(w.id);
  const firstRuns = await waitRuns(w.id, 1);
  const firstDetail = await waitFor(async () => {
    const d = await watchOf(w.id);
    return d?.observer?.observerSessionId ? d : null;
  }, 6000);
  const obs1 = firstDetail?.observer;
  const obsSid1 = String(obs1?.observerSessionId ?? "");
  check("fork: first patrol forks the watched session and persists the mapping",
    Boolean(firstRuns?.length && obs1 && obs1.forkedFrom === target && obsSid1 && obsSid1 !== target && obs1.backend === "mock" && typeof obs1.sourceSeq === "number" && typeof obs1.sourceAt === "number"),
    JSON.stringify(obs1));
  const srow1 = sessionRow(obsSid1);
  let modes1: any = null;
  try { modes1 = srow1?.modes ? JSON.parse(String(srow1.modes)) : null; } catch { modes1 = null; }
  check("fork: observer is hidden (system=1), forkedFrom target, readonly mode applied",
    Boolean(srow1 && Number(srow1.system) === 1 && srow1.forked_from === target && obs1?.mode === "read_only" && modes1?.currentModeId === "read_only"),
    JSON.stringify({ system: srow1?.system, forked: srow1?.forked_from, mode: obs1?.mode, current: modes1?.currentModeId, title: srow1?.title }));
  const list = (await api("/api/sessions")).body;
  const listed = [...(list.live ?? []), ...(list.cold ?? []), ...(list.archived ?? [])].some((x: any) => x.id === obsSid1);
  check("fork: hidden observer never appears in the user session lists", !listed);

  // Read-only token: GET succeeds, mutations are 403 (including target prompt).
  const roPath = path.join(data, "watch-patrol", "readonly.token");
  const roStat = fs.statSync(roPath);
  const roRead = await api("/api/watches", {}, readonlyToken());
  const roMsgs = await api(`/api/sessions/${target}/messages`, {}, readonlyToken());
  const roWriteWatch = await api(`/api/watches/${w.id}/pause`, { method: "POST", body: "{}" }, readonlyToken());
  const roWritePrompt = await api(`/api/sessions/${target}/prompt`, { method: "POST", body: JSON.stringify({ text: "nope" }) }, readonlyToken());
  check("readonly: token file is 0600 and GET endpoints are readable with it",
    (roStat.mode & 0o777) === 0o600 && roRead.status === 200 && roMsgs.status === 200,
    JSON.stringify({ mode: (roStat.mode & 0o777).toString(8), watches: roRead.status, messages: roMsgs.status }));
  check("readonly: writes with the readonly token are rejected (403)",
    roWriteWatch.status === 403 && roWritePrompt.status === 403,
    JSON.stringify({ watchPause: roWriteWatch.status, prompt: roWritePrompt.status }));
  const lookState = (await api("/api/observer-state")).body;
  const lookReasons = (lookState?.looks ?? []).filter((l: any) => l.watchId === w.id).map((l: any) => String(l.reason ?? ""));
  check("readonly: observer prompt carries the readonly API hint",
    lookReasons.length >= 1 && lookReasons.every((r: string) => /with-read-hint/.test(r)),
    JSON.stringify(lookReasons));
  const obsPrompts1 = await observerPrompts(obsSid1);
  const firstEv = obsPrompts1[0]?.ev?.sessions?.[0];
  check("delta: first look sends the bounded baseline (initialLook=true)",
    obsPrompts1.length >= 1 && firstEv?.initialLook === true && Number(firstEv?.sinceSeq ?? -1) === 0,
    JSON.stringify({ prompts: obsPrompts1.length, initialLook: firstEv?.initialLook, sinceSeq: firstEv?.sinceSeq }));

  // Warm reuse: second patrol does NOT fork again.
  const forkedLogCount = (): number => (log.match(/\[watch-observer\] forked target /g) ?? []).length;
  const forkLogsBefore = forkedLogCount();
  await triggerPatrol(w.id);
  const runs2 = await waitRuns(w.id, 2);
  const d2 = await watchOf(w.id);
  const obsPrompts2 = await observerPrompts(obsSid1);
  const secondEv = obsPrompts2[1]?.ev?.sessions?.[0];
  check("fork: second patrol reuses the same warm observer (fork count stays 1)",
    Boolean(runs2) && d2.observer?.observerSessionId === obsSid1 && observerRows(w.id).length === 1 && forkedLogCount() === forkLogsBefore && obsPrompts2.length >= 2,
    JSON.stringify({ sidSame: d2.observer?.observerSessionId === obsSid1, forks: observerRows(w.id).length, forkedLogs: forkedLogCount() - forkLogsBefore, prompts: obsPrompts2.length }));
  check("delta: second look sends only the incremental slice (initialLook=false, recentMessages empty)",
    secondEv?.initialLook === false && String(secondEv?.recentMessages ?? "") === "" && Number(secondEv?.sinceSeq ?? 0) >= targetMaxBefore,
    JSON.stringify({ initialLook: secondEv?.initialLook, recent: secondEv?.recentMessages, since: secondEv?.sinceSeq, cursor: secondEv?.cursorSeq }));
  const cursorRows = q("select last_seq from watch_patrol_cursors where watch_id = ? and target_id = ?", w.id, target);
  check("delta: patrol cursor persisted against (watch, target)", cursorRows.length === 1 && Number(cursorRows[0].last_seq) >= targetMaxBefore, JSON.stringify(cursorRows));

  // New evidence → incremental evidence carries only new target output and updates verdict.
  const newEvidenceOk = await promptAndWait(target, "增量新进展 [[patrol:progress:增量新进展]]", "增量新进展");
  if (!newEvidenceOk) check("setup: target new evidence output", false);
  await triggerPatrol(w.id);
  const runs3 = await waitRuns(w.id, 3, (rs) => rs.some((r: any) => r.verdict === "progress" && /增量新进展/.test(String(r.summary))));
  const obsPrompts3 = await observerPrompts(obsSid1);
  const thirdEv = obsPrompts3[2]?.ev?.sessions?.[0];
  const cursor2 = q("select last_seq from watch_patrol_cursors where watch_id = ? and target_id = ?", w.id, target)[0]?.last_seq;
  check("delta: third look carries the new message increment, not the old transcript",
    Boolean(runs3) && /增量新进展/.test(String(thirdEv?.recentMessages ?? "")) && !/初始现场/.test(String(thirdEv?.recentMessages ?? "")) && thirdEv?.initialLook === false,
    JSON.stringify({ recent: thirdEv?.recentMessages, initial: thirdEv?.initialLook }));
  check("delta: cursor advanced after the successful look",
    Number(cursor2) > targetMaxBefore && q("select 1 from watch_observer_notes where watch_id = ?", w.id).length === 0,
    JSON.stringify({ cursor: cursor2, before: targetMaxBefore }));

  // Pause keeps the observer warm (no release), resume reuses the same fork.
  const pause = await api(`/api/watches/${w.id}/pause`, { method: "POST", body: "{}" });
  check("lifecycle: pause keeps the warm observer fork alive",
    pause.status === 200 && observerRows(w.id).length === 1 && Boolean(sessionRow(obsSid1)),
    JSON.stringify({ status: pause.status, mapping: observerRows(w.id).length, session: Boolean(sessionRow(obsSid1)) }));
  await api(`/api/watches/${w.id}/resume`, { method: "POST", body: "{}" });
  await triggerPatrol(w.id);
  const runs4 = await waitRuns(w.id, 4);
  const d4 = await watchOf(w.id);
  check("lifecycle: resume continues on the same warm observer", Boolean(runs4) && d4.observer?.observerSessionId === obsSid1, JSON.stringify({ sid: d4.observer?.observerSessionId }));

  // Target changed → re-fork a new hidden observer and release the old one.
  const target2 = await mkSession("fork-target2");
  const target2PromptOk = await promptAndWait(target2, "第二目标 [[patrol:quiet]]", "第二目标");
  if (!target2PromptOk) check("setup: second target output", false);
  const patch = await api(`/api/watches/${w.id}`, { method: "PATCH", body: JSON.stringify({ targets: [{ id: target2, kind: "session" }] }) });
  await triggerPatrol(w.id);
  const runs5 = await waitRuns(w.id, 5);
  const d5 = await waitFor(async () => {
    const d = await watchOf(w.id);
    return d?.observer?.forkedFrom === target2 && d.observer.observerSessionId !== obsSid1 ? d : null;
  }, 6000);
  const obsSid2 = String(d5?.observer?.observerSessionId ?? "");
  check("lifecycle: target change re-forks from the new target and releases the old observer",
    patch.status === 200 && Boolean(runs5) && Boolean(d5) && obsSid2 !== obsSid1 && !sessionRow(obsSid1) && Number(sessionRow(obsSid2)?.system) === 1 && d5?.observer?.forkedFrom === target2,
    JSON.stringify({ oldAlive: Boolean(sessionRow(obsSid1)), newPid: obsSid2, forkedFrom: d5?.observer?.forkedFrom }));

  // Dead observer session (row purged) → mapping cleared and re-forked.
  await api(`/api/sessions/${obsSid2}`, { method: "DELETE" });
  await api(`/api/sessions/${obsSid2}`, { method: "DELETE" });
  const cleared = !sessionRow(obsSid2);
  await triggerPatrol(w.id);
  const runs6 = await waitRuns(w.id, 6);
  const d6 = await waitFor(async () => {
    const d = await watchOf(w.id);
    return d?.observer?.observerSessionId && d.observer.observerSessionId !== obsSid2 ? d : null;
  }, 6000);
  const obsSid3 = String(d6?.observer?.observerSessionId ?? "");
  check("lifecycle: dead observer session triggers a fresh fork and updates the mapping",
    cleared && Boolean(runs6) && obsSid3 !== obsSid2 && d6?.observer?.forkedFrom === target2 && Number(sessionRow(obsSid3)?.system) === 1,
    JSON.stringify({ cleared, newSid: obsSid3, forkedFrom: d6?.observer?.forkedFrom }));

  // Cold start: fork slower than the normal look budget still succeeds in the first patrol under
  // the cold-start allowance, and the follow-up warm look keeps the normal budget + warm fork.
  const targetSlow = await mkSession("fork-slow");
  const slowPromptOk = await promptAndWait(targetSlow, "[[fork-slow]] 冷启动目标 [[patrol:quiet]]", "冷启动目标");
  if (!slowPromptOk) check("setup: cold-start target output", false);
  const wC = await mkWatch(baseWatch("Cold-start 巡检", targetSlow, owner));
  await triggerPatrol(wC.id);
  const coldRuns = await waitRuns(wC.id, 1);
  const coldD = await waitFor(async () => {
    const d = await watchOf(wC.id);
    return d?.observer?.observerSessionId ? d : null;
  }, 6000);
  const coldRun = (coldD?.runs ?? []).filter((r: any) => r.kind === "patrol")[0];
  const coldObsSid = String(coldD?.observer?.observerSessionId ?? "");
  check("cold-start: first patrol survives a fork slower than the normal look budget",
    Boolean(coldRuns?.length) && coldRun?.error == null && coldRun?.decision !== "fallback"
      && Boolean(coldObsSid) && !String(coldD?.runtimeNote ?? "").includes("degraded")
      && Number(coldRun?.durationMs ?? 0) > 1500 && Number(coldRun?.durationMs ?? 0) < 6000,
    JSON.stringify({ run: coldRun, observer: coldD?.observer ?? null, runtimeNote: coldD?.runtimeNote ?? null }));
  await triggerPatrol(wC.id);
  const warmRuns = await waitRuns(wC.id, 2);
  const warmD = await watchOf(wC.id);
  const warmRun = (warmD?.runs ?? []).filter((r: any) => r.kind === "patrol")[1];
  check("cold-start: warm follow-up reuses the fork within the normal look budget",
    Boolean(warmRuns?.length) && warmRun?.error == null && warmD?.observer?.observerSessionId === coldObsSid
      && observerRows(wC.id).length === 1 && Number(warmRun?.durationMs ?? 0) < 1500,
    JSON.stringify({ run: warmRun, sid: warmD?.observer?.observerSessionId ?? null, same: warmD?.observer?.observerSessionId === coldObsSid }));
  await api(`/api/watches/${wC.id}/stop`, { method: "POST", body: "{}" });

  // No-target patrol: every look uses the fresh observer path (#159). A cold spawn slower than
  // the normal look budget must still succeed under the cold-start allowance and stay active.
  const wFresh = await mkWatch({
    title: "No-target 冷启动巡检", mode: "patrol", targets: [], ownerSessionId: owner,
    patrol: { enabled: true, intervalMs: 600_000, idleBackoffMs: 600_000 },
    wakePolicy: { mode: "never" }, staleAfterMs: 600_000,
  });
  await triggerPatrol(wFresh.id);
  const freshRuns = await waitRuns(wFresh.id, 1);
  const freshDetail = await watchOf(wFresh.id);
  const freshRun = (freshDetail?.runs ?? []).filter((r: any) => r.kind === "patrol")[0];
  check("cold-start: patrol without target gets the cold-start allowance on its fresh observer",
    Boolean(freshRuns?.length) && freshRun?.error == null && freshRun?.decision !== "fallback"
      && !String(freshDetail?.runtimeNote ?? "").includes("degraded")
      && freshDetail?.state === "active"
      && !(freshDetail?.attentions ?? []).some((a: any) => a.fingerprint === "stale")
      && Number(freshRun?.durationMs ?? 0) > 1500 && Number(freshRun?.durationMs ?? 0) < 6000,
    JSON.stringify({ run: freshRun, runtimeNote: freshDetail?.runtimeNote ?? null, state: freshDetail?.state, attentions: freshDetail?.attentions ?? [] }));
  await api(`/api/watches/${wFresh.id}/stop`, { method: "POST", body: "{}" });

  // Fallback: target refuses fork ([[fork-fail]]) → fresh observer path succeeds, no mapping row.
  const target3 = await mkSession("fork-fallback");
  const t3Ok = await promptAndWait(target3, "[[fork-fail]] 回退目标 [[patrol:quiet]]", "回退目标");
  if (!t3Ok) check("setup: fallback target output", false);
  const wF = await mkWatch(baseWatch("Fallback 巡检", target3, owner));
  await triggerPatrol(wF.id);
  const fallbackRuns = await waitRuns(wF.id, 1, (rs) => rs.some((r: any) => r.verdict === "quiet"));
  const fallbackDetail = await waitFor(async () => {
    const d = await watchOf(wF.id);
    return (d?.runs ?? []).some((r: any) => r.kind === "patrol") ? d : null;
  }, 6000);
  check("fallback: fork refusal falls back to a fresh observer without breaking patrol",
    Boolean(fallbackRuns?.length) && fallbackDetail?.observer == null && observerRows(wF.id).length === 0 && /fork .*failed .*falling back to fresh observer/.test(log),
    JSON.stringify({ runs: fallbackRuns?.length, observer: fallbackDetail?.observer ?? null, logHit: /fork .*failed .*falling back to fresh observer/.test(log) }));
  await api(`/api/watches/${wF.id}/stop`, { method: "POST", body: "{}" });

  // Stop releases the fork.
  const wStop = await mkWatch(baseWatch("Stop 巡检", target2, owner));
  await triggerPatrol(wStop.id);
  const stopObs = await waitFor(async () => (await watchOf(wStop.id))?.observer?.observerSessionId ?? null, 6000);
  const stopSid = String(stopObs ?? "");
  await api(`/api/watches/${wStop.id}/stop`, { method: "POST", body: "{}" });
  const stopReleased = await waitReleased(wStop.id, stopSid);
  check("lifecycle: stop closes and purges the observer fork and its metadata", Boolean(stopReleased) && !sessionRow(stopSid), JSON.stringify({ released: stopReleased, sid: stopSid }));

  // Delete releases the fork.
  const wDel = await mkWatch(baseWatch("Delete 巡检", target2, owner));
  await triggerPatrol(wDel.id);
  const delObs = await waitFor(async () => (await watchOf(wDel.id))?.observer?.observerSessionId ?? null, 6000);
  const delSid = String(delObs ?? "");
  const delRes = await api(`/api/watches/${wDel.id}`, { method: "DELETE" });
  const delReleased = await waitReleased(wDel.id, delSid);
  check("lifecycle: watch delete closes and purges the observer fork and its metadata",
    delRes.status === 200 && Boolean(delReleased) && !sessionRow(delSid) && (await watchOf(wDel.id))?.error === "watch not found",
    JSON.stringify({ status: delRes.status, released: delReleased }));

  // Terminal finish releases the fork.
  await api(`/api/watches/${w.id}/finish`, { method: "POST", body: JSON.stringify({ outcome: "done", summary: "fork 收口" }) });
  const finishReleased = await waitReleased(w.id, obsSid3);
  check("lifecycle: terminal finish releases the warm observer fork", Boolean(finishReleased) && !sessionRow(obsSid3) && (await watchOf(w.id)).observer == null, JSON.stringify({ released: finishReleased }));

  // Cross-restart recovery: binding survives restart and keeps the same warm fork.
  const target4 = await mkSession("fork-restart");
  const t4Ok = await promptAndWait(target4, "重启目标 [[patrol:quiet]]", "重启目标");
  if (!t4Ok) check("setup: restart target output", false);
  const wR = await mkWatch(baseWatch("Restart 巡检", target4, owner));
  await triggerPatrol(wR.id);
  const rObs = await waitFor(async () => (await watchOf(wR.id))?.observer?.observerSessionId ?? null, 6000);
  const rSid = String(rObs ?? "");
  const runsBeforeRestart = (await patrolRuns(wR.id)).length;
  await stopServer();
  await startServer();
  const afterRestart = await watchOf(wR.id);
  check("restart: observer mapping survives a server restart",
    afterRestart?.observer?.observerSessionId === rSid && afterRestart?.observer?.forkedFrom === target4 && Number(sessionRow(rSid)?.system) === 1,
    JSON.stringify({ before: rSid, after: afterRestart?.observer?.observerSessionId, system: sessionRow(rSid)?.system }));
  await triggerPatrol(wR.id);
  const runsAfter = await waitRuns(wR.id, runsBeforeRestart + 1);
  const afterPatrol = await watchOf(wR.id);
  const promptsAfter = await observerPrompts(rSid);
  check("restart: patrol resumes on the restored warm fork (no new fork)",
    Boolean(runsAfter) && afterPatrol?.observer?.observerSessionId === rSid && promptsAfter.length >= 2,
    JSON.stringify({ runs: runsAfter?.length, sid: afterPatrol?.observer?.observerSessionId, prompts: promptsAfter.length }));
  await api(`/api/watches/${wR.id}/stop`, { method: "POST", body: "{}" });
} catch (e) {
  fail++;
  console.log(`FAIL  e2e aborted: ${String((e as Error)?.stack ?? e)}`);
} finally {
  await stopServer();
  console.log(`\nproactivity-fork: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

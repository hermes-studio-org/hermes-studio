// v0.61.0 Proactive Watch v2 full-contract e2e.
// Real temp Studio server + mock ACP backend + real WebSocket + real runtime timers.
// Covers the acceptance criteria in tasks/20261219-proactivity/design-proactive-watch-v2.md §4.2:
// runtime sensors/patrol/wake/schedule/dependencies/cron bridge/readonly/CLI + owner wake evidence.
// UI DOM assertions live in proactivity-v2-dom.mjs (real browser, recorded separately).
// Run: npx tsx scripts/qa/proactivity-v2.mts
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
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

const PORT = 18670 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), `proactivity-v2-${PORT}-`));
const data = path.join(root, "data");
const home = path.join(root, "home");
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(home, { recursive: true });
const cronDir = path.join(home, ".hermes", "cron");
fs.mkdirSync(cronDir, { recursive: true });
fs.writeFileSync(path.join(cronDir, "jobs.json"), JSON.stringify({ updated_at: "2026-12-19T00:00:00+08:00", jobs: [
  { id: "job-fail", name: "失败作业", schedule: { kind: "cron", expr: "0 * * * *", display: "0 * * * *" }, state: "scheduled", enabled: true },
  { id: "job-ok", name: "成功作业", schedule: { kind: "cron", expr: "0 * * * *", display: "0 * * * *" }, state: "scheduled", enabled: true },
  { id: "job-term", name: "终结作业", schedule: { kind: "cron", expr: "0 * * * *", display: "0 * * * *" }, state: "scheduled", enabled: true },
  { id: "job-other", name: "未绑定作业", schedule: { kind: "cron", expr: "0 * * * *", display: "0 * * * *" }, state: "scheduled", enabled: true },
] }));
const cronDbPath = path.join(cronDir, "executions.db");
{
  const db = new DatabaseSync(cronDbPath);
  db.exec(`create table executions (id text, job_id text, source text, status text, started_at text,
           finished_at text, scheduled_instant text, error text, delivery_outcome text);
           create table cron_incidents (id text, job_id text, state text, failure_type text,
           first_seen_at text, last_seen_at text, acked_at text, closed_at text, error text);`);
  db.close();
}
const addCronRun = (id: string, jobId: string, status: string, error: string | null, outcome: string | null): void => {
  const db = new DatabaseSync(cronDbPath);
  db.prepare("insert into executions values (?,?,?,?,?,?,?,?,?)").run(id, jobId, "cron", status,
    new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), error, outcome);
  db.close();
};
const addCronIncident = (id: string, jobId: string, failureType: string, error: string): void => {
  const db = new DatabaseSync(cronDbPath);
  db.prepare("insert into cron_incidents values (?,?,?,?,?,?,?,?,?)").run(id, jobId, "open", failureType,
    new Date().toISOString(), new Date().toISOString(), null, null, error);
  db.close();
};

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
    HERMES_STUDIO_SENSOR_APPROVAL_MS: "180",
    HERMES_STUDIO_SENSOR_STUCK_MS: "250",
    HERMES_STUDIO_WAKE_BUSY_DEBOUNCE_MS: "100",
    HERMES_STUDIO_WAKE_READY_MS: "5000",
    HERMES_STUDIO_CRON_BRIDGE_MS: "100",
    HERMES_STUDIO_WATCH_DIGEST_MS: "120",
    HERMES_STUDIO_WATCH_OBSERVER: "1",
    HERMES_STUDIO_WATCH_OBSERVER_BACKEND: "mock",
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
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${log.slice(-1200)}`);
    try { if ((await fetch(`${BASE}/healthz`)).ok) { if (child.exitCode !== null) throw new Error(`server exited after healthz: ${log.slice(-1200)}`); return; } } catch (err) { if (String(err).includes("server exited")) throw err; }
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
  await sleep(220);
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
const waitFor = async <T,>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 6000, step = 70): Promise<T | null> => {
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
const userTexts = async (sid: string): Promise<string[]> => (await messages(sid)).filter((m) => m.kind === "user").map((m) => String(m.payload?.text ?? ""));
const watchOf = async (id: string): Promise<any> => (await api(`/api/watches/${id}`)).body;
const mkWatch = async (body: Record<string, unknown>): Promise<any> => {
  const r = await api("/api/watches", { method: "POST", body: JSON.stringify(body) });
  if (r.status !== 201 && r.status !== 200) throw new Error(`create watch failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.watch;
};
const pendingFor = async (sid: string): Promise<any[]> => {
  const s = await api("/api/sessions");
  return (s.body?.pending ?? []).filter((p: any) => p.sessionId === sid);
};
const closeSession = async (sid: string): Promise<void> => {
  const r = await api(`/api/sessions/${sid}`, { method: "DELETE" });
  if (r.status !== 200) throw new Error(`close ${sid} failed: ${r.status} ${JSON.stringify(r.body)}`);
  await waitFor(async () => !((await api("/api/sessions")).body?.live ?? []).some((x: any) => x.id === sid), 4000);
};
const cli = (args: string[]): any => {
  const env = { ...process.env, HOME: home, HERMES_HOME: path.join(home, ".hermes"), HERMES_STUDIO_DATA: data, HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_ENDPOINT: BASE };
  for (const k of ["STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_TOKEN", "STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_SESSION", "STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_ENDPOINT", "HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE"]) delete (env as any)[k];
  return JSON.parse(execFileSync(process.execPath, ["bin/cli.mjs", ...args], { cwd: REPO, env, encoding: "utf8", timeout: 30_000 }));
};

try {
  await startServer();
  const owner = await mkSession("owner-main");
  const target = await mkSession("target-main");

  // ===== 5. readonly role: reads succeed; every write (incl. cockpit routes) 403 =====
  const roList = await api("/api/watches", {}, readonlyToken());
  const roMsgs = await api(`/api/sessions/${target}/messages`, {}, readonlyToken());
  const roCron = await api("/api/cron", {}, readonlyToken());
  check("5 readonly: GET /api/watches + messages + cron are 200", roList.status === 200 && roMsgs.status === 200 && roCron.status === 200,
    `${roList.status}/${roMsgs.status}/${roCron.status}`);
  const wRow = await mkWatch({ title: "readonly-target", mode: "patrol", targets: [{ id: target, kind: "session" }], ownerSessionId: owner, patrol: false });
  const roShow = await api(`/api/watches/${wRow.id}`, {}, readonlyToken());
  check("5 readonly: GET watch detail is 200", roShow.status === 200 && roShow.body?.id === wRow.id, `status=${roShow.status}`);
  const writeCases: Array<[string, string, RequestInit]> = [
    ["POST /api/watches", "/api/watches", { method: "POST", body: JSON.stringify({ title: "ro-should-fail" }) }],
    ["POST pause", `/api/watches/${wRow.id}/pause`, { method: "POST", body: "{}" }],
    ["POST patrol", `/api/watches/${wRow.id}/patrol`, { method: "POST", body: "{}" }],
    ["POST finish", `/api/watches/${wRow.id}/finish`, { method: "POST", body: JSON.stringify({ outcome: "done", summary: "x" }) }],
    ["POST feedback", "/api/watch-feedback", { method: "POST", body: JSON.stringify({ value: "useful", watchId: wRow.id }) }],
    ["POST /api/cockpit/watches", "/api/cockpit/watches", { method: "POST", body: JSON.stringify({ title: "x", mode: "patrol" }) }],
    ["PATCH /api/cockpit/watches/:id", `/api/cockpit/watches/${wRow.id}`, { method: "PATCH", body: JSON.stringify({ title: "x" }) }],
    ["POST /api/cockpit/watches/:id/pause", `/api/cockpit/watches/${wRow.id}/pause`, { method: "POST", body: "{}" }],
    ["POST /api/sessions", "/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp" }) }],
    ["POST /api/cron action", "/api/cron/job-fail/pause", { method: "POST", body: "{}" }],
  ];
  let all403 = true; const badWrites: string[] = [];
  for (const [name, p, init] of writeCases) {
    const r = await api(p, init, readonlyToken());
    if (r.status !== 403) { all403 = false; badWrites.push(`${name}=${r.status}`); }
  }
  check("5 readonly: ALL writes return 403 (incl. /api/cockpit/* writes)", all403, badWrites.join(", "));
  const hint = await api("/api/watches", {}, readonlyToken());
  check("5 readonly: report is still readable after rejected writes", hint.status === 200);

  // ===== CLI watch create --session / list / show / pause / resume / patrol / finish =====
  const cliCreate = cli(["watch", "create", "--title", "CLI 监督", "--mode", "supervise", "--session", target,
    "--goal", "CLI 目标", "--instruction", "CLI 指令", "--patrol-interval-ms", "4000", "--patrol-idle-backoff-ms", "8000", "--json", "{}"]);
  const cw = cliCreate.data?.watch;
  check("CLI: watch create --session works through /api/cockpit/watches (operator: --session is target only, no synthetic owner)",
    cliCreate.success === true && cw?.ownerSessionId == null && cw?.mode === "supervise"
      && (cw?.targets ?? []).some((t: any) => t.id === target),
    JSON.stringify(cliCreate.meta ?? cliCreate).slice(0, 200));
  check("CLI: created supervise watch has sensor binding + nextRunAt", cw?.sensorBound === true && typeof cw?.nextRunAt === "number" && (cw?.targets ?? []).some((t: any) => t.id === target), JSON.stringify({ sb: cw?.sensorBound, nr: cw?.nextRunAt }));
  const cliShow = cli(["watch", "show", cw.id]);
  check("CLI: watch show returns the same row", cliShow.success === true && cliShow.data?.id === cw.id && cliShow.data?.goal === "CLI 目标");
  const cliPause = cli(["watch", "pause", cw.id]);
  const cliResume = cli(["watch", "resume", cw.id]);
  check("CLI: watch pause/resume change state", cliPause.data?.state === "paused" && cliResume.data?.state === "active");
  const cliPatrol = cli(["watch", "patrol", cw.id]);
  check("CLI: watch patrol acks", cliPatrol.success === true && cliPatrol.data?.ok === true);
  const cliFinish = cli(["watch", "finish", cw.id, "--outcome", "done", "--summary", "CLI 收口"]);
  check("CLI: watch finish → done with summary", cliFinish.data?.state === "done" && cliFinish.data?.summary === "CLI 收口");
  const cliList = cli(["watch", "list"]);
  check("CLI: watch list includes finished watch", Array.isArray(cliList.data?.watches) && cliList.data.watches.some((w: any) => w.id === cw.id));

  // ===== 6. self-driven sensor: no external /events; turn completion → terminal/done =====
  const w6 = await mkWatch({ title: "自检监督", mode: "supervise", targets: [{ id: target, kind: "session" }], ownerSessionId: owner,
    wakePolicy: { mode: "never" }, patrol: false, sensor: { settleMs: 80 } });
  await promptSession(target, "完成自检任务");
  const w6done = await waitFor(async () => { const w = await watchOf(w6.id); return w?.state === "done" ? w : null; }, 6000);
  const w6runs = w6done?.runs ?? [];
  const termRuns = w6runs.filter((r: any) => r.kind === "sensor" && r.verdict === "terminal");
  check("6 self-check: supervise session turn-end auto drives watch to done (no /events)", Boolean(w6done) && termRuns.length === 1, `state=${w6done?.state} runs=${w6runs.length}`);
  check("6 self-check: run has runKey + evidence + terminal event", typeof termRuns[0]?.runKey === "string" && /settled after/.test(String(termRuns[0]?.evidence)) && (w6done?.events ?? []).some((e: any) => e.kind === "terminal"),
    String(termRuns[0]?.evidence));
  await promptSession(target, "第二轮迟到的回调");
  await sleep(500);
  const w6after = await watchOf(w6.id);
  check("6 self-check: duplicate/late turn callback is idempotent (still 1 terminal run, done)",
    w6after.state === "done" && (w6after.runs ?? []).filter((r: any) => r.kind === "sensor" && r.verdict === "terminal").length === 1);

  // ===== 7. failure/stuck/approval sensors + resolve =====
  const tErr = await mkSession("target-error");
  const wErr = await mkWatch({ title: "出错监督", mode: "supervise", targets: [{ id: tErr, kind: "session" }], ownerSessionId: owner,
    wakePolicy: { mode: "never" }, patrol: false, sensor: { settleMs: 80 } });
  await promptSession(tErr, "[sink] 触发崩溃 xxxxxxxxxxxxxxxxxxxxx");
  const wErrAttn = await waitFor(async () => { const w = await watchOf(wErr.id); return (w?.attentions ?? []).find((a: any) => String(a.fingerprint).startsWith("session-error")) ? w : null; }, 6000);
  check("7 error: session crash auto-records attention with evidence (no /events)", Boolean(wErrAttn) && (wErrAttn?.runs ?? []).some((r: any) => /session error/.test(String(r.summary))),
    JSON.stringify({ att: (wErrAttn?.attentions ?? []).map((a: any) => a.fingerprint), state: (await watchOf(wErr.id)).state, runs: (await watchOf(wErr.id)).runs }));

  const tAppr = await mkSession("target-approval");
  const wAppr = await mkWatch({ title: "审批监督", mode: "supervise", targets: [{ id: tAppr, kind: "session" }], ownerSessionId: owner,
    wakePolicy: { mode: "never" }, patrol: false, sensor: { approvalAfterMs: 180, settleMs: 80 } });
  await promptSession(tAppr, "[tool] 写文件");
  const pend = await waitFor(async () => { const p = await pendingFor(tAppr); return p.length ? p : null; }, 5000);
  const reqId = pend?.[0]?.requestId;
  const wApprAttn = await waitFor(async () => { const w = await watchOf(wAppr.id); return (w?.attentions ?? []).find((a: any) => a.fingerprint === `approval:${reqId}`) ? w : null; }, 5000);
  check("7 approval: pending approval older than threshold auto-records attention", Boolean(wApprAttn), `req=${reqId}`);
  if (reqId) await api(`/api/sessions/${tAppr}/permission`, { method: "POST", body: JSON.stringify({ requestId: reqId, decision: { outcome: "selected", optionId: "allow" } }) });
  const wApprResolved = await waitFor(async () => { const w = await watchOf(wAppr.id); return (w?.runs ?? []).some((r: any) => r.decision === "resolved" && /approval/.test(String(r.summary))) ? w : null; }, 4000);
  check("7 approval: resolving the request auto-resolves the attention", Boolean(wApprResolved) && (wApprResolved?.events ?? []).some((e: any) => /已解决/.test(String(e.summary ?? ""))),
    JSON.stringify({ state: wApprResolved?.state, runs: (wApprResolved?.runs ?? []).map((r: any) => `${r.verdict}:${r.decision}:${r.summary}`) }));

  const tStuck = await mkSession("target-stuck");
  const wStuck = await mkWatch({ title: "卡住监督", mode: "supervise", targets: [{ id: tStuck, kind: "session" }], ownerSessionId: owner,
    wakePolicy: { mode: "never" }, patrol: false, sensor: { stuckAfterMs: 120, settleMs: 80 } });
  await promptSession(tStuck, "[hold:900] 卡住");
  const wStuckAttn = await waitFor(async () => { const w = await watchOf(wStuck.id); return (w?.attentions ?? []).find((a: any) => a.fingerprint === "stuck") ? w : null; }, 5000);
  check("7 stuck: busy session silent beyond threshold auto-records attention", Boolean(wStuckAttn), JSON.stringify((wStuckAttn?.attentions ?? []).map((a: any) => a.summary)));

  const tCalm = await mkSession("target-calm");
  const wCalm = await mkWatch({ title: "正常监督", mode: "supervise", targets: [{ id: tCalm, kind: "session" }], ownerSessionId: owner,
    wakePolicy: { mode: "never" }, patrol: false, sensor: { stuckAfterMs: 5000, approvalAfterMs: 5000 } });
  await promptSession(tCalm, "[slow] 正常持续输出");
  await sleep(300);
  const wCalmNow = await watchOf(wCalm.id);
  check("7 false-positive: healthy low-latency session produces no attention", (wCalmNow.attentions ?? []).length === 0, JSON.stringify(wCalmNow.attentions));

  // ===== 8. patrol: quiet / progress / attention / invalid / forbidden + pause/stop lifecycle =====
  const tPatrol = await mkSession("target-patrol");
  await promptSession(tPatrol, "先写个标记 [[patrol:quiet]]");
  await waitFor(async () => (await messages(tPatrol)).some((m) => m.kind === "agent"), 5000);
  const wP = await mkWatch({ title: "巡检监督", mode: "patrol", targets: [{ id: tPatrol, kind: "session" }], ownerSessionId: owner,
    patrol: { enabled: true, intervalMs: 500, idleBackoffMs: 1200 }, wakePolicy: { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 } });
  const pQuiet = await waitFor(async () => { const w = await watchOf(wP.id); const runs = (w.runs ?? []).filter((r: any) => r.kind === "patrol"); return runs.length >= 2 ? w : null; }, 7000);
  const quietRuns = (pQuiet?.runs ?? []).filter((r: any) => r.kind === "patrol");
  check("8 patrol: quiet verdict runs on interval, zero wake, zero attention, zero notes", Boolean(pQuiet) && quietRuns.length >= 2 && (pQuiet.wakeAttempts ?? []).length === 0 && (pQuiet.attentions ?? []).length === 0 && (pQuiet.events ?? []).length === 0,
    `runs=${quietRuns.map((r: any) => r.verdict).join(",")} wakes=${pQuiet?.wakeAttempts?.length}`);
  check("8 patrol: run evidence carries sensor evidence JSON (messages/status/approvals/background)",
    /recentMessages/.test(String(quietRuns[0]?.evidence)) && /"sessions"/.test(String(quietRuns[0]?.evidence)) && /recentRuns/.test(String(quietRuns[0]?.evidence)));
  const backedOff = await waitFor(async () => {
    const w = await watchOf(wP.id);
    const runs = (w.runs ?? []).filter((r: any) => r.kind === "patrol");
    const lastAt = runs.at(-1)?.at ?? 0;
    return (w.noChangeChecks ?? 0) >= 2 && w.nextRunAt != null && lastAt > 0 ? w : null;
  }, 5000);
  check("8 patrol: idle backoff grows next interval",
    Boolean(backedOff) && (backedOff!.nextRunAt - ((backedOff!.runs ?? []).filter((r: any) => r.kind === "patrol").at(-1)?.at ?? 0)) > 500,
    `next=${backedOff?.nextRunAt} last=${(backedOff?.runs ?? []).filter((r: any) => r.kind === "patrol").at(-1)?.at} sym=${backedOff?.noChangeChecks}`);

  await promptSession(tPatrol, "出现进展 [[patrol:progress:核心模块已完成]]");
  const pProg = await waitFor(async () => { const w = await watchOf(wP.id); return (w.runs ?? []).some((r: any) => r.kind === "patrol" && r.verdict === "progress") ? w : null; }, 6000);
  check("8 patrol: progress verdict enters digest/panel but does NOT wake owner",
    Boolean(pProg) && (pProg.wakeAttempts ?? []).length === 0 && (pProg.events ?? []).some((e: any) => e.kind === "progress"), `wakes=${pProg?.wakeAttempts?.length}`);

  await promptSession(tPatrol, "需要确认 [[patrol:attention:需要确认方案]]");
  const pAttn = await waitFor(async () => { const w = await watchOf(wP.id); return (w.attentions ?? []).find((a: any) => /需要确认方案/.test(a.summary)) ? w : null; }, 7000);
  const pAttnWake = pAttn ? await waitFor(async () => { const w = await watchOf(wP.id); return (w.wakeAttempts ?? []).find((a: any) => a.delivered) ? w : null; }, 6000) : null;
  check("8 patrol: attention verdict routes through WatchService → owner wake with evidence",
    Boolean(pAttnWake) && (pAttnWake?.wakeAttempts ?? []).some((a: any) => a.delivered) && (await userTexts(owner)).some((t) => t.includes("系统关注回推") && t.includes(wP.id) && t.includes("需要确认方案")),
    JSON.stringify({ attn: pAttn?.attentions, wake: pAttnWake?.wakeAttempts, runs: (await watchOf(wP.id)).runs?.slice(-4), next: (await watchOf(wP.id)).nextRunAt, observer: (await api("/api/observer-state")).body?.paused, looks: (await api("/api/observer-state")).body?.looks?.slice(0, 3) }));
  const obsState = (await api("/api/observer-state")).body;
  check("8 patrol: observer look recorded with verdict summary budget",
    (obsState?.looks ?? []).some((l: any) => l.watchId === wP.id && l.verdict === "attention" && l.summary === "需要确认方案" && l.budgetUsed === 1 && /with-read-hint/.test(String(l.reason))),
    JSON.stringify((obsState?.looks ?? []).filter((l: any) => l.watchId === wP.id).slice(-2)));
  const roTokenFile = path.join(data, "watch-patrol", "readonly.token");
  check("5/8 readonly: patrol observer uses readonly token hint and token file exists", /with-read-hint/.test(String((obsState?.looks ?? []).find((l: any) => l.watchId === wP.id && l.verdict === "attention")?.reason)) && fs.existsSync(roTokenFile) && fs.readFileSync(roTokenFile, "utf8").trim().length > 10);
  // v0.62.0 incremental evidence: a warm fork sees only new messages, so repeating the same
  // evidence no longer yields repeated raised verdicts. Drive three REAL raised looks with fresh
  // target output to exercise the anti-spam budget.
  await waitFor(async () => ((await messages(tPatrol)).filter((m: any) => m.kind === "turn-usage").length >= 3 ? true : null), 5000);
  let usageRows = (await messages(tPatrol)).filter((m: any) => m.kind === "turn-usage").length;
  for (const label of ["需要确认方案-2", "需要确认方案-3"]) {
    await promptSession(tPatrol, `再次确认 ${label} [[patrol:attention:${label}]]`);
    const answered = await waitFor(async () => {
      const ms = await messages(tPatrol);
      return ms.filter((m: any) => m.kind === "turn-usage").length > usageRows
        && ms.some((m: any) => m.kind === "agent" && JSON.stringify(m.payload).includes(label))
        ? ms : null;
    }, 5000);
    if (!answered) break;
    usageRows += 1;
    const seen = await waitFor(async () => {
      const w = await watchOf(wP.id);
      return (w.attentions ?? []).some((a: any) => String(a.summary).includes(label)) ? w : null;
    }, 8000);
    if (!seen) break;
  }
  const autoPaused = await waitFor(async () => { const s = (await api("/api/observer-state")).body; return s?.paused ? s : null; }, 8000);
  check("8 observer: auto-pauses after 3 raised items without feedback (anti-spam budget)",
    Boolean(autoPaused) && /连续 3/.test(String(autoPaused?.pausedReason)), JSON.stringify({ paused: autoPaused?.paused, reason: autoPaused?.pausedReason }));
  await api("/api/watches/" + wP.id + "/pause", { method: "POST", body: "{}" });
  await api("/api/observer", { method: "POST", body: JSON.stringify({ resume: true }) });
  const resumedObs = (await api("/api/observer-state")).body;
  check("8 observer: resume clears paused state", resumedObs?.paused === false);

  // invalid JSON + forbidden action → deterministic fallback + observer_error + no side effect
  const tBad = await mkSession("target-bad");
  await promptSession(tBad, "坏观测 [[patrol:invalid-json]]");
  await waitFor(async () => (await messages(tBad)).some((m) => m.kind === "agent"), 5000);
  const wBad = await mkWatch({ title: "坏JSON监督", mode: "patrol", targets: [{ id: tBad, kind: "session" }], ownerSessionId: owner,
    patrol: { enabled: true, intervalMs: 2000, idleBackoffMs: 2000 }, wakePolicy: { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 } });
  const badRun = await waitFor(async () => { const w = await watchOf(wBad.id); return (w.runs ?? []).find((r: any) => r.kind === "patrol") ? w : null; }, 6000);
  check("8 patrol invalid JSON: observer_error recorded + fallback quiet (no wake)",
    Boolean(badRun) && (badRun.runs ?? []).some((r: any) => r.kind === "patrol" && /observer_error/.test(String(r.error)) && r.verdict === "quiet") && (badRun.wakeAttempts ?? []).length === 0,
    JSON.stringify({ runs: (await watchOf(wBad.id)).runs, state: (await watchOf(wBad.id)).state, next: (await watchOf(wBad.id)).nextRunAt, live: (await watchOf(wBad.id)).runtimeNote, wakes: (await watchOf(wBad.id)).wakeAttempts }));

  const tForb = await mkSession("target-forbidden");
  const wForb = await mkWatch({ title: "越权监督", mode: "patrol", targets: [{ id: tForb, kind: "session" }], ownerSessionId: owner,
    patrol: { enabled: true, intervalMs: 60_000, idleBackoffMs: 60_000 }, wakePolicy: { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 } });
  await promptSession(tForb, "越权 [[patrol:forbidden]]");
  const gotForb = await waitFor(async () => (await messages(tForb)).some((m) => m.kind === "agent" && JSON.stringify(m.payload ?? {}).includes("越权")), 8000);
  if (!gotForb) throw new Error(`forbidden target never replied: ${JSON.stringify(await messages(tForb)).slice(0, 500)}`);
  await sleep(150);
  await api(`/api/watches/${wForb.id}/patrol`, { method: "POST", body: "{}" });
  const forbRun = await waitFor(async () => { const w = await watchOf(wForb.id); return (w.runs ?? []).some((r: any) => /disallowed action blocked/.test(String(r.error))) ? w : null; }, 6000);
  check("8 patrol forbidden action: blocked + observer_error + no attention/wake side effect",
    Boolean(forbRun) && (forbRun.attentions ?? []).length === 0 && (forbRun.wakeAttempts ?? []).length === 0,
    JSON.stringify({ runs: (await watchOf(wForb.id)).runs?.map((r: any) => `${r.verdict}:${r.error}`), att: (await watchOf(wForb.id)).attentions }));
  await api(`/api/watches/${wForb.id}/stop`, { method: "POST", body: "{}" });
  await api(`/api/watches/${wBad.id}/stop`, { method: "POST", body: "{}" });

  // pause / resume / immediate patrol / stop
  const tLife = await mkSession("target-lifecycle");
  await promptSession(tLife, "生命周期 [[patrol:quiet]]");
  await waitFor(async () => (await messages(tLife)).some((m) => m.kind === "agent"), 5000);
  const wLife = await mkWatch({ title: "生命周期监督", mode: "patrol", targets: [{ id: tLife, kind: "session" }], ownerSessionId: owner,
    patrol: { enabled: true, intervalMs: 3000, idleBackoffMs: 3000 }, wakePolicy: { mode: "never" } });
  await waitFor(async () => (await watchOf(wLife.id)).runs?.length > 0, 5000);
  await api(`/api/watches/${wLife.id}/pause`, { method: "POST", body: "{}" });
  const pausedAt = await watchOf(wLife.id);
  const runsBeforePause = (pausedAt.runs ?? []).length;
  await sleep(450);
  const afterPause = await watchOf(wLife.id);
  check("3 pause: state paused, nextRunAt cleared, no new patrol runs while paused",
    pausedAt.state === "paused" && pausedAt.nextRunAt == null && (afterPause.runs ?? []).length === runsBeforePause, `runs ${runsBeforePause}->${afterPause.runs?.length}`);
  const resumed = await api(`/api/watches/${wLife.id}/resume`, { method: "POST", body: "{}" });
  const immediate = await api(`/api/watches/${wLife.id}/patrol`, { method: "POST", body: "{}" });
  const afterPatrol = await waitFor(async () => { const w = await watchOf(wLife.id); return (w.runs ?? []).filter((r: any) => r.kind === "patrol").length > runsBeforePause ? w : null; }, 5000);
  check("3 resume + patrol now: state active, immediate patrol adds a run", resumed.body?.state === "active" && immediate.body?.ok === true && Boolean(afterPatrol),
    JSON.stringify(immediate.body));
  await api(`/api/watches/${wLife.id}/stop`, { method: "POST", body: "{}" });
  const stoppedAt = await watchOf(wLife.id);
  const stopRuns = (stoppedAt.runs ?? []).length;
  await sleep(400);
  const afterStop = await watchOf(wLife.id);
  check("3 stop: state stopped, nextRunAt null, no future runs", stoppedAt.state === "stopped" && stoppedAt.nextRunAt == null && (afterStop.runs ?? []).length === stopRuns);

  // ===== 9. scheduled watch: onceAt wake, stop/pause before due, restart persistence + missed run =====
  const emitEv = async (id: string, body: Record<string, unknown>): Promise<any> =>
    (await api(`/api/watches/${id}/events`, { method: "POST", body: JSON.stringify(body) })).body;
  const finishW = async (id: string, outcome: string, summary: string): Promise<any> =>
    (await api(`/api/watches/${id}/finish`, { method: "POST", body: JSON.stringify({ outcome, summary }) })).body;

  const ownerSched = await mkSession("owner-scheduled");
  const wSched = await mkWatch({ title: "三点看上游", mode: "scheduled", ownerSessionId: ownerSched,
    schedule: { onceAt: Date.now() + 700 }, instruction: "检查上游 Release 并回报", level: "off", wakePolicy: { mode: "never" } });
  const schedFired = await waitFor(async () => { const w = await watchOf(wSched.id); return (w.wakeAttempts ?? []).some((a: any) => a.delivered) ? w : null; }, 8000);
  check("9 scheduled: onceAt fires exactly one owner wake with watchId + instruction + finish guidance",
    Boolean(schedFired) && (schedFired?.runs ?? []).filter((r: any) => r.kind === "schedule").length === 1 &&
    (await userTexts(ownerSched)).some((t) => t.includes(wSched.id) && t.includes("检查上游 Release") && t.includes("watch finish") && t.includes("定时关注")),
    JSON.stringify({ runs: schedFired?.runs?.map((r: any) => `${r.kind}:${r.decision}`), wakes: schedFired?.wakeAttempts?.length }));
  check("9 scheduled: explicit scheduled agent wake happens even at level=off / wakePolicy.mode=never", Boolean(schedFired) && schedFired?.level === "off");
  await sleep(700);
  const schedAfter = await watchOf(wSched.id);
  check("9 scheduled: onceAt does not fire twice", (schedAfter.runs ?? []).filter((r: any) => r.kind === "schedule").length === 1 && (schedAfter.wakeAttempts ?? []).filter((a: any) => a.delivered).length === 1);

  const ownerStop = await mkSession("owner-sched-stop");
  const wStopBefore = await mkWatch({ title: "到期前停止", mode: "scheduled", ownerSessionId: ownerStop,
    schedule: { onceAt: Date.now() + 600 }, instruction: "不要唤醒", wakePolicy: { mode: "never" } });
  await api(`/api/watches/${wStopBefore.id}/stop`, { method: "POST", body: "{}" });
  const ownerPause = await mkSession("owner-sched-pause");
  const wPauseBefore = await mkWatch({ title: "到期前暂停", mode: "scheduled", ownerSessionId: ownerPause,
    schedule: { onceAt: Date.now() + 600 }, instruction: "不要唤醒", wakePolicy: { mode: "never" } });
  await api(`/api/watches/${wPauseBefore.id}/pause`, { method: "POST", body: "{}" });
  await sleep(900);
  const stopW = await watchOf(wStopBefore.id), pauseW = await watchOf(wPauseBefore.id);
  check("9 scheduled: stop/pause before due prevents any wake/run",
    stopW.state === "stopped" && pauseW.state === "paused" && (stopW.runs ?? []).length === 0 && (pauseW.runs ?? []).length === 0 &&
    (stopW.wakeAttempts ?? []).length === 0 && (pauseW.wakeAttempts ?? []).length === 0 && (await userTexts(ownerStop)).length === 0 && (await userTexts(ownerPause)).length === 0);

  const ownerCold = await mkSession("owner-cold");
  const wRestart = await mkWatch({ title: "重启恢复定时", mode: "scheduled", ownerSessionId: ownerCold,
    schedule: { onceAt: Date.now() + 1500 }, instruction: "检查上游 Release", wakePolicy: { mode: "never" } });
  await stopServer();
  await sleep(1900);
  await startServer();
  const restartFired = await waitFor(async () => { const w = await watchOf(wRestart.id); return (w.wakeAttempts ?? []).some((a: any) => a.delivered) ? w : null; }, 10000);
  const coldWoken = (restartFired?.wakeAttempts ?? []).some((a: any) => a.delivered && a.woken === true);
  check("9 restart: due schedule missed while down fires exactly once after restart (cold owner woken)",
    Boolean(restartFired) && coldWoken && (restartFired?.runs ?? []).filter((r: any) => r.kind === "schedule").length === 1 &&
    (await userTexts(ownerCold)).some((t) => t.includes(wRestart.id) && t.includes("检查上游 Release")),
    JSON.stringify({ attempts: restartFired?.wakeAttempts, runs: restartFired?.runs?.map((r: any) => `${r.kind}:${r.decision}`) }));
  await sleep(900);
  const restartAfter = await watchOf(wRestart.id);
  check("9 restart: no duplicate wake/schedule after recovery",
    (restartAfter.runs ?? []).filter((r: any) => r.kind === "schedule").length === 1 && (restartAfter.wakeAttempts ?? []).filter((a: any) => a.delivered).length === 1);

  // ===== 10. cron bridge: readRuns/readIncidents → attention / progress|terminal / de-dup =====
  const beCron = await api("/api/backends", { method: "POST", body: JSON.stringify({ id: "hermes-test", kind: "hermes", label: "Hermes Test", home: path.join(home, ".hermes"), cmd: "hermes" }) });
  if (beCron.status !== 201) throw new Error(`create hermes backend failed: ${beCron.status} ${JSON.stringify(beCron.body)}`);
  const ownerCron = await mkSession("owner-cron");
  const wCronFail = await mkWatch({ title: "cron失败桥", mode: "patrol", targets: [{ id: "job-fail", kind: "cron" }], ownerSessionId: ownerCron,
    patrol: { enabled: false }, wakePolicy: { mode: "never" } });
  const wCronTerm = await mkWatch({ title: "cron终结桥", mode: "patrol", targets: [{ id: "job-ok", kind: "cron" }], ownerSessionId: ownerCron,
    patrol: { enabled: false }, sensor: { cronOnSuccess: "terminal" }, wakePolicy: { mode: "never" } });
  addCronRun("e-fail-1", "job-fail", "failed", "boom", null);
  const cronFail = await waitFor(async () => { const w = await watchOf(wCronFail.id); return (w.attentions ?? []).find((a: any) => String(a.fingerprint).startsWith("cron-fail:job-fail")) ? w : null; }, 6000);
  check("10 cron bridge: failed run auto-records attention (no /events)", Boolean(cronFail) && (cronFail?.attentions ?? []).some((a: any) => /执行失败/.test(String(a.summary))),
    JSON.stringify(cronFail?.attentions));
  addCronRun("e-ok-1", "job-fail", "success", null, "ok output");
  const cronOk = await waitFor(async () => { const w = await watchOf(wCronFail.id); return (w.events ?? []).some((e: any) => e.kind === "progress" && /ok output/.test(String(e.summary))) ? w : null; }, 6000);
  check("10 cron bridge: success resolves cron-fail attention + emits progress", Boolean(cronOk) && !(cronOk?.attentions ?? []).some((a: any) => String(a.fingerprint).startsWith("cron-fail:job-fail")),
    JSON.stringify({ events: cronOk?.events?.map((e: any) => `${e.kind}:${e.summary}`), att: cronOk?.attentions }));

  addCronRun("e-term-1", "job-ok", "success", null, "delivered");
  const cronTerm = await waitFor(async () => { const w = await watchOf(wCronTerm.id); return w?.state === "done" ? w : null; }, 6000);
  check("10 cron bridge: cronOnSuccess=terminal drives watch done + terminal event", Boolean(cronTerm) && (cronTerm?.events ?? []).some((e: any) => e.kind === "terminal"),
    `state=${cronTerm?.state}`);

  addCronIncident("inc-1", "job-fail", "timeout", "job timed out");
  const cronInc = await waitFor(async () => { const w = await watchOf(wCronFail.id); return (w.attentions ?? []).find((a: any) => a.fingerprint === "cron-inc:job-fail:inc-1") ? w : null; }, 6000);
  check("10 cron bridge: open incident auto-records attention", Boolean(cronInc) && (cronInc?.attentions ?? []).some((a: any) => /job timed out/.test(String(a.summary))),
    JSON.stringify(cronInc?.attentions));

  addCronRun("e-unbound-1", "job-other", "failed", "noise", null);
  await sleep(500);
  const allW = ((await api("/api/watches")).body?.watches ?? []);
  const unboundHit = allW.some((w: any) => (w.attentions ?? []).some((a: any) => String(a.fingerprint).includes("job-other")) || (w.targets ?? []).some((t: any) => t.id === "job-other"));
  check("10 cron bridge: unbound job produces no watch events", !unboundHit);
  const progressBefore = (await watchOf(wCronFail.id)).events.filter((e: any) => e.kind === "progress").length;
  await sleep(400);
  const progressAfter = (await watchOf(wCronFail.id)).events.filter((e: any) => e.kind === "progress").length;
  check("10 cron bridge: repeated sync dedupes (no duplicate progress event)", progressBefore === progressAfter && progressBefore === 1, `${progressBefore}->${progressAfter}`);

  // ===== 16. dependencies: waiting -> active, blocked failure, continueOnFailure, cycle =====
  const ownerDep = await mkSession("owner-dep");
  const tDep = await mkSession("target-dep");
  const wA = await mkWatch({ title: "前置A", mode: "patrol", targets: [{ id: tDep, kind: "session" }], ownerSessionId: ownerDep, patrol: { enabled: false }, wakePolicy: { mode: "never" } });
  const wC = await mkWatch({ title: "后置C", mode: "patrol", targets: [{ id: tDep, kind: "session" }], ownerSessionId: ownerDep,
    patrol: { enabled: true, intervalMs: 60_000, idleBackoffMs: 60_000 }, dependsOn: [wA.id], wakePolicy: { mode: "never" } });
  check("16 dependsOn: dependent watch starts waiting with no schedule/patrol", wC.state === "waiting" && wC.nextRunAt == null && (wC.runs ?? []).length === 0, `state=${wC.state} next=${wC.nextRunAt}`);
  await sleep(250);
  const stillWait = await watchOf(wC.id);
  check("16 dependsOn: waiting watch does not run patrol/wake", stillWait.state === "waiting" && (stillWait.runs ?? []).length === 0 && (stillWait.wakeAttempts ?? []).length === 0);
  await finishW(wA.id, "closed_no_change", "A 确认无变化");
  const cActive = await waitFor(async () => { const w = await watchOf(wC.id); return w.state === "active" ? w : null; }, 4000);
  check("16 dependsOn: satisfied dependency auto-activates dependent with its schedule",
    Boolean(cActive) && cActive?.nextRunAt != null && (cActive?.runs ?? []).some((r: any) => r.decision === "dependency-satisfied"),
    JSON.stringify({ state: cActive?.state, next: cActive?.nextRunAt, runs: cActive?.runs?.map((r: any) => r.decision) }));
  await api(`/api/watches/${wC.id}/stop`, { method: "POST", body: "{}" });

  const wA2 = await mkWatch({ title: "前置A2", mode: "patrol", targets: [{ id: tDep, kind: "session" }], ownerSessionId: ownerDep, patrol: { enabled: false }, wakePolicy: { mode: "never" } });
  const wC2 = await mkWatch({ title: "后置C2", mode: "patrol", targets: [{ id: tDep, kind: "session" }], ownerSessionId: ownerDep, patrol: { enabled: false }, dependsOn: [wA2.id], wakePolicy: { mode: "never" } });
  await finishW(wA2.id, "failed", "A2 失败");
  const c2Blocked = await waitFor(async () => { const w = await watchOf(wC2.id); return w.state === "paused" && (w.attentions ?? []).some((a: any) => a.fingerprint === "dependency_blocked") ? w : null; }, 4000);
  check("16 dependsOn: failed dependency pauses dependent + owner attention", Boolean(c2Blocked), JSON.stringify({ state: (await watchOf(wC2.id)).state, att: (await watchOf(wC2.id)).attentions }));
  const patchContinue = await api(`/api/watches/${wC2.id}`, { method: "PATCH", body: JSON.stringify({ continueOnFailure: true }) });
  await api(`/api/watches/${wC2.id}/resume`, { method: "POST", body: "{}" });
  const c2Resumed = await watchOf(wC2.id);
  check("16 dependsOn: operator can choose continue (PATCH continueOnFailure + resume)", patchContinue.status === 200 && c2Resumed.state === "active", `state=${c2Resumed.state}`);
  await api(`/api/watches/${wC2.id}/stop`, { method: "POST", body: "{}" });

  const wA3 = await mkWatch({ title: "前置A3", mode: "patrol", targets: [{ id: tDep, kind: "session" }], ownerSessionId: ownerDep, patrol: { enabled: false }, wakePolicy: { mode: "never" } });
  const wC3 = await mkWatch({ title: "后置C3", mode: "patrol", targets: [{ id: tDep, kind: "session" }], ownerSessionId: ownerDep, patrol: { enabled: false }, dependsOn: [wA3.id], continueOnFailure: true, wakePolicy: { mode: "never" } });
  await finishW(wA3.id, "failed", "A3 失败");
  const c3 = await waitFor(async () => { const w = await watchOf(wC3.id); return w.state === "active" ? w : null; }, 4000);
  check("16 dependsOn: continueOnFailure activates dependent even when dependency failed",
    Boolean(c3) && (c3?.runs ?? []).some((r: any) => r.decision === "continue-on-failure"));
  await api(`/api/watches/${wC3.id}/stop`, { method: "POST", body: "{}" });

  const wA4 = await mkWatch({ title: "环A", mode: "patrol", targets: [{ id: tDep, kind: "session" }], ownerSessionId: ownerDep, patrol: { enabled: false }, wakePolicy: { mode: "never" } });
  const wB4 = await mkWatch({ title: "环B", mode: "patrol", targets: [{ id: tDep, kind: "session" }], ownerSessionId: ownerDep, patrol: { enabled: false }, dependsOn: [wA4.id], wakePolicy: { mode: "never" } });
  const cyc = await api(`/api/watches/${wA4.id}`, { method: "PATCH", body: JSON.stringify({ dependsOn: [wB4.id] }) });
  check("16 dependsOn: dependency cycle rejected 400", cyc.status === 400, `status=${cyc.status} ${JSON.stringify(cyc.body).slice(0, 120)}`);

  // ===== 17. deadline terminal + late events no-op =====
  const wDead = await mkWatch({ title: "截止时间", mode: "patrol", targets: [{ id: tDep, kind: "session" }], ownerSessionId: ownerDep, patrol: { enabled: false }, deadline: Date.now() + 350, wakePolicy: { mode: "never" } });
  const dead = await waitFor(async () => { const w = await watchOf(wDead.id); return w.state === "failed" ? w : null; }, 4000);
  check("17 deadline: reaching deadline finishes failed + cancels schedule/wake", Boolean(dead) && /截止时间/.test(String(dead?.summary)) && dead?.nextRunAt == null && (dead?.wakeAttempts ?? []).length === 0,
    JSON.stringify({ state: dead?.state, summary: dead?.summary }));
  const late = await emitEv(wDead.id, { kind: "attention", fingerprint: "late-1", summary: "迟到事件" });
  await sleep(300);
  const deadAfter = await watchOf(wDead.id);
  check("17 terminal: late event is no-op (no new attention/wake/state change)", deadAfter.state === "failed" && (deadAfter.attentions ?? []).length === 0 && (deadAfter.wakeAttempts ?? []).length === 0 && (late?.ignored === true || late?.event == null || late?.event?.ignored === true),
    JSON.stringify({ late, att: deadAfter.attentions }));

  // ===== 11/12/13 wake owner: busy queue, merge window, cooldown, budgets, wake_failed =====
  const wakeWatch = (title: string, owner: string, wakePolicy: Record<string, unknown>): Promise<any> =>
    mkWatch({ title, mode: "patrol", targets: [{ id: tDep, kind: "session" }], ownerSessionId: owner, patrol: { enabled: false }, wakePolicy });
  const ownerB = await mkSession("owner-busy");
  await promptSession(ownerB, "[hold:1500] 占用中");
  const wBusy = await wakeWatch("忙碌排队", ownerB, { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 });
  const beforeBusyTexts = (await userTexts(ownerB)).length;
  await emitEv(wBusy.id, { kind: "attention", fingerprint: "busy-1", summary: "等 owner 空闲再唤醒", urgency: "now" });
  await sleep(450);
  const busyMid = await watchOf(wBusy.id);
  check("12 busy: attention does not steer/interrupt busy owner (no new turn, wake pending)",
    (await userTexts(ownerB)).length === beforeBusyTexts && !(busyMid.wakeAttempts ?? []).some((a: any) => a.delivered) && (busyMid.attentions ?? []).some((a: any) => a.fingerprint === "busy-1"),
    JSON.stringify({ texts: (await userTexts(ownerB)).length, attempts: busyMid.wakeAttempts }));
  const busyDelivered = await waitFor(async () => { const w = await watchOf(wBusy.id); return (w.wakeAttempts ?? []).some((a: any) => a.delivered) ? w : null; }, 8000);
  const textsAfterBusy = await userTexts(ownerB);
  check("12 busy: wake delivered exactly once after owner finishes turn",
    Boolean(busyDelivered) && textsAfterBusy.length === beforeBusyTexts + 1 && textsAfterBusy.at(-1)!.includes(wBusy.id) && textsAfterBusy.at(-1)!.includes("等 owner 空闲再唤醒"),
    `texts=${textsAfterBusy.length} before=${beforeBusyTexts}`);
  await sleep(500);
  check("12 busy: no duplicate delivery after settling", (await userTexts(ownerB)).length === beforeBusyTexts + 1);

  const ownerM = await mkSession("owner-merge");
  const mWatches = await Promise.all([0, 1, 2].map((i) => wakeWatch(`合并${i}`, ownerM, { mode: "both", cooldownMs: 0, mergeWindowMs: 5000, maxPerHour: 50, maxPerDay: 100 })));
  await Promise.all(mWatches.map((w, i) => emitEv(w.id, { kind: "attention", fingerprint: `merge-${i}`, summary: `合并事件${i}`, urgency: "now" })));
  const mergedText = await waitFor(async () => (await userTexts(ownerM)).find((t) => t.includes("系统关注回推") && /合并了 3 条/.test(t)) ?? null, 5000);
  const ownerMTexts = await userTexts(ownerM);
  check("12 merge window: 3 attention items merge into one wake listing all 3",
    Boolean(mergedText) && mWatches.every((w) => mergedText!.includes(w.id)) && ownerMTexts.filter((t) => t.includes("系统关注回推")).length === 1 && mergedText!.includes("合并事件0") && mergedText!.includes("合并事件2"),
    `wakeTexts=${ownerMTexts.filter((t) => t.includes("系统关注回推")).length} merged=${Boolean(mergedText)}`);
  await sleep(400);
  check("12 merge window: no second wake for the same window", (await userTexts(ownerM)).filter((t) => t.includes("系统关注回推")).length === 1);

  const ownerC = await mkSession("owner-cooldown");
  const wCool = await wakeWatch("冷却", ownerC, { mode: "both", cooldownMs: 5000, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 });
  await emitEv(wCool.id, { kind: "attention", fingerprint: "cool-1", summary: "冷却一", urgency: "now" });
  const coolFirst = await waitFor(async () => { const w = await watchOf(wCool.id); return (w.wakeAttempts ?? []).some((a: any) => a.delivered) ? w : null; }, 5000);
  await emitEv(wCool.id, { kind: "attention", fingerprint: "cool-2", summary: "冷却二", urgency: "now" });
  await sleep(500);
  const coolAfter = await watchOf(wCool.id);
  check("13 cooldown: second wake inside cooldown skipped, event still in panel",
    Boolean(coolFirst) && (await userTexts(ownerC)).filter((t) => t.includes("系统关注回推")).length === 1 &&
    (coolAfter.runs ?? []).some((r: any) => r.decision === "cooldown") && (coolAfter.attentions ?? []).some((a: any) => a.fingerprint === "cool-2"),
    JSON.stringify({ runs: coolAfter.runs?.map((r: any) => r.decision), att: coolAfter.attentions?.map((a: any) => a.fingerprint) }));

  const ownerBud = await mkSession("owner-budget");
  const wBud = await wakeWatch("预算", ownerBud, { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 1, maxPerDay: 100 });
  await emitEv(wBud.id, { kind: "attention", fingerprint: "bud-1", summary: "预算一", urgency: "now" });
  const budFirst = await waitFor(async () => { const w = await watchOf(wBud.id); return (w.wakeAttempts ?? []).some((a: any) => a.delivered) ? w : null; }, 5000);
  await emitEv(wBud.id, { kind: "attention", fingerprint: "bud-2", summary: "预算二", urgency: "now" });
  await sleep(500);
  const budAfter = await watchOf(wBud.id);
  check("13 budget: hourly wake cap skips further wake, event stays in panel",
    Boolean(budFirst) && (await userTexts(ownerBud)).filter((t) => t.includes("系统关注回推")).length === 1 &&
    (budAfter.runs ?? []).some((r: any) => r.decision === "budget-hour") && (budAfter.attentions ?? []).some((a: any) => a.fingerprint === "bud-2"),
    JSON.stringify({ runs: budAfter.runs?.map((r: any) => r.decision) }));

  const ownerDay = await mkSession("owner-daybudget");
  const wDay = await wakeWatch("日预算", ownerDay, { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 1 });
  await emitEv(wDay.id, { kind: "attention", fingerprint: "day-1", summary: "日预算一", urgency: "now" });
  const dayFirst = await waitFor(async () => { const w = await watchOf(wDay.id); return (w.wakeAttempts ?? []).some((a: any) => a.delivered) ? w : null; }, 5000);
  await emitEv(wDay.id, { kind: "attention", fingerprint: "day-2", summary: "日预算二", urgency: "now" });
  await sleep(500);
  const dayAfter = await watchOf(wDay.id);
  check("14 budget: daily wake cap skips further wake, event stays in panel",
    Boolean(dayFirst) && (await userTexts(ownerDay)).filter((t) => t.includes("系统关注回推")).length === 1 &&
    (dayAfter.runs ?? []).some((r: any) => r.decision === "budget-day") && (dayAfter.attentions ?? []).some((a: any) => a.fingerprint === "day-2"),
    JSON.stringify({ runs: dayAfter.runs?.map((r: any) => r.decision) }));

  const ownerG = await mkSession("owner-gone");
  const wFail = await wakeWatch("唤醒失败", ownerG, { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 });
  await api(`/api/watches/${wFail.id}`, { method: "PATCH", body: JSON.stringify({ ownerSessionId: "missing-owner-xyz" }) });
  await emitEv(wFail.id, { kind: "attention", fingerprint: "gone-1", summary: "owner 不存在", urgency: "now" });
  const failedWake = await waitFor(async () => { const w = await watchOf(wFail.id); return (w.runs ?? []).some((r: any) => r.decision === "wake_failed") ? w : null; }, 6000);
  check("13 wake failure: bounded failure recorded as wake_failed + attempt, no infinite retry",
    Boolean(failedWake) && (failedWake?.wakeAttempts ?? []).some((a: any) => !a.delivered) && (failedWake?.attentions ?? []).some((a: any) => a.fingerprint === "gone-1"),
    JSON.stringify({ runs: failedWake?.runs?.map((r: any) => `${r.decision}:${r.error}`), attempts: failedWake?.wakeAttempts }));
} catch (e) {
  console.error(`FATAL: ${String((e as Error)?.stack ?? e)}`);
  console.error(`--- server log tail ---\n${log.slice(-2500)}`);
  fail++;
}

if (fail > 0) {
  const rt = log.split("\n").filter((l) => /watch-runtime|\[watch\]|observer|Error|error:/.test(l));
  console.log(`--- runtime log tail ---\n${rt.slice(-40).join("\n")}`);
}
await stopServer();
console.log(`\nproactivity-v2: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

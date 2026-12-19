// v0.61.0 three-task night scenario e2e (real temp Studio + mock ACP + real WS/runtime).
// A/B supervise (same owner): A completes → supervisor auto terminal + owner wake; B stalls → stuck
// attention wakes owner, then B settles done. C scheduled 3am Release check: onceAt wakes owner with
// instruction/pre-set prompt; owner calls CLI watch finish(closed_no_change) → schedule cancelled;
// second scheduled C2 wakes owner → finish(done). Patrol noChangeAfterChecks=3 auto closes
// closed_no_change. Run: npx tsx scripts/qa/three-tasks-e2e.mts
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ""}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ""}`); }
};
const PORT = 19170 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), `three-tasks-${PORT}-`));
const data = path.join(root, "data");
const home = path.join(root, "home");
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(home, { recursive: true });
let child!: ChildProcess;
let log = "";
const serverEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, HERMES_HOME: path.join(home, ".hermes"),
    HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: data, HERMES_STUDIO_DEV: "1", MOCK_SLOW_MS: "1",
    HERMES_STUDIO_WATCH_RUNTIME: "1", HERMES_STUDIO_WATCH_RUNTIME_MS: "60", HERMES_STUDIO_WATCH_TICK_MS: "40",
    HERMES_STUDIO_SENSOR_SETTLE_MS: "90", HERMES_STUDIO_SENSOR_STUCK_MS: "250",
    HERMES_STUDIO_WAKE_BUSY_DEBOUNCE_MS: "100", HERMES_STUDIO_WAKE_READY_MS: "5000",
    HERMES_STUDIO_WATCH_DIGEST_MS: "120", HERMES_STUDIO_WATCH_OBSERVER: "1",
    HERMES_STUDIO_WATCH_OBSERVER_BACKEND: "mock",
  };
  for (const k of ["HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE", "STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_TOKEN", "STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_SESSION", "STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_ENDPOINT"]) delete env[k];
  return env;
};
const startServer = async (): Promise<void> => {
  child = spawn(process.execPath, ["--import", "tsx", "packages/server/src/index.ts"], { cwd: REPO, env: serverEnv(), stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (b) => { log += String(b); });
  child.stderr?.on("data", (b) => { log += String(b); });
  await sleep(250);
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${log.slice(-1200)}`);
    try { if ((await fetch(`${BASE}/healthz`)).ok) { if (child.exitCode !== null) throw new Error(`server exited after healthz: ${log.slice(-1200)}`); return; } } catch (err) { if (String(err).includes("server exited")) throw err; }
    await sleep(100);
  }
  throw new Error(`server did not come up: ${log.slice(-900)}`);
};
const stopServer = async (): Promise<void> => {
  if (!child || child.exitCode !== null) return;
  const done = new Promise<void>((res) => child.once("exit", () => res()));
  child.kill("SIGTERM"); await Promise.race([done, sleep(5000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
};
const token = (): string => fs.readFileSync(path.join(data, "auth.token"), "utf8").trim();
const api = async (p: string, init: RequestInit = {}): Promise<{ status: number; body: any }> => {
  const r = await fetch(`${BASE}${p}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) } });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
const waitFor = async <T,>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 8000, step = 70): Promise<T | null> => {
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
const userTexts = async (sid: string): Promise<string[]> =>
  ((await api(`/api/sessions/${sid}/messages`)).body?.messages ?? []).filter((m: any) => m.kind === "user").map((m: any) => String(m.payload?.text ?? ""));
const watchOf = async (id: string): Promise<any> => (await api(`/api/watches/${id}`)).body;
const mkWatch = async (body: Record<string, unknown>): Promise<any> => {
  const r = await api("/api/watches", { method: "POST", body: JSON.stringify(body) });
  if (r.status !== 201 && r.status !== 200) throw new Error(`create watch failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.watch;
};
const cli = (args: string[]): any => {
  const env = { ...process.env, HOME: home, HERMES_HOME: path.join(home, ".hermes"), HERMES_STUDIO_DATA: data, HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_ENDPOINT: BASE };
  for (const k of ["STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_TOKEN", "STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_SESSION", "STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_ENDPOINT", "HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE"]) delete (env as any)[k];
  try {
    const out = execFileSync(process.execPath, ["bin/cli.mjs", ...args], {
      cwd: REPO, env, encoding: "utf8",
    });
    return JSON.parse(out);
  } catch (e: any) {
    return { ok: false, error: String(e?.stderr || e?.message || e) };
  }
};

try {
  await startServer();
  const owner = await mkSession("夜间 owner");
  const wa = await mkSession("worker A");
  const wb = await mkSession("worker B");

  // ---- task A/B: supervise same owner; A completes, B stalls then settles ----
  const watchA = await mkWatch({
    title: "A 开发需求", mode: "supervise", ownerSessionId: owner, targets: [{ id: wa, kind: "session" }],
    goal: "A 开发完成", wakePolicy: { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 },
  });
  const watchB = await mkWatch({
    title: "B 开发需求", mode: "supervise", ownerSessionId: owner, targets: [{ id: wb, kind: "session" }],
    goal: "B 开发完成", sensor: { stuckAfterMs: 200, settleMs: 150 },
    wakePolicy: { mode: "both", cooldownMs: 0, mergeWindowMs: 0, maxPerHour: 50, maxPerDay: 100 },
  });
  check("3tasks: A/B supervise watches created and bound to their workers", watchA.state === "active" && watchB.state === "active");

  await promptSession(wa, "A 开发完成，请回报结果");
  const aDone = await waitFor(async () => { const w = await watchOf(watchA.id); return w.state === "done" ? w : null; }, 9000);
  check("3tasks A: worker turn settles → supervise watch done + terminal summary", Boolean(aDone) && /A 开发完成/.test(String(aDone.summary)) && aDone.nextRunAt == null, String(aDone?.summary).slice(0, 120));
  const aWake = await waitFor(async () => (await userTexts(owner)).find((t) => t.includes(watchA.id)), 8000);
  check("3tasks A: terminal event wakes owner with watchId + evidence", Boolean(aWake) && /A 开发完成/.test(String(aWake)), String(aWake).slice(0, 160));

  await promptSession(wb, "[hold:1600] B 任务进行中（模拟卡住）");
  const bStuck = await waitFor(async () => { const w = await watchOf(watchB.id); return (w.attentions ?? []).find((a: any) => a.fingerprint === "stuck") ? w : null; }, 8000);
  check("3tasks B: stalled worker triggers deterministic stuck attention", Boolean(bStuck) && /没有进展|仍在运行/.test(String(bStuck.attentions.find((a: any) => a.fingerprint === "stuck")?.summary)),
    JSON.stringify(bStuck?.attentions));
  const bWake = await waitFor(async () => (await userTexts(owner)).find((t) => t.includes(watchB.id) && /卡住|没有进展|仍在运行/.test(t)), 8000);
  check("3tasks B: stuck attention wakes owner with evidence", Boolean(bWake), String(bWake).slice(0, 160));
  const bDone = await waitFor(async () => { const w = await watchOf(watchB.id); return w.state === "done" ? w : null; }, 9000);
  check("3tasks B: after stall resolves, supervise continues to done", Boolean(bDone));

  // ---- task C: scheduled 3am Release check (onceAt) wakes owner; owner calls watch.finish ----
  const watchC = await mkWatch({
    title: "C 凌晨查 Release", mode: "scheduled", ownerSessionId: owner, targets: [],
    instruction: "检查上游 Release：无新发布就 watch.finish(closed_no_change) 结束并告知；有更新则升级后 finish(done)",
    schedule: { onceAt: Date.now() + 900 }, wakePolicy: { mode: "never", maxPerHour: 50, maxPerDay: 100 },
  });
  const cWake = await waitFor(async () => (await userTexts(owner)).find((t) => t.includes(watchC.id) && /检查上游 Release/.test(t)), 9000);
  check("3tasks C: scheduled onceAt wakes owner even wakePolicy=never with watch instruction + finish hint",
    Boolean(cWake) && /定时关注/.test(String(cWake)) && /watch finish/.test(String(cWake)), String(cWake).slice(0, 180));
  const cFinish = cli(["watch", "finish", watchC.id, "--outcome", "closed_no_change", "--summary", "本轮无新 Release"]);
  check("3tasks C: owner CLI watch finish(closed_no_change) closes scheduled watch", cFinish?.ok !== false && cFinish?.data?.state === "closed_no_change" && cFinish?.data?.summary === "本轮无新 Release", JSON.stringify(cFinish).slice(0, 240));
  const cFinal = await watchOf(watchC.id);
  check("3tasks C: terminal state cancels schedule (nextRunAt null, no active schedule)", cFinal.state === "closed_no_change" && cFinal.nextRunAt == null, JSON.stringify({ state: cFinal.state, next: cFinal.nextRunAt }));
  const cTextCount = (await userTexts(owner)).filter((t) => t.includes(watchC.id)).length;
  await sleep(1100);
  check("3tasks C: closed scheduled watch never re-fires (exactly one wake)", (await userTexts(owner)).filter((t) => t.includes(watchC.id)).length === cTextCount && cTextCount === 1, `count=${cTextCount}`);

  // scheduled → owner continues to done (second wake, finish done)
  const watchC2 = await mkWatch({
    title: "C2 凌晨查 Release（有更新）", mode: "scheduled", ownerSessionId: owner, targets: [],
    instruction: "检查上游 Release：有更新则升级本地并回报",
    schedule: { onceAt: Date.now() + 700 }, wakePolicy: { mode: "never", maxPerHour: 50, maxPerDay: 100 },
  });
  const c2Wake = await waitFor(async () => (await userTexts(owner)).find((t) => t.includes(watchC2.id) && /检查上游 Release/.test(t)), 9000);
  check("3tasks C2: second scheduled watch wakes owner", Boolean(c2Wake), String(c2Wake).slice(0, 120));
  const c2Finish = cli(["watch", "finish", watchC2.id, "--outcome", "done", "--summary", "升级完成"]);
  const c2Final = await watchOf(watchC2.id);
  check("3tasks C2: owner finish(done) → done with summary, schedule cleared",
    c2Finish?.data?.state === "done" && c2Final.state === "done" && c2Final.summary === "升级完成" && c2Final.nextRunAt == null,
    JSON.stringify({ cli: c2Finish?.data?.state, state: c2Final.state, next: c2Final.nextRunAt }));

  // ---- no-change auto close: 3 quiet patrols → closed_no_change ----
  const watchN = await mkWatch({
    title: "无新发布关注", mode: "patrol", ownerSessionId: owner, targets: [{ id: owner, kind: "session" }],
    patrol: { enabled: true, intervalMs: 250, idleBackoffMs: 300, noChangeAfterChecks: 3 },
    wakePolicy: { mode: "never" },
  });
  const nDone = await waitFor(async () => { const w = await watchOf(watchN.id); return w.state === "closed_no_change" ? w : null; }, 12000);
  const nRuns = (nDone?.runs ?? []).filter((r: any) => r.kind === "patrol" && r.verdict === "quiet").length;
  check("3tasks N: 3 quiet patrol checks auto-close as closed_no_change", Boolean(nDone) && /连续 3 次巡检无新发生/.test(String(nDone.summary)) && nRuns >= 3,
    JSON.stringify({ state: nDone?.state, summary: nDone?.summary, quietRuns: nRuns, noChange: nDone?.noChangeChecks }));
  const nRunCount = (nDone?.runs ?? []).length;
  await sleep(900);
  check("3tasks N: closed_no_change stops patrol scheduling (no further runs)", ((await watchOf(watchN.id)).runs ?? []).length === nRunCount);
  const nWake = (await userTexts(owner)).filter((t) => t.includes(watchN.id)).length;
  check("3tasks N: quiet auto-close with wakePolicy=never does not wake owner", nWake === 0, `wakes=${nWake}`);

  console.log(`\nthree-tasks-e2e: ${pass} passed, ${fail} failed`);
} catch (e) {
  console.error(`FATAL: ${String((e as Error)?.stack ?? e)}`);
  console.error(`--- server log tail ---\n${log.slice(-2000)}`);
  fail++;
}
try { await stopServer(); } catch { /* ignore */ }
console.log(`\nfinal: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

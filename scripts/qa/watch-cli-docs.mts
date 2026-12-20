// v0.62.3 Watch CLI contract (#160): `--session` is the watched target, never the owner.
// Agent identity defaults owner to its own session; explicit --owner wins; a foreign --owner is
// refused with an actionable 403; operator identity still creates watches. Also runs every example
// command in skills/hermes-studio-cockpit/references/watches.md with an agent identity to prove
// the documented recipes work verbatim (placeholders filled with real ids).
// Run: npx tsx scripts/qa/watch-cli-docs.mts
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

const PORT = 20100 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), `watch-cli-docs-${PORT}-`));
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
    HERMES_STUDIO_WATCH_RUNTIME: "1", HERMES_STUDIO_WATCH_RUNTIME_MS: "80",
    HERMES_STUDIO_WATCH_TICK_MS: "50",
    HERMES_STUDIO_WATCH_OBSERVER: "0",
    HERMES_STUDIO_WATCH_DIGEST_MS: "120",
    HERMES_STUDIO_WAKE_BUSY_DEBOUNCE_MS: "100",
    HERMES_STUDIO_WAKE_READY_MS: "5000",
    HERMES_STUDIO_WAKE_COALESCE_MS: "0",
  };
  for (const k of ["HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE", "STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_TOKEN", "STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_SESSION", "STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_ENDPOINT"]) delete env[k];
  child = spawn(process.execPath, ["--import", "tsx", "packages/server/src/index.ts"], {
    cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (b) => { log += String(b); });
  child.stderr?.on("data", (b) => { log += String(b); });
  for (let i = 0; i < 220; i++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${log.slice(-1000)}`);
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* booting */ }
    await sleep(100);
  }
  throw new Error(`server did not come up: ${log.slice(-1000)}`);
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
const waitFor = async <T,>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 7000, step = 70): Promise<T | null> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v as T;
    await sleep(step);
  }
  return null;
};
const mkSession = async (title: string): Promise<{ id: string; pid: number }> => {
  const r = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title }) });
  const id = String(r.body?.id ?? "");
  if (!id) throw new Error(`create session failed: ${r.status} ${JSON.stringify(r.body)}`);
  const ready = await waitFor(async () => {
    const s = await api("/api/sessions");
    return (s.body?.live ?? []).find((x: any) => x.id === id && x.status === "ready" && x.pid) ?? null;
  }, 8000);
  if (!ready) throw new Error(`session ${id} never became ready`);
  return { id, pid: Number(ready.pid) };
};

const CLEAN_COCKPIT_VARS = [
  "STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_TOKEN",
  "STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_SESSION",
  "STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_ENDPOINT",
  "STUDIO_COCKPIT_BIN", "HERMES_STUDIO_COCKPIT_BIN",
  "HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE",
];
const runCli = (args: string[], mode: "operator" | "agent", agentEnv?: Record<string, string>): { code: number; doc: any; stderr: string } => {
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, HERMES_HOME: path.join(home, ".hermes"),
    HERMES_STUDIO_DATA: data, HERMES_STUDIO_PORT: String(PORT),
  };
  for (const k of CLEAN_COCKPIT_VARS) delete env[k];
  if (mode === "agent" && agentEnv) Object.assign(env, agentEnv);
  try {
    const out = execFileSync(process.execPath, ["bin/cli.mjs", ...args], {
      cwd: REPO, env, encoding: "utf8", timeout: 30_000, stdio: ["pipe", "pipe", "pipe"],
    });
    return { code: 0, doc: JSON.parse(out), stderr: "" };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    const raw = String(err.stdout ?? "");
    let doc: any = null;
    try { doc = raw ? JSON.parse(raw) : null; } catch { doc = null; }
    return { code: err.status ?? -1, doc, stderr: String(err.stderr ?? "") };
  }
};
const agentEnvFromProcess = (pid: number): { token: string; session: string; endpoint: string } => {
  const out = execFileSync("ps", ["eww", "-p", String(pid)], { encoding: "utf8" });
  const kv: Record<string, string> = {};
  for (const part of out.split(/\s+/)) {
    const at = part.indexOf("=");
    if (at > 0) kv[part.slice(0, at)] = part.slice(at + 1);
  }
  const pick = (...names: string[]): string => {
    for (const n of names) if (kv[n]) return kv[n];
    return "";
  };
  return {
    token: pick("STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_TOKEN"),
    session: pick("STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_SESSION"),
    endpoint: pick("STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_ENDPOINT") || BASE,
  };
};

try {
  await startServer();
  const owner = await mkSession("watch-cli-owner");
  const target = await mkSession("watch-cli-target");
  const ident = agentEnvFromProcess(owner.pid);
  check("setup: agent session carries a per-session cockpit identity", Boolean(ident.token && ident.session && ident.endpoint) && ident.session === owner.id,
    JSON.stringify({ hasToken: Boolean(ident.token), session: ident.session, endpoint: ident.endpoint }));
  const agentEnv = {
    STUDIO_COCKPIT_ENDPOINT: BASE, STUDIO_COCKPIT_TOKEN: ident.token, STUDIO_COCKPIT_SESSION: ident.session,
  };

  // ---- #160: --session is the target; owner defaults to the caller's own session ----
  const sup = runCli(["watch", "create", "--title", "A 的实现进度", "--mode", "supervise", "--session", target.id,
    "--goal", "完成 A 并跑通测试", "--instruction", "有进展就继续推进；需要我决定时把证据贴出来",
    "--patrol-interval-ms", "600000"], "agent", agentEnv);
  const supW = sup.doc?.data?.watch;
  check("CLI #160: agent watch create --mode supervise --session <other> succeeds with owner=caller",
    sup.code === 0 && sup.doc?.success === true && supW?.ownerSessionId === owner.id && supW?.mode === "supervise"
      && (supW?.targets ?? []).some((t: any) => t.id === target.id),
    JSON.stringify(sup.doc ?? sup.stderr).slice(0, 400));

  const explicitSelf = runCli(["watch", "create", "--title", "显式 owner", "--mode", "supervise", "--session", target.id,
    "--owner", owner.id], "agent", agentEnv);
  check("CLI #160: explicit --owner <self> with --session <other> succeeds",
    explicitSelf.code === 0 && explicitSelf.doc?.data?.watch?.ownerSessionId === owner.id,
    JSON.stringify(explicitSelf.doc ?? explicitSelf.stderr).slice(0, 300));

  const beforeForeign = ((await api("/api/watches")).body?.watches ?? []).length;
  const foreign = runCli(["watch", "create", "--title", "第三方 owner 应拒绝", "--mode", "supervise",
    "--session", target.id, "--owner", target.id], "agent", agentEnv);
  const foreignMsg = String(foreign.doc?.error?.message ?? foreign.doc?.error?.code ?? "");
  const afterForeign = ((await api("/api/watches")).body?.watches ?? []).length;
  check("CLI #160: explicit --owner <third> is still rejected (403) with actionable guidance",
    foreign.code === 1 && foreign.doc?.success === false
      && foreignMsg.includes("owned by itself") && foreignMsg.includes("--owner") && foreignMsg.includes("--session")
      && afterForeign === beforeForeign,
    JSON.stringify({ code: foreign.code, err: foreign.doc?.error ?? foreign.stderr.slice(-300), beforeForeign, afterForeign }));

  const opSup = runCli(["watch", "create", "--title", "operator supervise", "--mode", "supervise", "--session", target.id], "operator");
  const opW = opSup.doc?.data?.watch;
  check("CLI #160: operator identity (no caller) can still create a supervise watch; --session is only the target",
    opSup.code === 0 && opW?.mode === "supervise" && opW?.ownerSessionId == null
      && (opW?.targets ?? []).some((t: any) => t.id === target.id),
    JSON.stringify(opSup.doc ?? opSup.stderr).slice(0, 400));

  // ---- Every documented watches.md example command, run with an agent identity ----
  const schedAt = runCli(["watch", "create", "--title", "凌晨查上游 Release", "--mode", "scheduled",
    "--at", "2027-01-01T09:00:00+08:00",
    "--instruction", "检查上游 Release；无新版就 watch finish --outcome closed_no_change；有新版就升级并继续监督"],
    "agent", agentEnv);
  const schedAtW = schedAt.doc?.data?.watch;
  check("docs example: scheduled --at ISO string creates an owned watch due at that instant",
    schedAt.code === 0 && schedAtW?.ownerSessionId === owner.id && schedAtW?.mode === "scheduled"
      && schedAtW?.schedule?.onceAt === Date.parse("2027-01-01T09:00:00+08:00"),
    JSON.stringify(schedAt.doc ?? schedAt.stderr).slice(0, 400));

  const schedCron = runCli(["watch", "create", "--title", "每日检查", "--mode", "scheduled",
    "--cron", "0 9 * * *", "--timezone", "Asia/Shanghai", "--instruction", "每日检查..."], "agent", agentEnv);
  const schedCronW = schedCron.doc?.data?.watch;
  check("docs example: scheduled --cron + --timezone creates a watch",
    schedCron.code === 0 && schedCronW?.ownerSessionId === owner.id && schedCronW?.schedule?.cron === "0 9 * * *"
      && schedCronW?.schedule?.timezone === "Asia/Shanghai",
    JSON.stringify(schedCron.doc ?? schedCron.stderr).slice(0, 400));

  const patrol = runCli(["watch", "create", "--title", "盯构建", "--mode", "patrol", "--goal", "构建通过",
    "--instruction", "失败时给证据并给修法"], "agent", agentEnv);
  const patrolW = patrol.doc?.data?.watch;
  check("docs example: patrol without --session creates an owned watch",
    patrol.code === 0 && patrolW?.ownerSessionId === owner.id && patrolW?.mode === "patrol"
      && (patrolW?.targets ?? []).length === 0,
    JSON.stringify(patrol.doc ?? patrol.stderr).slice(0, 400));

  // Dependency example needs A done; finish the documented supervise watch first.
  const finishA = runCli(["watch", "finish", supW.id, "--outcome", "done", "--summary", "A 完成"], "agent", agentEnv);
  check("docs example: watch finish --outcome done --summary",
    finishA.code === 0 && finishA.doc?.data?.state === "done" && finishA.doc?.data?.summary === "A 完成",
    JSON.stringify(finishA.doc ?? finishA.stderr).slice(0, 300));

  const depB = runCli(["watch", "create", "--title", "B 的验收", "--mode", "supervise", "--session", target.id,
    "--depends-on", supW.id, "--continue-on-failure"], "agent", agentEnv);
  const depBW = depB.doc?.data?.watch;
  check("docs example: dependent supervise watch with --depends-on + --continue-on-failure creates",
    depB.code === 0 && depBW?.ownerSessionId === owner.id && (depBW?.dependsOn ?? []).includes(supW.id)
      && depBW?.continueOnFailure === true,
    JSON.stringify(depB.doc ?? depB.stderr).slice(0, 400));

  const list = runCli(["watch", "list"], "agent", agentEnv);
  check("docs example: watch list returns the agent's watches",
    list.code === 0 && Array.isArray(list.doc?.data?.watches)
      && list.doc.data.watches.some((w: any) => w.id === supW.id) && list.doc.data.watches.every((w: any) => w.ownerSessionId === owner.id),
    JSON.stringify(list.doc ?? list.stderr).slice(0, 250));
  const show = runCli(["watch", "show", patrolW.id], "agent", agentEnv);
  check("docs example: watch show <id> returns the row",
    show.code === 0 && show.doc?.data?.id === patrolW.id && show.doc?.data?.ownerSessionId === owner.id,
    JSON.stringify(show.doc ?? show.stderr).slice(0, 250));
  const upd = runCli(["watch", "update", patrolW.id, "--instruction", "更新后的指令"], "agent", agentEnv);
  check("docs example: watch update --instruction", upd.code === 0 && upd.doc?.data?.instruction === "更新后的指令",
    JSON.stringify(upd.doc ?? upd.stderr).slice(0, 250));
  const pause = runCli(["watch", "pause", patrolW.id], "agent", agentEnv);
  const resume = runCli(["watch", "resume", patrolW.id], "agent", agentEnv);
  check("docs example: watch pause / resume", pause.code === 0 && pause.doc?.data?.state === "paused"
    && resume.code === 0 && resume.doc?.data?.state === "active",
    JSON.stringify({ pause: pause.doc?.data?.state, resume: resume.doc?.data?.state }));
  const patrolNow = runCli(["watch", "patrol", patrolW.id], "agent", agentEnv);
  check("docs example: watch patrol <id>", patrolNow.code === 0 && patrolNow.doc?.success === true,
    JSON.stringify(patrolNow.doc ?? patrolNow.stderr).slice(0, 250));
  const wakeNow = runCli(["watch", "wake-now", patrolW.id, "--summary", "手动唤醒测试"], "agent", agentEnv);
  check("docs example: watch wake-now <id> --summary", wakeNow.code === 0 && wakeNow.doc?.success === true,
    JSON.stringify(wakeNow.doc ?? wakeNow.stderr).slice(0, 300));
  const stop = runCli(["watch", "stop", patrolW.id], "agent", agentEnv);
  check("docs example: watch stop <id>", stop.code === 0 && stop.doc?.data?.state === "stopped",
    JSON.stringify(stop.doc ?? stop.stderr).slice(0, 250));
} catch (e) {
  fail++;
  console.log(`FAIL  e2e aborted: ${String((e as Error)?.stack ?? e)}`);
} finally {
  await stopServer();
  console.log(`\nwatch-cli-docs: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

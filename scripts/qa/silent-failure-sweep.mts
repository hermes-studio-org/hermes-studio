// #134–#138: the silent-failure sweep. Every assertion has a "renamed/reworded" fixture so a
// schema drift or prose change turns RED instead of quietly looking like "no data".
//
// Run: npm run silent-failure-sweep
import { spawn } from "node:child_process";
import fs, { mkdtempSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createServer as createTcp } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { noteCategoryOf } from "../../packages/server/src/acp/session-manager.js";
import { replayConfigOption, cockpitHandshakeMeta } from "../../packages/server/src/acp/replay-and-handshake.js";
import { busyTurnState, judgeHolderAlive } from "../../packages/server/src/acp/turn-busy.js";
import { agentStateTitle } from "../../packages/server/src/title-repair.js";
import { startedAtOf } from "../../packages/server/src/instance-lock.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { pass += 1; console.log(`  ok   ${name}`); }
  else { fail += 1; console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
function captureWarn(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = ((...args: unknown[]) => { lines.push(args.map(String).join(" ")); }) as typeof console.warn;
  return { lines, restore: () => { console.warn = original; } };
}

// ---------- #134: structured statusKind wins over reworded English prose ----------
{
  const REWORDED = "XYZ-1234 任意文案，完全不含 compaction / recalled 这些英文词";
  check("#134 arbitrary text + statusKind=compaction is still a persisted note", noteCategoryOf(REWORDED, "compaction") === "compaction");
  check("#134 compacting heartbeat converges to the same category", noteCategoryOf(REWORDED, "compacting") === "compaction");
  check("#134 statusKind=memory survives a reworded sentence", noteCategoryOf(REWORDED, "memory") === "memory");
  check("#134 statusKind=warn keeps its class", noteCategoryOf(REWORDED, "warn") === "warn");
  check("#134 old-agent English fallback still works", noteCategoryOf("Compacting context", undefined) === "compaction");
  check("#134 unrelated prose is still ignored", noteCategoryOf(REWORDED, undefined) === null);
}

// ---------- #137: both handshake spellings, in both meta keys ----------
{
  const meta = cockpitHandshakeMeta() as Record<string, { disabled_toolsets: string[] }>;
  for (const key of ["hermesStudio", "agentus"]) {
    check(`#137 ${key} sends both spellings`, JSON.stringify(meta[key]?.disabled_toolsets) === JSON.stringify(["todo", "todo_list"]), JSON.stringify(meta[key]));
  }
}

// ---------- #135: fence conflict is retried, other refusals are not ----------
{
  const keepAlive = setInterval(() => {}, 1000);
  let calls = 0;
  const stored: string[] = [];
  const conn = {
    async setSessionConfigOption({ value }: { value: string }) {
      calls += 1;
      if (calls === 1) throw new Error('JSON-RPC error -32000: revision_conflict');
      stored.push(value);
      return {};
    },
  };
  const ok = await replayConfigOption(conn, "sess", { id: "thinking", currentValue: "high" });
  check("#135 first conflict then success lands the config", ok && calls === 2 && stored[0] === "high", JSON.stringify({ ok, calls, stored }));
  let otherCalls = 0;
  const refused = { async setSessionConfigOption() { otherCalls += 1; throw new Error("session_busy"); } };
  await replayConfigOption(refused, "sess", { id: "thinking", currentValue: "high" });
  clearInterval(keepAlive);
  check("#135 a non-fence refusal is not retried", otherCalls === 1, `calls=${otherCalls}`);
}

// ---------- #136: renamed columns warn + degrade as "unavailable", not "no row" ----------
{
  const home = mkdtempSync(path.join(tmpdir(), "silent-schema-home-"));
  const dbPath = path.join(home, "state.db");
  {
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE session_turn_leases (
      conversation_id TEXT PRIMARY KEY, holder TEXT NOT NULL,
      acquired_at REAL NOT NULL, expires_second REAL NOT NULL)`); // expires_at renamed
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, renamed_source TEXT)`); // title_source renamed
    db.close();
  }
  const warnings = captureWarn();
  let state: ReturnType<typeof busyTurnState>;
  let title: ReturnType<typeof agentStateTitle>;
  try {
    state = busyTurnState(home, ["conversation-1"]);
    title = agentStateTitle(home, ["conversation-1"]);
  } finally { warnings.restore(); }
  check("#136 renamed lease column warns", warnings.lines.some((l) => l.includes("session_turn_leases") && l.includes("expires_at")), JSON.stringify(warnings.lines));
  check("#136 warning names the db path", warnings.lines.some((l) => l.includes(dbPath)), dbPath);
  check("#136 query failure is distinguishable from no row", state!.eta === null && state!.unavailable !== null, JSON.stringify(state));
  check("#136 renamed title column returns unreadable, not no-title", title!.readable === false && title!.title === null, JSON.stringify(title));
  check("#136 title drift warns too", warnings.lines.some((l) => l.includes("sessions") && l.includes("title_source")));

  const goodHome = mkdtempSync(path.join(tmpdir(), "silent-schema-good-"));
  const goodDb = path.join(goodHome, "state.db");
  {
    const db = new DatabaseSync(goodDb);
    db.exec(`CREATE TABLE session_turn_leases (
      conversation_id TEXT PRIMARY KEY, holder TEXT NOT NULL,
      acquired_at REAL NOT NULL, expires_at REAL NOT NULL)`);
    db.close();
  }
  const clean = busyTurnState(goodHome, ["nothing-here"]);
  check("#136 genuine no-row is eta=null WITH unavailable=null", clean.eta === null && clean.unavailable === null, JSON.stringify(clean));
}

// ---------- #183: lease holder identity, not "is this number alive somewhere" ----------
{
  const probes = (over: Partial<Parameters<typeof judgeHolderAlive>[2]> = {}) => ({
    pidAlive: () => true,
    pidStartedAt: () => 1_000,
    localPidNamespace: () => "111",
    selfPid: 9,
    ...over,
  });
  const acquired = 5_000;
  check("#117 dead pid is still stale",
    judgeHolderAlive("gateway:pid=42:turn=t", acquired, probes({ pidAlive: () => false })) === false);
  check("#183 live holder whose process predates the lease stays alive",
    judgeHolderAlive("gateway:pid=42:turn=t", acquired, probes()) === true);
  check("#183 a PID reused by a process started after the lease is stale",
    judgeHolderAlive("gateway:pid=42:turn=t", acquired, probes({ pidStartedAt: () => 8_000 })) === false);
  check("#183 sub-2s clock granularity does not create a false reuse",
    judgeHolderAlive("gateway:pid=42:turn=t", acquired, probes({ pidStartedAt: () => 6_500 })) === true);
  check("#183 foreign pidns holder is not our live process",
    judgeHolderAlive("gateway:pid=42:pidns=222:turn=t", acquired, probes()) === false);
  check("#183 matching pidns still checks the probe",
    judgeHolderAlive("gateway:pid=42:pidns=111:turn=t", acquired, probes()) === true);
  check("#183 without a local pidns (macOS) an old start time still proves the holder",
    judgeHolderAlive("gateway:pid=42:pidns=222:turn=t", acquired, probes({ localPidNamespace: () => null })) === true);
  check("#183 missing pid or our own pid is unknown, never stale",
    judgeHolderAlive("gateway:turn=t", acquired, probes()) === null
      && judgeHolderAlive("gateway:pid=9:turn=t", acquired, probes()) === null);
  check("#183 unreadable start time does not steal a live pid",
    judgeHolderAlive("gateway:pid=42:turn=t", acquired, probes({ pidStartedAt: () => null })) === true);
  check("#183 malformed acquired_at skips only the reuse comparison",
    judgeHolderAlive("gateway:pid=42:turn=t", 0, probes({ pidStartedAt: () => 8_000 })) === true);
  const savedLocale = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, LC_TIME: process.env.LC_TIME };
  let hostile: number | null = null;
  try {
    process.env.LANG = "zh_CN.UTF-8";
    process.env.LC_ALL = "zh_CN.UTF-8";
    process.env.LC_TIME = "zh_CN.UTF-8";
    hostile = startedAtOf(process.pid);
  } finally {
    for (const [k, v] of Object.entries(savedLocale)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  check("#183 startedAtOf parses ps lstart under a non-C locale",
    hostile !== null && Math.abs(hostile - Date.now()) < 86_400_000, String(hostile));
}

// ---------- #138: a reaped session is woken before delivery; unknown ids fail loudly ----------
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = createTcp();
  s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
});

async function boot(): Promise<{
  base: string; api: (p: string, init?: RequestInit) => Promise<{ status: number; body: any }>;
  kill: () => void;
}> {
  const port = await freePort();
  const home = mkdtempSync(path.join(tmpdir(), "silent-138-home-"));
  const dataDir = mkdtempSync(path.join(tmpdir(), "silent-138-data-"));
  const agentHome = mkdtempSync(path.join(tmpdir(), "silent-138-agent-"));
  const base = `http://127.0.0.1:${port}`;
  let log = "";
  const env = Object.fromEntries(Object.entries(process.env).filter(
    ([k]) => !/^(HERMES_STUDIO_|HERMES_SESSION_|HS_)/.test(k),
  ));
  const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
    detached: true, cwd: ROOT,
    env: {
      ...env, NODE_ENV: "development", HOME: home,
      HERMES_STUDIO_HERMES_HOME: agentHome, HERMES_HOME: agentHome,
      HERMES_STUDIO_PORT: String(port), HERMES_STUDIO_DATA: dataDir,
      MOCK_SLOW_MS: "15", MOCK_GATEWAY_OWNED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => { log += String(d); });
  proc.stderr.on("data", (d) => { log += String(d); });
  for (let i = 0; i < 240 && !log.includes(`:${port}`); i += 1) await sleep(150);
  for (let i = 0; i < 120; i += 1) {
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* booting */ }
    await sleep(250);
  }
  const token = () => fs.readFileSync(path.join(dataDir, "auth.token"), "utf8").trim();
  const api = async (p: string, init: RequestInit = {}) => {
    const res = await fetch(`${base}${p}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token()}`,
        ...(init.headers ?? {}),
      },
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const rows = (await api("/api/backends")).body ?? [];
  const hermes = rows.find((r: any) => r.id === "hermes");
  if (hermes) {
    await api("/api/backends/hermes", {
      method: "PUT",
      body: JSON.stringify({ ...hermes, cmd: process.execPath, args: [path.join(ROOT, "packages/server/mock/agent.mjs")], home: null, env: [], profile: null, cwd: null }),
    });
  }
  return { base, api, kill: () => { try { process.kill(-proc.pid!, "SIGKILL"); } catch { /* gone */ } } };
}

const inst = await boot();
try {
  const made = await inst.api("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ backend: "hermes", cwd: mkdtempSync(path.join(tmpdir(), "silent-138-ws-")), title: "silent prompt probe" }),
  });
  const id = made.body?.id as string | undefined;
  check("#138 fixture: session created", !!id, JSON.stringify(made.body));
  if (id) {
    for (let i = 0; i < 120; i += 1) {
      const r = await inst.api(`/api/sessions/${id}`);
      if (r.body?.status === "ready") break;
      await sleep(150);
    }
    const direct = await inst.api(`/api/sessions/${id}/prompt`, {
      method: "POST", body: JSON.stringify({ text: "DIRECT-DELIVERY-9a1" }),
    });
    check("#138 a live session is marked delivered=direct", direct.status === 202 && direct.body?.delivered === "direct", JSON.stringify(direct));

    // Reap then re-open the row as cold: this is the exact shape the old handler lied about.
    await inst.api(`/api/sessions/${id}/archive`, { method: "POST" });
    await inst.api(`/api/sessions/${id}/unarchive`, { method: "POST" });
    await sleep(400);
    const SENTINEL = "WAKE-THEN-DELIVER-7f3a";
    const woke = await inst.api(`/api/sessions/${id}/prompt`, {
      method: "POST", body: JSON.stringify({ text: SENTINEL }),
    });
    check("#138 a reaped session is woken and marked after_wake", woke.status === 202 && woke.body?.delivered === "after_wake", JSON.stringify(woke));
    let arrived = false;
    for (let i = 0; i < 80; i += 1) {
      const msgs = await inst.api(`/api/sessions/${id}/messages`);
      if (JSON.stringify(msgs.body?.messages ?? []).includes(SENTINEL)) { arrived = true; break; }
      await sleep(150);
    }
    check("#138 the woken delivery really reaches the transcript", arrived);
  }
  const bogus = await inst.api("/api/sessions/does-not-exist-4b2c/prompt", {
    method: "POST", body: JSON.stringify({ text: "nobody" }),
  });
  check("#138 an unknown session fails loudly with a readable code", bogus.status >= 400 && !!bogus.body?.code, JSON.stringify(bogus));
} finally {
  inst.kill();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

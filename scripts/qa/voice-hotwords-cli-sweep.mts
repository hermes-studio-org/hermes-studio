import "../../packages/shared/src/env-alias.mjs"; // env-alias: mirror legacy AGENTUS_* -> HERMES_STUDIO_*
// 0.35.0 — `voice-hotwords`: speech-recognition (ASR) voice hotwords that correct words the recogniser
// gets wrong. Real server + real Store + real CLI in an ISOLATED instance (own port, own data dir,
// clean env — never live :8788, never the gateway). Covers every verb, all three word sources,
// normalisation/dedupe, batch rejection, dry-run, CAS conflict, agent write access, capabilities and
// the launcher path, plus a reverse assertion that the retired `hotwords` noun is not registered.
//
//   cd worktrees/agentus-hotwords
//   node_modules/.bin/tsx scripts/qa/voice-hotwords-cli-sweep.mts
import { execFileSync, spawn, spawnSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = path.join(REPO, "bin/hermes-studio.mjs");
const PORT = Number(process.env.VH_PORT ?? 8921);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "agentus-vh-0350-"));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass += 1; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ""}`); }
  else { fail += 1; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ""}`); }
};

// The CLI must not inherit the live cockpit identity or this harness's own session markers.
const STRIP = [
  "HERMES_STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_BIN",
  "HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE",
];
const cleanEnv = (): Record<string, string | undefined> => {
  const e: Record<string, string | undefined> = { ...process.env };
  for (const k of STRIP) delete e[k];
  return e;
};

// ─────────────────────────────────────────────── start an isolated server
const serverEnv = cleanEnv();
Object.assign(serverEnv, {
  HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_PASSWORD: "qa-vh-0350",
  HERMES_STUDIO_TITLE: "vh-qa", NODE_ENV: "development",
});
const server = spawn(process.execPath, [path.join(REPO, "node_modules/tsx/dist/cli.mjs"), "packages/server/src/index.ts"], {
  cwd: REPO, env: serverEnv, stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout?.on("data", (b: Buffer) => { log += b.toString(); });
server.stderr?.on("data", (b: Buffer) => { log += b.toString(); });

const token = (): string => fs.readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const api = async (p: string, init: RequestInit = {}): Promise<{ status: number; body: any }> => {
  const r = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};

/** Run the CLI beneath a chosen entrypoint with a clean operator environment. `extra` can inject an
 *  agent's cockpit identity for the write-access case. spawnSync captures BOTH stdout (the JSON
 *  document) and stderr (the human before -> after line). */
const runCli = (
  bin: string,
  args: string[],
  opts: { stdin?: string; extra?: Record<string, string> } = {},
): { code: number; doc: any; stderr: string } => {
  const env = { ...cleanEnv(), HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_ENDPOINT: BASE, ...(opts.extra ?? {}) };
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd: REPO, encoding: "utf8", input: opts.stdin ?? "", env, maxBuffer: 8 * 1024 * 1024,
  });
  const stdout = String(r.stdout ?? "");
  let doc: any = null;
  try { doc = stdout ? JSON.parse(stdout) : null; } catch { /* launcher help is not JSON */ }
  return { code: r.status ?? -1, doc, stderr: String(r.stderr ?? "") };
};
/** The launcher — the path a real agent uses (`$HERMES_STUDIO_COCKPIT_BIN`). */
const cli = (args: string[], opts: { stdin?: string; extra?: Record<string, string> } = {}) => runCli(BIN, args, opts);
/** The raw CLI beneath the launcher — used to assert the old noun is rejected with `bad_request`
 *  (the launcher itself refuses an unknown noun as an unknown OPTION, before the CLI is reached). */
const cliDirect = (args: string[]) => runCli(path.join(REPO, "bin/cli.mjs"), args);

/** Async variant for cases where the CLI must talk to an HTTP stub IN THIS PROCESS: spawnSync would
 *  block the event loop the stub needs to answer, so the child would hang forever. Used only for the
 *  injected-CAS-conflict test. */
const cliAsync = (
  args: string[],
  opts: { extra?: Record<string, string> } = {},
): Promise<{ code: number; doc: any; stderr: string }> => new Promise((resolve) => {
  const env = { ...cleanEnv(), HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_PORT: String(PORT),
    HERMES_STUDIO_ENDPOINT: BASE, ...(opts.extra ?? {}) };
  const child = spawn(process.execPath, [BIN, ...args], { cwd: REPO, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (b: Buffer) => { stdout += b.toString(); });
  child.stderr?.on("data", (b: Buffer) => { stderr += b.toString(); });
  child.on("error", (e) => resolve({ code: -1, doc: null, stderr: String(e) }));
  child.on("close", (code, signal) => {
    let doc: any = null;
    try { doc = stdout ? JSON.parse(stdout) : null; } catch { /* help is not JSON */ }
    resolve({ code: code ?? (signal ? -1 : -1), doc, stderr });
  });
  child.stdin?.end();
});

let sid = "";
let agentSid = "";
try {
  for (let i = 0; i < 100; i += 1) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok && fs.existsSync(path.join(DATA, "auth.token"))) break;
    } catch { /* not up yet */ }
    if (i === 99) throw new Error(`server never came up on :${PORT}\n${log.slice(-2000)}`);
    await sleep(200);
  }
  check("isolated server is up (own port/data, never live :8788)", true, BASE);

  // ── capabilities: four verbs, ASR wording, and NO old noun ──
  const capsRes = cli(["capabilities"]);
  const caps = capsRes.doc?.data;
  const capNames: string[] = (caps?.commands ?? []).map((c: any) => c.name);
  const VH = ["voice-hotwords list", "voice-hotwords add", "voice-hotwords remove", "voice-hotwords set"];
  check("capabilities registers all four voice-hotwords verbs", VH.every((c) => capNames.includes(c)),
    JSON.stringify(capNames.filter((n) => n.includes("hotwords"))));
  check("capabilities words them as speech recognition (ASR) voice hotwords correcting mis-recognised words",
    VH.every((c) => String((caps?.commands ?? []).find((x: any) => x.name === c)?.returns ?? "")
      .includes("manage speech recognition (ASR) voice hotwords — correct words the recogniser gets wrong")));
  check("capabilities does NOT register the retired `hotwords` noun", capNames.every((n) => !n.startsWith("hotwords ")),
    JSON.stringify(capNames.filter((n) => n.startsWith("hotwords"))));
  check("capabilities says voice-hotwords writes are OPEN TO AGENTS",
    /OPEN TO AGENTS/.test(String(caps?.scope?.voice_hotwords ?? "")) && /OPEN TO AGENTS/.test(String(caps?.auth?.voice_hotwords ?? ""))
      && !/agents_may_not_write/.test(JSON.stringify(caps)));
  const retired = await api("/api/cockpit/hotwords");
  check("a raw REST call to the retired route is 404 (no alias)", retired.status === 404,
    String(retired.status));
  const oldNoun = cliDirect(["hotwords", "list"]);
  check("the old `hotwords` noun is bad_request via the CLI (and refused by the launcher too)",
    oldNoun.code !== 0 && oldNoun.doc?.error?.code === "bad_request" && cli(["hotwords", "list"]).code !== 0,
    JSON.stringify(oldNoun.doc?.error));
  const noVerb = cli(["voice-hotwords"]);
  check("`voice-hotwords` with no verb prints the ASR help and exits 0 (the launcher points here)",
    noVerb.code === 0 && /manage speech recognition \(ASR\) voice hotwords/.test(noVerb.stderr)
      && /voice-hotwords add/.test(noVerb.stderr),
    JSON.stringify({ code: noVerb.code, stderr: noVerb.stderr.slice(0, 120) }));

  // ── list: `fixed` is always an array ──
  const list0 = cli(["voice-hotwords", "list"]);
  check("list returns a `fixed` array from the launcher path", list0.code === 0 && Array.isArray(list0.doc?.data?.fixed),
    JSON.stringify(list0.doc?.data ?? list0.doc?.error));

  // ── set + lowercase dedupe + weight normalisation ──
  const set = cli(["voice-hotwords", "set", "Hermes=5", "hermes=2", "NVIDIA=50"]);
  check("set normalises: lowercase dedupe (first wins) + weight>=50 -> 50, reports duplicates",
    set.code === 0 && JSON.stringify(set.doc?.data?.after) === JSON.stringify(["Hermes=5", "NVIDIA=50"])
      && JSON.stringify(set.doc?.data?.duplicates) === JSON.stringify(["hermes"])
      && set.doc?.data?.added === 2 && set.doc?.data?.removed === 0,
    JSON.stringify({ after: set.doc?.data?.after, dup: set.doc?.data?.duplicates, a: set.doc?.data?.added, r: set.doc?.data?.removed }));
  const list1 = cli(["voice-hotwords", "list"]);
  check("list reads back exactly what set wrote", JSON.stringify(list1.doc?.data?.fixed) === JSON.stringify(["Hermes=5", "NVIDIA=50"]),
    JSON.stringify(list1.doc?.data?.fixed));

  // ── add: idempotent by default ──
  const idem = cli(["voice-hotwords", "add", "Hermes=5"]);
  check("add of an existing word is idempotent (added:0, no write)",
    idem.code === 0 && idem.doc?.data?.added === 0 && JSON.stringify(idem.doc?.data?.after) === JSON.stringify(["Hermes=5", "NVIDIA=50"]),
    `added=${idem.doc?.data?.added}`);
  const add = cli(["voice-hotwords", "add", "kasmvnc=3"]);
  check("add of a new word reports added:1 and prints before -> after on stderr",
    add.code === 0 && add.doc?.data?.added === 1 && add.doc?.data?.after?.includes("kasmvnc=3")
      && add.stderr.includes("->"), JSON.stringify({ added: add.doc?.data?.added, after: add.doc?.data?.after }));

  // ── add --replace: change an existing word's weight ──
  const repl = cli(["voice-hotwords", "add", "hermes=2", "--replace"]);
  check("--replace changes an existing weight (Hermes=5 -> hermes=2)",
    repl.code === 0 && repl.doc?.data?.after?.includes("hermes=2") && !repl.doc?.data?.after?.includes("Hermes=5"),
    JSON.stringify(repl.doc?.data?.after));

  // ── remove by word, weight ignored ──
  const rm = cli(["voice-hotwords", "remove", "KASMVNC=50"]);
  check("remove matches by word, ignores weight, reports removed:1",
    rm.code === 0 && rm.doc?.data?.removed === 1 && !rm.doc?.data?.after?.some((w: string) => w.toLowerCase().startsWith("kasmvnc")),
    JSON.stringify({ removed: rm.doc?.data?.removed, after: rm.doc?.data?.after }));
  const rmStdin = cli(["voice-hotwords", "remove"], { stdin: "NVIDIA=1\n" });
  check("remove reads the word batch from stdin", rmStdin.code === 0 && rmStdin.doc?.data?.removed === 1
    && !rmStdin.doc?.data?.after?.some((w: string) => w.toLowerCase().startsWith("nvidia")),
    JSON.stringify({ removed: rmStdin.doc?.data?.removed, after: rmStdin.doc?.data?.after }));

  // ── --file (one word per line) ──
  const file = path.join(DATA, "words.txt");
  fs.writeFileSync(file, "foo=5\nbar\nbaz=50\n");
  const byFile = cli(["voice-hotwords", "set", "--file", file]);
  check("--file loads one word per line", byFile.code === 0
    && JSON.stringify(byFile.doc?.data?.after) === JSON.stringify(["foo=5", "bar", "baz=50"]),
    JSON.stringify(byFile.doc?.data?.after));

  // ── @path: real file expands; non-existent @ is a literal word ──
  const atFile = path.join(DATA, "atwords.txt");
  fs.writeFileSync(atFile, "qux=3\nquux\n");
  const byAt = cli(["voice-hotwords", "add", `@${atFile}`, "@mention"]);
  check("@path reads a REAL file and a non-existent @ stays a literal word",
    byAt.code === 0 && ["qux=3", "quux", "@mention"].every((w) => byAt.doc?.data?.after?.includes(w)),
    JSON.stringify(byAt.doc?.data?.after));

  // ── batch rejection: invalid weight / overlong word reject the WHOLE batch ──
  const stableBefore = (await api("/api/cockpit/voice-hotwords")).body.fixed;
  let rejected = 0;
  for (const bad of ["bad=0", "bad=abc", "x".repeat(61)]) {
    const r = cli(["voice-hotwords", "add", bad]);
    if (r.code !== 0 && r.doc?.error?.code === "invalid_hotword" && typeof r.doc?.error?.field === "string") rejected += 1;
  }
  check("3 invalid batches (weight 0 / non-numeric / 61-char word) all reject with invalid_hotword + field",
    rejected === 3, `${rejected}/3`);
  const afterReject = (await api("/api/cockpit/voice-hotwords")).body.fixed;
  check("a rejected batch wrote NOTHING (fixed unchanged)", JSON.stringify(afterReject) === JSON.stringify(stableBefore),
    JSON.stringify(afterReject));

  // ── dry-run prints the change but does not write ──
  const dry = cli(["voice-hotwords", "add", "dryword=5", "--dry-run"]);
  check("--dry-run shows before -> after with dry_run:true and does NOT write",
    dry.code === 0 && dry.doc?.data?.dry_run === true && dry.doc?.data?.after?.includes("dryword=5")
      && String(dry.doc?.meta?.note ?? "").includes("nothing was written")
      && JSON.stringify((await api("/api/cockpit/voice-hotwords")).body.fixed) === JSON.stringify(stableBefore),
    JSON.stringify({ dry_run: dry.doc?.data?.dry_run, after: dry.doc?.data?.after }));

  // ── CAS conflict: a stale expected is refused 409/conflict, nothing overwritten ──
  const stale = await api("/api/cockpit/voice-hotwords", {
    method: "PUT", body: JSON.stringify({ words: ["OVERWRITE=5"], expected: ["STALE=5"] }),
  });
  check("PUT with a stale `expected` answers 409 code:conflict", stale.status === 409 && stale.body?.code === "conflict",
    JSON.stringify({ status: stale.status, error: stale.body?.error, code: stale.body?.code }));
  check("a conflict did not overwrite the settings-page value",
    JSON.stringify((await api("/api/cockpit/voice-hotwords")).body.fixed) === JSON.stringify(stableBefore));
  const noExpected = await api("/api/cockpit/voice-hotwords", {
    method: "PUT", body: JSON.stringify({ words: [] }),
  });
  check("PUT without `expected` is bad_request", noExpected.status === 400 && noExpected.body?.error === "bad_request",
    JSON.stringify(noExpected.body));

  // The operator's rule is about the CLI, not just the route: a 409 must make the CLI exit non-zero
  // and print a failure, never a before -> after receipt that reads as a successful write. Drive the
  // real CLI against a local endpoint that injects one 409, leaving the real server untouched.
  const conflictFixed = (await api("/api/cockpit/voice-hotwords")).body.fixed;
  const conflictStub = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") {
      res.writeHead(200);
      res.end(JSON.stringify({ schema_version: 2, fixed: conflictFixed }));
      return;
    }
    if (req.method === "PUT") {
      req.resume();
      req.on("end", () => {
        res.writeHead(409);
        res.end(JSON.stringify({ error: "conflict", code: "conflict", before: conflictFixed,
          message: "injected CLI CAS conflict" }));
      });
      return;
    }
    res.writeHead(405);
    res.end("{}");
  });
  await new Promise<void>((r) => conflictStub.listen(0, "127.0.0.1", r));
  const stubPort = (conflictStub.address() as { port: number }).port;
  const cliConflict = await cliAsync(["voice-hotwords", "add", "conflict=5"], {
    extra: { HERMES_STUDIO_ENDPOINT: `http://127.0.0.1:${stubPort}` },
  });
  await new Promise<void>((r) => conflictStub.close(() => r()));
  check("a CLI write that gets 409/conflict exits non-zero, reports code:conflict and never claims success",
    cliConflict.code !== 0 && cliConflict.doc?.success === false && cliConflict.doc?.error?.code === "conflict"
      && !/voice hotwords:.*->/.test(cliConflict.stderr) && !/wrote|successfully/i.test(cliConflict.stderr),
    JSON.stringify({ code: cliConflict.code, error: cliConflict.doc?.error, stderr: cliConflict.stderr.slice(0, 160) }));

  // ── effective=1 reuses the ASR engine + dictation context ──
  const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "vh-qa-effective" }) });
  sid = String(made.body?.id ?? "");
  await api(`/api/sessions/${sid}`, { method: "DELETE" }); // purge the row; the user rows below are a deliberately limited fixture (no live turn can append behind us)
  const dbFile = fs.readdirSync(DATA).find((f: string) => f.endsWith(".sqlite"));
  const { Store } = await import("../../packages/server/src/store/store.js");
  const store = new Store(path.join(DATA, dbFile ?? "hermes-studio.sqlite"));
  for (let i = 0; i < 3; i += 1) {
    // `rowText` reads payload.text for USER rows (agent rows carry payload.content.text instead).
    store.appendMessage({ sessionId: sid, kind: "user", payload: { text: `热词上下文 ${i}` }, createdAt: Date.now() + i });
  }
  store.close();
  // 显式学习现在要两次：第一次只记候选（不进词表），第二次才生效。
  const learnedOnce = await api("/api/voice/hotwords/learn", {
    method: "POST", body: JSON.stringify({ sessionId: sid, original: "识别成 qodercli", corrected: "kasmvnc" }),
  });
  const firstPass = cli(["voice-hotwords", "list", "--session", sid, "--effective"]);
  check("a first sighting shows up as a suggestion, not as an active word",
    learnedOnce.status === 200
      && firstPass.doc?.data?.suggested?.some((w: any) => w.word === "kasmvnc" && w.hits === 1)
      && !firstPass.doc?.data?.corrected?.some((w: any) => w.word === "kasmvnc"),
    JSON.stringify({ suggested: firstPass.doc?.data?.suggested, corrected: firstPass.doc?.data?.corrected }));
  const learned = await api("/api/voice/hotwords/learn", {
    method: "POST", body: JSON.stringify({ sessionId: sid, original: "识别成 qodercli", corrected: "kasmvnc" }),
  });
  const eff = cli(["voice-hotwords", "list", "--session", sid, "--effective"]);
  check("--effective returns fixed + words[]{word,weight,origin} + dynamic + corrected + contextTurns + context",
    learned.status === 200 && Array.isArray(eff.doc?.data?.fixed) && Array.isArray(eff.doc?.data?.words)
      && Array.isArray(eff.doc?.data?.dynamic) && Array.isArray(eff.doc?.data?.corrected)
      && Array.isArray(eff.doc?.data?.suggested)
      && typeof eff.doc?.data?.contextTurns === "number"
      && Array.isArray(eff.doc?.data?.context) && eff.doc?.data?.contextTurns >= 3
      && eff.doc?.data?.words?.some((w: any) => w.origin === "fixed")
      && eff.doc?.data?.words?.some((w: any) => w.origin === "corrected" && w.word === "kasmvnc" && w.weight === 4)
      && eff.doc?.data?.corrected?.some((w: any) => w.word === "kasmvnc")
      && eff.doc?.data?.context?.some((c: any) => String(c.text).includes("热词上下文"))
      && eff.doc?.data?.dynamic?.some((w: any) => String(w.word).includes("热词上下文")),
    JSON.stringify({ fixed: eff.doc?.data?.fixed, words: eff.doc?.data?.words?.length, corrected: eff.doc?.data?.corrected, turns: eff.doc?.data?.contextTurns }));

  // ── an AGENT identity can write (no operator-only gate) ──
  // A FRESH live session: the --effective fixture above was deliberately closed (cold, no pid).
  const agentMade = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "vh-qa-agent" }) });
  agentSid = String(agentMade.body?.id ?? "");
  let pid = 0;
  for (let i = 0; i < 60 && !pid; i += 1) {
    const r = (await api("/api/sessions")).body.live?.find((s: any) => s.id === agentSid);
    if (r?.status === "ready" && r?.pid) pid = r.pid;
    else await sleep(200);
  }
  if (pid) {
    const ps = execFileSync("ps", ["eww", "-p", String(pid)], { encoding: "utf8" });
    const e: Record<string, string> = {};
    for (const kv of ps.split(/\s+/)) {
      const at = kv.indexOf("=");
      if (at > 0 && kv.startsWith("HERMES_STUDIO_COCKPIT_")) e[kv.slice(0, at)] = kv.slice(at + 1);
    }
    check("the agent session carries a cockpit token (not the operator's)", Boolean(e.HERMES_STUDIO_COCKPIT_TOKEN)
      && e.HERMES_STUDIO_COCKPIT_TOKEN !== token());
    const agentWrite = cli(["voice-hotwords", "add", "agentword=3"], { extra: e });
    check("an agent cockpit token can write (no agents_may_not_write gate)",
      agentWrite.code === 0 && agentWrite.doc?.success === true && agentWrite.doc?.data?.after?.includes("agentword=3"),
      JSON.stringify(agentWrite.doc?.error ?? agentWrite.doc?.data?.after));
    const agentList = cli(["voice-hotwords", "list"], { extra: e });
    check("an agent cockpit token can read back the write", agentList.code === 0
      && agentList.doc?.data?.fixed?.includes("agentword=3"), JSON.stringify(agentList.doc?.data?.fixed));
  } else {
    check("an agent cockpit token can write (no agents_may_not_write gate)", false, "could not read the session pid");
  }
} finally {
  if (sid) { try { await api(`/api/sessions/${sid}`, { method: "DELETE" }); } catch { /* best effort */ } }
  if (agentSid) { try { await api(`/api/sessions/${agentSid}`, { method: "DELETE" }); } catch { /* best effort */ } }
  server.kill("SIGTERM");
  await sleep(200);
  if (!server.killed) server.kill("SIGKILL");
  fs.rmSync(DATA, { recursive: true, force: true });
}

console.log(`\n${pass} passed / ${fail} failed`);
process.exit(fail ? 1 : 0);

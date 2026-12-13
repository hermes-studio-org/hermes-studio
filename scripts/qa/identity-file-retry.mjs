// #106 follow-up: the identity file is written on the FAR side of a process boundary, so a tool
// process that reads it once can be a second ahead of the write — the exact shape of
// "`session send` → no_identity" right after a cockpit restart. This suite drives the real
// `bin/cli.mjs` against a temp HOME and a stub cockpit, and pins four behaviours:
//
//   1. a file that appears 700ms after the CLI starts is still FOUND (retry works);
//   2. a half-written file is "not yet", not "give up" — it is retried and the complete file wins;
//   3. a file that never appears still answers `no_identity`, but now names the REAL path it tried
//      and hands over a paste-able next step (the old text printed a template + told the agent to
//      keep notes);
//   4. a plain shell (no session markers at all) does NOT wait — there is nothing racing it.
//
//   node scripts/qa/identity-file-retry.mjs
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CLI = path.join(ROOT, "bin/cli.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

// ---- a stub cockpit: any GET answers a schema_version document and is counted ----------------
let hits = 0;
const stub = createServer((req, res) => {
  hits += 1;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ schema_version: 3, stub: true, path: req.url }));
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const STUB = `http://127.0.0.1:${stub.address().port}`;

const HOME = mkdtempSync(path.join(tmpdir(), "hs-identity-"));
const DIR = path.join(HOME, ".hermes-studio", "cockpit");
mkdirSync(DIR, { recursive: true });
const SESSION_ID = "local-identity-retry-qa";

/** A clean tool-process environment: HOME is the temp dir, the session marker is set, and none of
 *  the three cockpit variables survive from this (agent) process. */
const env = (extra = {}) => {
  const e = { ...process.env, HOME, HERMES_SESSION_CHAT_ID: SESSION_ID, ...extra };
  delete e.HERMES_STUDIO_COCKPIT_ENDPOINT;
  delete e.HERMES_STUDIO_COCKPIT_TOKEN;
  delete e.HERMES_STUDIO_COCKPIT_SESSION;
  delete e.HERMES_STUDIO_DATA;
  delete e.HERMES_STUDIO_PORT;
  delete e.HERMES_STUDIO_IDENTITY_WAIT_MS;
  delete e.HERMES_SESSION_ID;
  delete e.HERMES_STUDIO_SESSION_ROLE;
  return { ...e, ...extra };
};
const run = (e, args = ["capabilities"]) => new Promise((res) => {
  const started = Date.now();
  execFile(process.execPath, [CLI, ...args], { env: e, timeout: 20_000 }, (err, stdout, stderr) => {
    let json = null;
    try { json = JSON.parse(stdout); } catch { /* not a JSON answer */ }
    res({ code: err ? (err.code ?? 1) : 0, json, stdout, stderr, ms: Date.now() - started });
  });
});
const identity = (over = {}) => JSON.stringify({
  endpoint: STUB, token: "tok-" + SESSION_ID, session: "cockpit-row-id", bin: CLI, agentSessionId: SESSION_ID, at: Date.now(), ...over,
});

// ---------------------------------------------------------------- 1. the file lands late
console.log("\n[1] a file written 700ms after the CLI started is still found");
{
  const file = path.join(DIR, `${SESSION_ID}.json`);
  const timer = setTimeout(() => writeFileSync(file, identity()), 700);
  const before = hits;
  const r = await run(env());
  clearTimeout(timer);
  check("the CLI succeeds instead of answering no_identity", r.code === 0 && r.json?.success === true,
    `code=${r.code} err=${JSON.stringify(r.json?.error ?? null).slice(0, 160)}`);
  check("…by actually reaching the cockpit it found", hits > before, `stub hits ${before} → ${hits}`);
  check("…after waiting (not before the file existed)", r.ms >= 700, `${r.ms}ms`);
}

// ---------------------------------------------------------------- 2. half-written is "not yet"
console.log("\n[2] a half-written file is retried, then the complete one wins");
{
  const file = path.join(DIR, `${SESSION_ID}.json`);
  writeFileSync(file, identity().slice(0, 40)); // truncated JSON: parse throws
  const timer = setTimeout(() => writeFileSync(file, identity({ session: "second-try" })), 600);
  const r = await run(env());
  clearTimeout(timer);
  check("a truncated file does not end the lookup", r.code === 0 && r.json?.success === true,
    `code=${r.code} err=${JSON.stringify(r.json?.error ?? null).slice(0, 160)}`);
  check("…and the wait covered the rewrite", r.ms >= 600, `${r.ms}ms`);
}

// ---------------------------------------------------------------- 3. never appears → honest error
console.log("\n[3] a file that never appears answers no_identity naming the REAL path");
{
  writeFileSync(path.join(DIR, `${SESSION_ID}.json`), ""); // empty = unusable forever
  const r = await run(env());
  const msg = String(r.json?.error?.message ?? "");
  const wanted = path.join(DIR, `${SESSION_ID}.json`);
  check("still the stable no_identity code", r.code !== 0 && r.json?.error?.code === "no_identity",
    JSON.stringify(r.json?.error?.code));
  check("the message quotes the absolute path it tried", msg.includes(wanted), msg.slice(0, 200));
  const handoff = msg.split("repeat the command: ")[1]?.split(" From a plain shell instead")[0]?.trim() ?? "";
  check("…and offers a paste-able next step", handoff.startsWith("eval \"$(node -e "), handoff.slice(0, 120));
  check("…without the old 'keep your own notes' advice", !/keep your own notes/i.test(msg));
  check("…after waiting a bounded time, not forever", r.ms < 6000, `${r.ms}ms`);
  // "paste-able" is only true if it runs: write a real file, then execute that exact line in bash.
  writeFileSync(path.join(DIR, `${SESSION_ID}.json`), identity({ token: "tok-from-handoff" }));
  const sh = await new Promise((res) => execFile("/bin/bash",
    ["-c", `${handoff}; printf 'EP=%s TOKEN=%s SESSION=%s' "$HERMES_STUDIO_COCKPIT_ENDPOINT" "$HERMES_STUDIO_COCKPIT_TOKEN" "$HERMES_STUDIO_COCKPIT_SESSION"`],
    { env: { HOME, PATH: process.env.PATH }, timeout: 10_000 }, (err, stdout) => res({ err: err?.message, stdout })));
  check("…and that line really exports the three variables when run", /EP=\S+ TOKEN=tok-from-handoff SESSION=\S+/.test(sh.stdout ?? ""),
    sh.err ?? sh.stdout);
}

// ---------------------------------------------------------------- 4. a shell does not wait
console.log("\n[4] a plain shell (no session markers) fails fast and says why");
{
  const e = env();
  delete e.HERMES_SESSION_CHAT_ID;
  const r = await run(e);
  const msg = String(r.json?.error?.message ?? "");
  check("no_identity", r.code !== 0 && r.json?.error?.code === "no_identity", JSON.stringify(r.json?.error?.code));
  check("…immediately (nothing is racing a human's shell)", r.ms < 1200, `${r.ms}ms`);
  check("…and the message says it carries no session markers", /none of HERMES_SESSION_CHAT_ID/.test(msg), msg.slice(0, 160));
}

stub.close();
console.log(`\nidentity-file-retry: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

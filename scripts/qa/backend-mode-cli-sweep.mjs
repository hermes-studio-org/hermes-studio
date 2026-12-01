// QA: CLI `backend list` / `backend mode` against a real isolated server.
//
//   HERMES_STUDIO_BASE=http://127.0.0.1:8912 \
//   HERMES_STUDIO_DATA=/tmp/isolated-data \
//   node scripts/qa/backend-mode-cli-sweep.mjs
//
// The server must be a throwaway instance on its own port + data dir. The sweep seeds a mock backend
// row, starts ONE mock session so the row has a real handshake cache (the ONLY source of mode ids),
// then drives the real CLI binary as a clean-env operator subprocess. No live port is touched.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BASE = (process.env.HERMES_STUDIO_BASE ?? process.env.HERMES_STUDIO_ENDPOINT ?? "").replace(/\/+$/, "");
const DATA = process.env.HERMES_STUDIO_DATA ?? "";
if (!BASE || !DATA) {
  console.error("FAIL  set HERMES_STUDIO_BASE and HERMES_STUDIO_DATA to the ISOLATED instance");
  process.exit(2);
}
const TOKEN = readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const api = async (method, p, body) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep raw */ }
  return { status: res.status, json, text };
};

/** Clean env: strip inherited cockpit/session identity so the CLI cannot silently address live. */
function cliEnv(asAgent = false) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^HERMES_STUDIO_COCKPIT_/.test(k) || /^HERMES_SESSION_/.test(k)
      || k === "HERMES_STUDIO_SESSION_ROLE" || /^AGENTUS_COCKPIT/.test(k)
      || /^AGENTUS_SESSION/.test(k) || /^AGENTUS_/.test(k)) delete env[k];
  }
  env.HERMES_STUDIO_DATA = DATA;
  env.HERMES_STUDIO_BASE = BASE;
  env.HERMES_STUDIO_ENDPOINT = BASE;
  env.HERMES_STUDIO_PORT = new URL(BASE).port || "80";
  if (asAgent) {
    env.HERMES_STUDIO_COCKPIT_ENDPOINT = BASE;
    env.HERMES_STUDIO_COCKPIT_TOKEN = "qa-only-not-a-real-secret";
    env.HERMES_STUDIO_COCKPIT_SESSION = "qa-agent-session";
    env.HERMES_SESSION_ID = "qa-agent-session";
    env.HERMES_SESSION_CHAT_ID = "qa-agent-session";
    env.HERMES_STUDIO_SESSION_ROLE = "agent";
  }
  return env;
}
const run = (args, { asAgent = false, launcher = false } = {}) => {
  const bin = launcher ? path.join(ROOT, "bin/hermes-studio.mjs") : path.join(ROOT, "bin/cli.mjs");
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd: ROOT, env: cliEnv(asAgent), encoding: "utf8", timeout: 30_000, input: "",
  });
  let json = null;
  try { json = JSON.parse(r.stdout.trim()); } catch { /* human text on stdout is itself a failure */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json, error: r.error };
};
const codeOf = (r) => r.json?.error?.code ?? null;

const health = await api("GET", "/healthz");
check("isolated server is healthy", health.status === 200 && health.json?.ok === true, JSON.stringify(health.json ?? health.text.slice(0, 100)));

const id = `qa-mode-cli-${Date.now()}`;
const mockAgent = path.join(ROOT, "packages/server/mock/agent.mjs");
const seeded = await api("POST", "/api/backends", {
  id, label: "QA backend mode CLI", kind: "mock", cmd: process.execPath,
  args: [mockAgent], env: { QA_KEEP: "keep-me" }, home: "", profile: "qa-profile",
  cwd: tmpdir(), notes: "qa: backend mode cli sweep", nativePlanSource: "none",
  defaultMode: null,
});
check("seed backend row created", seeded.status === 201, `status=${seeded.status} ${seeded.text.slice(0, 120)}`);
let sessionId = null;
const rowOf = async () => (await api("GET", `/api/backends/${encodeURIComponent(id)}`)).json;
/** GET /api/backends/:id projects `home` to plan.home, so before/after GETs can't detect a
 *  regression that writes that projection back. Read the raw SQLite row too. */
const rawRow = () => {
  const db = new DatabaseSync(path.join(DATA, "hermes-studio.sqlite"));
  try { return db.prepare("select home, default_mode, env, cmd from backends where id = ?").get(id); }
  finally { db.close(); }
};
try {
  // A handshake is mandatory: it is the only source of valid mode ids for this row.
  const s = await api("POST", "/api/sessions", { backend: id, cwd: mkdtempSync(path.join(tmpdir(), "hs-cli-")), title: "backend mode CLI sweep" });
  sessionId = s.json?.id ?? null;
  check("mock session created for handshake", s.status === 201 && Boolean(sessionId), `status=${s.status} ${s.text.slice(0, 120)}`);
  let row = null;
  for (let i = 0; i < 40; i += 1) {
    await sleep(500);
    row = await rowOf();
    if ((row?.handshake?.modes?.available ?? []).length) break;
  }
  const available = row?.handshake?.modes?.available ?? [];
  const names = row?.handshake?.modes?.names ?? {};
  check("row has a real handshake mode cache", available.length > 0, JSON.stringify(available));
  const pick = available[0];

  const caps = await run(["capabilities"]);
  const namesInCaps = (caps.json?.data?.commands ?? []).map((c) => c.name);
  check("capabilities advertises backend list/mode", namesInCaps.includes("backend list") && namesInCaps.includes("backend mode"), namesInCaps.filter((n) => n.startsWith("backend")).join(","));

  const listed = await run(["backend", "list"]);
  const found = (listed.json?.data?.backends ?? []).find((b) => b.id === id);
  check("backend list (operator) succeeds and shows this row", listed.status === 0 && listed.json?.success === true && Boolean(found), `status=${listed.status} err=${codeOf(listed)}`);
  check("list modes come from THIS row's handshake cache, not hardcoded", JSON.stringify(found?.availableModes ?? []) === JSON.stringify(available.map((m) => ({ id: m, name: names[m] ?? null }))), JSON.stringify(found?.availableModes ?? []));

  const bad = await run(["backend", "mode", id, `no_such_mode_${Date.now()}`]);
  check("unknown mode is refused with invalid_mode", bad.status !== 0 && codeOf(bad) === "invalid_mode", `status=${bad.status} code=${codeOf(bad)}`);

  const missing = await run(["backend", "mode", `no-such-backend-${Date.now()}`, pick]);
  check("unknown backend id maps to a stable code, not the server's English sentence",
    missing.status !== 0 && codeOf(missing) === "backend_not_found", `status=${missing.status} code=${codeOf(missing)}`);

  const before = await rowOf();
  const rawBefore = rawRow();
  const wrote = await run(["backend", "mode", id, pick]);
  check("backend mode writes a cached mode", wrote.status === 0 && wrote.json?.success === true && wrote.json?.data?.after === pick && wrote.json?.data?.before === null,
    `status=${wrote.status} before=${wrote.json?.data?.before} after=${wrote.json?.data?.after} err=${codeOf(wrote)}`);
  const after = await rowOf();
  const rawAfter = rawRow();
  check("write is read back from the server", after?.defaultMode === pick, `defaultMode=${JSON.stringify(after?.defaultMode)}`);
  check("raw SQLite home/env/cmd survive (GET projection was NOT written back)",
    rawBefore?.home === rawAfter?.home && rawBefore?.env === rawAfter?.env && rawBefore?.cmd === rawAfter?.cmd,
    `home ${JSON.stringify(rawBefore?.home)}→${JSON.stringify(rawAfter?.home)} env ${JSON.stringify(rawBefore?.env)}→${JSON.stringify(rawAfter?.env)}`);
  const keep = ["cmd", "args", "env", "home", "profile", "cwd", "notes", "nativePlanSource", "builtin"];
  const lost = keep.filter((k) => JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k]));
  check("PATCH preserved all other row fields", lost.length === 0, `lost=${lost.join(",") || "none"}`);
  check("handshake evidence survives a mode write", Boolean(after?.handshake?.at) && JSON.stringify(after?.handshake?.modes ?? null) === JSON.stringify(before?.handshake?.modes ?? null), `at=${after?.handshake?.at}`);

  const stale = "stale_mode_qa";
  await api("PATCH", `/api/backends/${encodeURIComponent(id)}`, { defaultMode: stale });
  const staleRefused = await run(["backend", "mode", id, stale]);
  check("a stale stored mode is never accepted as an explicit pick", staleRefused.status !== 0 && codeOf(staleRefused) === "invalid_mode", `status=${staleRefused.status} code=${codeOf(staleRefused)}`);
  const cleared = await run(["backend", "mode", id, "--clear"]);
  check("--clear writes null and prints before->after", cleared.status === 0 && cleared.json?.data?.before === stale && cleared.json?.data?.after === null,
    `status=${cleared.status} before=${cleared.json?.data?.before} after=${cleared.json?.data?.after}`);
  check("--clear was persisted", (await rowOf())?.defaultMode == null, `defaultMode=${JSON.stringify((await rowOf())?.defaultMode)}`);

  const agentList = await run(["backend", "list"], { asAgent: true });
  const agentWrite = await run(["backend", "mode", id, pick], { asAgent: true });
  const agentTypo = await run(["backend", "listt"], { asAgent: true });
  check("in-session agent is refused on backend list", agentList.status !== 0 && codeOf(agentList) === "agents_may_not_configure_backend", `status=${agentList.status} code=${codeOf(agentList)}`);
  check("in-session agent is refused on backend mode", agentWrite.status !== 0 && codeOf(agentWrite) === "agents_may_not_configure_backend", `status=${agentWrite.status} code=${codeOf(agentWrite)}`);
  check("in-session agent gets the same code even for an unknown backend verb", agentTypo.status !== 0 && codeOf(agentTypo) === "agents_may_not_configure_backend", `status=${agentTypo.status} code=${codeOf(agentTypo)}`);

  const launcher = await run(["backend", "list"], { launcher: true });
  check("launcher path knows the backend noun", launcher.status === 0 && launcher.json?.success === true, `status=${launcher.status} err=${codeOf(launcher)}`);

  const bare = await run(["backend"]);
  check("bare `backend` prints usage and exits 0", bare.status === 0 && bare.stderr.includes("OPERATOR ONLY"), `status=${bare.status}`);
} finally {
  if (sessionId) await api("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}`).catch(() => {});
  await api("DELETE", `/api/backends/${encodeURIComponent(id)}`).catch(() => {});
}
console.log(`\n${pass} passed / ${fail} failed`);
process.exit(fail ? 1 : 0);

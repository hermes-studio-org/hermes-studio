// #163 — on a fresh install, cockpit/secretary delivery works WITHOUT toggling settings; an explicit
// off still refuses (and survives a restart).
//
// Run: node scripts/qa/cockpit-send-default-e2e.mjs
import { execFileSync, spawn } from "node:child_process";
import { createServer as createTcp } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const BIN = path.join(ROOT, "bin/hermes-studio.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `  — ${detail}` : ""}`);
};
const freePort = () => new Promise((res, rej) => {
  const s = createTcp();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
});

const PORT = await freePort();
const DATA = mkdtempSync(path.join(tmpdir(), "agentus-send-default-"));
const BASE = `http://127.0.0.1:${PORT}`;
let proc, log = "";
const start = async () => {
  log = "";
  proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
    detached: true, cwd: ROOT,
    env: { ...process.env, NODE_ENV: "development", HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA,
      HERMES_STUDIO_REPLY_QUIET_MS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => { log += String(d); });
  proc.stderr.on("data", (d) => { log += String(d); });
  for (let i = 0; i < 120 && !log.includes(`0.0.0.0:${PORT}`); i += 1) await sleep(150);
  if (!log.includes(`0.0.0.0:${PORT}`)) throw new Error(`server never came up:\n${log.slice(-1200)}`);
};
const stop = () => { try { process.kill(-proc.pid, "SIGTERM"); } catch { /* gone */ } };
process.on("exit", () => { try { stop(); } catch { /* gone */ } });

const token = () => readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
const api = async (p, init = {}) => {
  const r = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}`, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
// Tests must not inherit the Hermes/Studio cockpit identity of the shell that launched them
// (STUDIO_COCKPIT_* wins over HERMES_STUDIO_COCKPIT_* inside the CLI and would point at live :8788).
const cleanEnv = () => {
  const e = { ...process.env };
  for (const k of Object.keys(e)) {
    if (k.startsWith("STUDIO_COCKPIT_") || k.startsWith("HERMES_STUDIO_COCKPIT_")
      || k === "HERMES_STUDIO_ENDPOINT" || k === "HERMES_STUDIO_DATA" || k === "HERMES_STUDIO_PORT") delete e[k];
  }
  return e;
};
const cli = (env, args) => {
  try {
    const out = execFileSync(process.execPath, [BIN, ...args], {
      cwd: ROOT, env: { ...cleanEnv(), ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, doc: JSON.parse(out), stderr: "" };
  } catch (e) {
    const out = String(e.stdout ?? "");
    return { code: e.status ?? -1, doc: out ? JSON.parse(out) : null, stderr: String(e.stderr ?? "") };
  }
};
const identityOf = (pid) => {
  const env = execFileSync("ps", ["eww", "-p", String(pid)], { encoding: "utf8" });
  const found = {};
  for (const kv of env.split(/\s+/)) {
    const at = kv.indexOf("=");
    if (at > 0 && /^(STUDIO_COCKPIT_|HERMES_STUDIO_COCKPIT_)/.test(kv)) found[kv.slice(0, at)] = kv.slice(at + 1);
  }
  return found;
};
const mkSession = async (title) => {
  const made = await api("/api/sessions", { method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title }) });
  const id = made.body?.id;
  if (!id) throw new Error(`could not create ${title}: ${JSON.stringify(made.body)}`);
  for (let i = 0; i < 80; i += 1) {
    const row = ((await api("/api/sessions")).body?.live ?? []).find((s) => s.id === id);
    if (row?.status === "ready" && row.pid) return row;
    await sleep(250);
  }
  throw new Error(`${title} never reached ready`);
};

try {
  await start();

  // ---- fresh install: default ON, delivery accepted without any PUT /settings --------------------
  const s0 = await api("/api/settings");
  check("fresh install GET /api/settings has agent.cockpitSend === true (#163)",
    s0.body?.agent?.cockpitSend === true, JSON.stringify(s0.body?.agent));
  const A = await mkSession("新装派活A");
  const asA = identityOf(A.pid);
  check("fixture: dispatcher carries cockpit identity", Boolean(asA.HERMES_STUDIO_COCKPIT_SESSION),
    JSON.stringify(Object.keys(asA)));
  const B = await mkSession("新装目标B");
  const brief = "全新安装不点设置直接投递";
  const sent = cli(asA, ["session", "send", B.id, `[hold:500] ${brief}`]);
  check("fresh install: cross-session send succeeds WITHOUT enabling cockpitSend",
    sent.code === 0 && sent.doc?.data?.delivered === true,
    sent.stderr || JSON.stringify(sent.doc?.data ?? sent.doc));
  let got = false;
  for (let i = 0; i < 30 && !got; i += 1) {
    const msgs = (await api(`/api/cockpit/messages?id=${B.id}&tail=20`)).body?.messages ?? [];
    got = msgs.some((m) => String(m?.text ?? m?.payload?.text ?? "").includes(brief));
    if (!got) await sleep(150);
  }
  check("…and the message really landed in the target transcript", got);

  // ---- explicit opt-out refuses and survives a restart -------------------------------------------
  await api("/api/settings", { method: "PUT", body: JSON.stringify({ agent: { cockpitSend: false } }) });
  const C = await mkSession("关闭后目标C");
  const refused = cli(asA, ["session", "send", C.id, "should be refused"]);
  check("explicitly disabled: send is refused with sends_disabled",
    refused.code !== 0 && /sends_disabled/.test(JSON.stringify(refused.doc)),
    JSON.stringify(refused.doc));
  stop();
  await sleep(500);
  await start();
  const s1 = await api("/api/settings");
  check("explicit false survives a server restart (not force-overwritten to true)",
    s1.body?.agent?.cockpitSend === false, JSON.stringify(s1.body?.agent));
  const D = await mkSession("重启后目标D");
  // After restart, A's agent process was reaped, but operator-mode CLI can still exercise the gate;
  // use a fresh session identity for a real ensure_session refusal.
  const E = await mkSession("重启后派活E");
  const asE = identityOf(E.pid);
  const refused2 = cli(asE, ["session", "send", D.id, "still disabled after restart"]);
  check("after restart with explicit false, send still answers sends_disabled",
    refused2.code !== 0 && /sends_disabled/.test(JSON.stringify(refused2.doc)),
    JSON.stringify(refused2.doc));
} finally {
  stop();
}
console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

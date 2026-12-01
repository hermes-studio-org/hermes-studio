import "../../packages/shared/src/env-alias.mjs"; // env-alias: mirror legacy AGENTUS_* -> HERMES_STUDIO_*
// #127 — session messages 完整读取模式：默认一字不变 + 显式 --full。
//
// 两部分证据：
//   A 纯函数（无需实例）：默认 40/600 钳制、--full 放开、chars 账目、env 覆盖/非法回退、capabilities 文案；
//   B 端到端（自起隔离实例）：自己 spawn 服务器（随机端口 + 临时数据目录，绝不碰 live :8788），
//     用真实 Store 灌 2105 行（> 旧的 2000 行硬上限），再通过真实 CLI 验证完整读取、角色过滤、
//     --full --tail 冲突，以及默认路径仍然只读 2000 行以内。
//
//   cd worktrees/agentus-docs
//   node_modules/.bin/tsx scripts/qa/messages-full-sweep.mts
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  capabilities, MESSAGE_CHARS, MESSAGES_TAIL_MAX, messageChars, messagesTailMax, tailMessages,
} from "../../packages/server/src/cockpit/api.js";
import { Store } from "../../packages/server/src/store/store.js";
import type { StoredMessage } from "../../packages/shared/src/index.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = path.join(REPO, "bin/hermes-studio.mjs");
const PORT = Number(process.env.MSG_FULL_PORT ?? 8919);
const BASE = `http://127.0.0.1:${PORT}`;
const TOTAL = 2105;                 // deliberately > the old 2000-row source window
const LONG = "X".repeat(1200);      // deliberately > MESSAGE_CHARS
// QA must assert the SHIPPED budgets, not whatever a prior shell exported. env-alias mirrors
// legacy AGENTUS_* into HERMES_STUDIO_* at import time, so clear both spellings here.
for (const k of ["HERMES_STUDIO_MESSAGES_TAIL_MAX", "HERMES_STUDIO_MESSAGE_CHARS",
  "AGENTUS_MESSAGES_TAIL_MAX", "AGENTUS_MESSAGE_CHARS"]) delete process.env[k];
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass += 1; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ""}`); }
  else { fail += 1; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ""}`); }
};
const sumChars = (rows: readonly { text: string }[]): number => rows.reduce((n, r) => n + r.text.length, 0);
const withEnv = (name: string, value: string | undefined, fn: () => void): void => {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { fn(); } finally { if (prev === undefined) delete process.env[name]; else process.env[name] = prev; }
};

// ───────────────────────────────────────────────────────────── A. 纯函数：默认不变、full 放开、账目真实
{
  const rows: StoredMessage[] = Array.from({ length: 45 }, (_, i) => ({
    seq: i + 1, sessionId: "unit", kind: i % 3 === 0 ? "agent" : "user",
    payload: { content: { text: i === 44 ? LONG : `row-${i}` } }, createdAt: i + 1,
  })) as StoredMessage[];

  const dft = tailMessages(rows, 500);
  check("A default --tail 500 still clamps to 40 with capped:true",
    dft.rows.length === MESSAGES_TAIL_MAX && dft.meta.capped === true && dft.meta.returned === 40,
    `returned=${dft.rows.length} capped=${dft.meta.capped}`);
  check("A default still cuts each message to 600 (599 + ellipsis)",
    dft.rows.at(-1)?.text.length === MESSAGE_CHARS && dft.rows.at(-1)?.truncated === true,
    `len=${dft.rows.at(-1)?.text.length} truncated=${dft.rows.at(-1)?.truncated}`);
  check("A default meta.chars is the exact sum of returned text lengths",
    dft.meta.chars === sumChars(dft.rows), `chars=${dft.meta.chars} sum=${sumChars(dft.rows)}`);

  const full = tailMessages(rows, 500, undefined, true);
  check("A --full takes the WHOLE pool, ignoring the tail max",
    full.rows.length === 45 && full.meta.returned === 45 && full.meta.capped === false && full.meta.full === true,
    `returned=${full.rows.length} capped=${full.meta.capped}`);
  check("A --full keeps the long message whole and never reports truncated",
    full.rows.at(-1)?.text === LONG && full.rows.every((r) => r.truncated === false),
    `len=${full.rows.at(-1)?.text.length} truncated=${full.rows.filter((r) => r.truncated).length}`);
  check("A --full meta.chars is the exact sum of returned text lengths",
    full.meta.chars === sumChars(full.rows), `chars=${full.meta.chars} sum=${sumChars(full.rows)}`);

  const agent = tailMessages(rows, 10, "agent", true);
  check("A --full --role filters FIRST, then returns every match",
    agent.rows.length === 15 && agent.meta.filtered === 15 && agent.rows.every((r) => r.kind === "agent"),
    `returned=${agent.rows.length} filtered=${agent.meta.filtered}`);

  withEnv("HERMES_STUDIO_MESSAGES_TAIL_MAX", "5", () => {
    const capped = tailMessages(rows, 500);
    check("A env HERMES_STUDIO_MESSAGES_TAIL_MAX=5 moves the default cap",
      messagesTailMax() === 5 && capped.rows.length === 5 && capped.meta.capped === true,
      `max=${messagesTailMax()} returned=${capped.rows.length}`);
    check("A capabilities reports the EFFECTIVE cap, not a stale 40",
      String((capabilities(false).truncation as Record<string, string>).tail).includes("at most 5 messages"));
  });
  withEnv("HERMES_STUDIO_MESSAGE_CHARS", "10", () => {
    const cut = tailMessages(rows, 10);
    check("A env HERMES_STUDIO_MESSAGE_CHARS=10 moves the per-message cut",
      messageChars() === 10 && cut.rows.at(-1)?.text.length === 10 && cut.rows.at(-1)?.truncated === true,
      `chars=${messageChars()} len=${cut.rows.at(-1)?.text.length}`);
    check("A capabilities reports the EFFECTIVE message budget",
      String((capabilities(false).truncation as Record<string, string>).messages).includes("cut to 10 characters"));
  });
  withEnv("HERMES_STUDIO_MESSAGES_TAIL_MAX", " 7 ", () => {
    check("A env values are trimmed (positive integers only)", messagesTailMax() === 7, String(messagesTailMax()));
  });
  let bad = 0;
  for (const raw of ["0", "-3", "abc", "1e3", "Infinity", "", "  "]) {
    withEnv("HERMES_STUDIO_MESSAGES_TAIL_MAX", raw, () => {
      withEnv("HERMES_STUDIO_MESSAGE_CHARS", raw, () => {
        if (messagesTailMax() === MESSAGES_TAIL_MAX && messageChars() === MESSAGE_CHARS) bad += 1;
      });
    });
  }
  check("A 7 invalid env values all fall back to the shipped defaults", bad === 7, `${bad}/7`);
  withEnv("HERMES_STUDIO_MESSAGES_TAIL_MAX", "3", () => {
    check("A env cap does NOT box --full in", tailMessages(rows, 500, undefined, true).rows.length === 45);
  });

  const caps = capabilities(false);
  const cmd = (caps.commands as { name: string; args: string[]; returns: string }[]).find((c) => c.name === "session messages");
  check("A capabilities advertises --full as the explicit full-read exit",
    Boolean(cmd?.args.includes("--full")) && String(cmd?.returns).includes("--full")
      && String((caps.truncation as Record<string, string>).messages).includes("--full"),
    JSON.stringify(cmd?.args));
}

// ───────────────────────────────────────────────────────────── B. 端到端：自起隔离实例，真实 CLI + 2105 行
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "agentus-msgfull-127-"));
const serverEnv: Record<string, string | undefined> = { ...process.env };
for (const k of [
  "HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE",
  "HERMES_STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_BIN",
]) delete serverEnv[k];
Object.assign(serverEnv, {
  HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_PASSWORD: "qa-127",
  HERMES_STUDIO_TITLE: "msgfull-qa", NODE_ENV: "development",
});
const server = spawn(process.execPath, [path.join(REPO, "node_modules/tsx/dist/cli.mjs"), "packages/server/src/index.ts"], {
  cwd: REPO, env: serverEnv, stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout?.on("data", (b: Buffer) => { log += b.toString(); });
server.stderr?.on("data", (b: Buffer) => { log += b.toString(); });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const api = async (p: string, init: RequestInit = {}): Promise<{ status: number; body: any }> => {
  const token = fs.readFileSync(path.join(DATA, "auth.token"), "utf8").trim();
  const r = await fetch(`${BASE}${p}`, {
    ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
const cli = (args: string[]): { code: number; doc: any } => {
  const clean = { ...process.env };
  for (const k of [
    "HERMES_STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_BIN",
    "HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE",
  ]) delete clean[k];
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      cwd: REPO, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
      env: { ...clean, HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_ENDPOINT: BASE },
    });
    return { code: 0, doc: JSON.parse(stdout) };
  } catch (e: any) {
    const stdout = String(e.stdout ?? "");
    return { code: e.status ?? -1, doc: stdout ? JSON.parse(stdout) : null };
  }
};

let sid = "";
try {
  for (let i = 0; i < 100; i += 1) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok && fs.existsSync(path.join(DATA, "auth.token"))) break;
    } catch { /* not up yet */ }
    if (i === 99) throw new Error(`server never came up on :${PORT}\n${log.slice(-2000)}`);
    await sleep(200);
  }
  check("B isolated server is up on :8919 (never live :8788)", true, BASE);

  const made = await api("/api/sessions", {
    method: "POST", body: JSON.stringify({ backend: "mock", cwd: "/tmp", title: "msgfull-qa" }),
  });
  sid = String(made.body?.id ?? "");
  check("B made a QA session in the isolated data dir", made.status === 201 && Boolean(sid), `status=${made.status} id=${sid}`);
  // Close it before seeding so no mock turn can append rows behind our back. A COLD row is still in
  // the cockpit's scope, which is exactly what the read route uses.
  await api(`/api/sessions/${sid}`, { method: "DELETE" });

  const store = new Store(path.join(DATA, "hermes-studio.sqlite"));
  for (let i = 0; i < TOTAL; i += 1) {
    const kind = i % 7 === 0 ? "agent" : i % 7 === 1 ? "user" : "thought";
    // One long row INSIDE the old 2000-row window (proves the default cut) and one beyond it
    // (proves --full really reads past that window).
    const text = i === 1999 || i === TOTAL - 1 ? LONG : `row-${i}`;
    store.appendMessage({ sessionId: sid, kind, payload: { content: { text } }, createdAt: Date.now() + i });
  }
  const seeded = store.messagesAfter(sid, -1, TOTAL + 10).length;
  store.close();
  check("B seeded 2105 real rows through the Store", seeded === TOTAL, `stored=${seeded}`);

  const full = cli(["session", "messages", sid, "--full"]).doc;
  const frows = full?.data?.messages ?? [];
  const fmeta = full?.meta ?? {};
  check("B --full returns all 2105 rows — past the old 2000-row source cap",
    full?.success === true && frows.length === TOTAL && fmeta.returned === TOTAL && fmeta.available === TOTAL,
    `returned=${frows.length} available=${fmeta.available}`);
  check("B --full keeps the 1200-char message whole; truncated is false everywhere",
    frows.at(-1)?.text === LONG && frows.every((m: { truncated: boolean }) => m.truncated === false)
      && fmeta.full === true && fmeta.capped === false,
    `lastLen=${frows.at(-1)?.text?.length} truncated=${frows.filter((m: { truncated: boolean }) => m.truncated).length}`);
  check("B --full meta.chars equals the real text length sum",
    fmeta.chars === sumChars(frows), `chars=${fmeta.chars} sum=${sumChars(frows)}`);

  const dft = cli(["session", "messages", sid, "--tail", "500"]).doc;
  const drows = dft?.data?.messages ?? [];
  check("B default --tail 500 still clamps to 40 and reads only 2000 source rows",
    drows.length === 40 && dft.meta?.capped === true && dft.meta?.available === 2000 && dft.meta?.full === false,
    `returned=${drows.length} capped=${dft.meta?.capped} available=${dft.meta?.available}`);
  check("B default still cuts the long row to 600 and charges chars for it",
    drows.at(-1)?.text.length === 600 && drows.at(-1)?.truncated === true
      && dft.meta?.chars === sumChars(drows),
    `len=${drows.at(-1)?.text.length} chars=${dft.meta?.chars}`);

  const conflict = cli(["session", "messages", sid, "--full", "--tail", "5"]);
  check("B --full --tail 5 is bad_request (no two budgets at once)",
    conflict.code !== 0 && conflict.doc?.error?.code === "bad_request", JSON.stringify(conflict.doc?.error));
  const rawConflict = await api(`/api/cockpit/messages?id=${sid}&full=1&tail=5`);
  check("B raw REST full=1&tail=5 is bad_request too",
    rawConflict.status === 400 && rawConflict.body?.error === "bad_request", JSON.stringify(rawConflict.body));

  const agents = cli(["session", "messages", sid, "--full", "--role", "agent"]).doc;
  const arows = agents?.data?.messages ?? [];
  check("B --full --role agent filters first and returns all 301 agent rows",
    agents?.success === true && arows.length === 301 && arows.every((m: { kind: string }) => m.kind === "agent")
      && agents.meta?.filtered === 301 && agents.meta?.chars === sumChars(arows),
    `returned=${arows.length} filtered=${agents.meta?.filtered}`);

  const caps = cli(["capabilities"]).doc?.data;
  const cmd = (caps?.commands ?? []).find((c: { name: string }) => c.name === "session messages");
  check("B live capabilities reaches the agent with --full",
    (cmd?.args ?? []).includes("--full") && String(cmd?.returns).includes("--full"), JSON.stringify(cmd?.args));
} finally {
  if (sid) { try { await api(`/api/sessions/${sid}`, { method: "DELETE" }); } catch { /* best effort */ } }
  server.kill("SIGTERM");
  await sleep(200);
  if (!server.killed) server.kill("SIGKILL");
  fs.rmSync(DATA, { recursive: true, force: true });
}

console.log(`\n${pass} passed / ${fail} failed`);
process.exit(fail ? 1 : 0);

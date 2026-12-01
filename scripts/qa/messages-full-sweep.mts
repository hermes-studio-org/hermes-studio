import "../../packages/shared/src/env-alias.mjs"; // env-alias: mirror legacy AGENTUS_* -> HERMES_STUDIO_*
// v0.34.1 — session messages：默认返回最后 N 条，每条完整，不再有 600 字截断 / --full。
//
// 两部分证据：
//   A 纯函数：tail 上限、默认完整单条、角色先过滤、chars 账目、row/env 旋钮、legacy 字符 env 被忽略、
//     capabilities 不再宣传 --full。
//   B 端到端（自起隔离实例，绝不碰 live :8788）：真实 Store 灌 2105 行，真实 CLI 验默认输出里的
//     1200 字消息一字不缺，并验 --full / REST full=1 都变成 bad_request。
//
//   cd worktrees/agentus-docs
//   node_modules/.bin/tsx scripts/qa/messages-full-sweep.mts
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  capabilities, MESSAGES_TAIL_MAX, messagesTailMax, tailMessages,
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

// ───────────────────────────────────────────────────────────── A. 纯函数：默认完整、tail 是唯一预算
{
  const rows: StoredMessage[] = Array.from({ length: 45 }, (_, i) => ({
    seq: i + 1, sessionId: "unit", kind: i % 3 === 0 ? "agent" : "user",
    payload: { content: { text: i === 44 ? LONG : `row-${i}` } }, createdAt: i + 1,
  })) as StoredMessage[];

  const dft = tailMessages(rows, 500);
  check("A default --tail 500 still clamps to 40 with capped:true",
    dft.rows.length === MESSAGES_TAIL_MAX && dft.meta.capped === true && dft.meta.returned === 40,
    `returned=${dft.rows.length} capped=${dft.meta.capped}`);
  check("A default keeps the 1200-char message COMPLETE (no 600 cut)",
    dft.rows.at(-1)?.text === LONG && dft.rows.every((r) => r.truncated === false),
    `len=${dft.rows.at(-1)?.text.length} truncated=${dft.rows.filter((r) => r.truncated).length}`);
  check("A default meta.chars is the exact sum of returned text lengths",
    dft.meta.chars === sumChars(dft.rows), `chars=${dft.meta.chars} sum=${sumChars(dft.rows)}`);
  check("A meta no longer exposes the removed full mode", dft.meta.full === undefined,
    JSON.stringify(dft.meta));

  const agent = tailMessages(rows, 10, "agent");
  check("A --role filters FIRST, then returns complete matching rows",
    agent.rows.length === 10 && agent.meta.filtered === 15 && agent.rows.every((r) => r.kind === "agent")
      && agent.rows.every((r) => r.truncated === false),
    `returned=${agent.rows.length} filtered=${agent.meta.filtered}`);

  withEnv("HERMES_STUDIO_MESSAGES_TAIL_MAX", "5", () => {
    const capped = tailMessages(rows, 500);
    check("A env HERMES_STUDIO_MESSAGES_TAIL_MAX=5 moves the row cap",
      messagesTailMax() === 5 && capped.rows.length === 5 && capped.meta.capped === true,
      `max=${messagesTailMax()} returned=${capped.rows.length}`);
    check("A capabilities reports the EFFECTIVE cap, not a stale 40",
      String((capabilities(false).truncation as Record<string, string>).tail).includes("at most 5 messages"));
  });
  withEnv("HERMES_STUDIO_MESSAGES_TAIL_MAX", " 7 ", () => {
    check("A env values are trimmed (positive integers only)", messagesTailMax() === 7, String(messagesTailMax()));
  });
  let bad = 0;
  for (const raw of ["0", "-3", "abc", "1e3", "Infinity", "", "  "]) {
    withEnv("HERMES_STUDIO_MESSAGES_TAIL_MAX", raw, () => {
      if (messagesTailMax() === MESSAGES_TAIL_MAX) bad += 1;
    });
  }
  check("A 7 invalid row-cap values all fall back to the shipped default", bad === 7, `${bad}/7`);

  withEnv("HERMES_STUDIO_MESSAGE_CHARS", "10", () => {
    check("A retired HERMES_STUDIO_MESSAGE_CHARS=10 is ignored (single messages stay complete)",
      tailMessages(rows, 10).rows.at(-1)?.text === LONG,
      `len=${tailMessages(rows, 10).rows.at(-1)?.text.length}`);
  });

  const caps = capabilities(false);
  const cmd = (caps.commands as { name: string; args: string[]; returns: string }[]).find((c) => c.name === "session messages");
  check("A capabilities no longer advertises --full anywhere",
    Boolean(cmd) && !cmd!.args.includes("--full") && !String(cmd!.returns).includes("--full")
      && !String((caps.truncation as Record<string, string>).messages).includes("--full"),
    JSON.stringify(cmd?.args));
  check("A capabilities says single messages are complete",
    String((caps.truncation as Record<string, string>).messages).includes("complete text")
      && String((caps.truncation as Record<string, string>).messages).includes("no per-message character cut"));
}

// ───────────────────────────────────────────────────────────── A2. byte budget：window 要说真话
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "msgfull-bytes-"));
  const store = new Store(path.join(dir, "hermes-studio.sqlite"));
  const id = "byte-budget";
  for (let i = 0; i < 8; i += 1) {
    // 300 KB payload crosses PAGE_BYTES (256 KB); the newest row alone fills the budget.
    const text = i === 7 ? "B".repeat(300_000) : `small-${i}`;
    store.appendMessage({ sessionId: id, kind: "agent", payload: { content: { text } }, createdAt: i + 1 });
  }
  const page = store.messagesTail(id, 40);
  const out = tailMessages(page.messages, 40, undefined, store.messageCount(id));
  check("A byte-budget-short window reports the real window, not a short session",
    page.messages.length < 8 && out.meta.window === page.messages.length
      && out.meta.available === 8 && out.rows.length === page.messages.length,
    `window=${out.meta.window} available=${out.meta.available} rows=${out.rows.length}`);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

// ───────────────────────────────────────────────────────────── B. 端到端：自起隔离实例，真实 CLI + 2105 行
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "agentus-msgfull-134-"));
const serverEnv: Record<string, string | undefined> = { ...process.env };
for (const k of [
  "HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE",
  "HERMES_STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_BIN",
]) delete serverEnv[k];
Object.assign(serverEnv, {
  HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_PASSWORD: "qa-134",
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
const cli = (args: string[], extra: Record<string, string> = {}): { code: number; doc: any } => {
  const clean = { ...process.env };
  for (const k of [
    "HERMES_STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION", "HERMES_STUDIO_COCKPIT_BIN",
    "HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE",
  ]) delete clean[k];
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      cwd: REPO, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
      env: { ...clean, HERMES_STUDIO_DATA: DATA, HERMES_STUDIO_PORT: String(PORT), HERMES_STUDIO_ENDPOINT: BASE, ...extra },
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
    // One long row OUTSIDE the default tail and one INSIDE it: only the latter may be returned,
    // and it must arrive whole.
    const text = i === 1999 || i === TOTAL - 1 ? LONG : `row-${i}`;
    store.appendMessage({ sessionId: sid, kind, payload: { content: { text } }, createdAt: Date.now() + i });
  }
  const seeded = store.messagesAfter(sid, -1, TOTAL + 10).length;
  store.close();
  check("B seeded 2105 real rows through the Store", seeded === TOTAL, `stored=${seeded}`);

  const dft = cli(["session", "messages", sid]).doc;
  const drows = dft?.data?.messages ?? [];
  const dmeta = dft?.meta ?? {};
  check("B default returns the LAST 40 rows of the whole session (issue #128)",
    dft?.success === true && drows.length === 40 && dmeta.capped === false
      && dmeta.available === TOTAL && dmeta.window === 40
      && drows.at(-1)?.seq === TOTAL && drows[0]?.seq === TOTAL - 39,
    `returned=${drows.length} first=${drows[0]?.seq} last=${drows.at(-1)?.seq} available=${dmeta.available} window=${dmeta.window}`);
  const clamped = cli(["session", "messages", sid, "--tail", "500"]).doc;
  check("B --tail 500 is clamped to the 40-row cap with capped:true",
    clamped?.data?.messages?.length === 40 && clamped.meta?.capped === true
      && clamped.data.messages.at(-1)?.text === LONG,
    `returned=${clamped?.data?.messages?.length} capped=${clamped?.meta?.capped}`);
  check("B default really returns the 1200-char message COMPLETE",
    drows.at(-1)?.text === LONG && drows.every((m: { truncated: boolean }) => m.truncated === false),
    `lastLen=${drows.at(-1)?.text?.length} truncated=${drows.filter((m: { truncated: boolean }) => m.truncated).length}`);
  check("B default meta.chars is the real cost and full mode is gone",
    dmeta.chars === sumChars(drows) && dmeta.full === undefined,
    `chars=${dmeta.chars} sum=${sumChars(drows)} full=${dmeta.full}`);

  const legacy = cli(["session", "messages", sid], {
    HERMES_STUDIO_MESSAGE_CHARS: "10", AGENTUS_MESSAGE_CHARS: "10",
  }).doc;
  check("B legacy MESSAGE_CHARS env no longer cuts the default output",
    legacy?.data?.messages?.at(-1)?.text === LONG,
    `lastLen=${legacy?.data?.messages?.at(-1)?.text?.length}`);

  const tail5 = cli(["session", "messages", sid, "--tail", "5"]).doc;
  check("B --tail 5 returns five whole messages",
    tail5?.data?.messages?.length === 5 && tail5.data.messages.every((m: { truncated: boolean }) => m.truncated === false)
      && tail5.meta?.chars === sumChars(tail5.data.messages),
    `returned=${tail5?.data?.messages?.length}`);

  const agents = cli(["session", "messages", sid, "--role", "agent"]).doc;
  const arows = agents?.data?.messages ?? [];
  check("B --role agent filters in SQL and returns the LAST agent rows, not the old window",
    agents?.success === true && arows.length === 40 && arows.every((m: { kind: string }) => m.kind === "agent")
      && arows.every((m: { truncated: boolean }) => m.truncated === false)
      && arows.at(-1)?.seq === 2101 && agents.meta?.available === TOTAL && agents.meta?.window === 40,
    `returned=${arows.length} last=${arows.at(-1)?.seq} available=${agents.meta?.available} window=${agents.meta?.window}`);

  const users = cli(["session", "messages", sid, "--user", "--tail", "3"]).doc;
  check("B --user --tail 3 answers the three NEWEST user rows",
    users?.success === true && users.data?.messages?.length === 3
      && users.data.messages.every((m: { kind: string }) => m.kind === "user")
      && users.data.messages.at(-1)?.seq === 2102,
    `last=${users.data?.messages?.at(-1)?.seq}`);

  const show = await api(`/api/cockpit/session?id=${encodeURIComponent(sid)}`);
  check("B session show meta also reports the true whole-session count",
    show.status === 200 && show.body?.messages?.available === TOTAL,
    `available=${show.body?.messages?.available}`);

  const fullFlag = cli(["session", "messages", sid, "--full"]);
  check("B --full is bad_request (0.34.0-only flag removed)",
    fullFlag.code !== 0 && fullFlag.doc?.error?.code === "bad_request", JSON.stringify(fullFlag.doc?.error));
  const rawFull = await api(`/api/cockpit/messages?id=${sid}&full=1`);
  check("B raw REST full=1 is bad_request too",
    rawFull.status === 400 && rawFull.body?.error === "bad_request", JSON.stringify(rawFull.body));

  const caps = cli(["capabilities"]).doc?.data;
  const cmd = (caps?.commands ?? []).find((c: { name: string }) => c.name === "session messages");
  check("B live capabilities reaches the agent without --full",
    (cmd?.args ?? []).every((a: string) => a !== "--full") && !String(cmd?.returns).includes("--full"),
    JSON.stringify(cmd?.args));
} finally {
  if (sid) { try { await api(`/api/sessions/${sid}`, { method: "DELETE" }); } catch { /* best effort */ } }
  server.kill("SIGTERM");
  await sleep(200);
  if (!server.killed) server.kill("SIGKILL");
  fs.rmSync(DATA, { recursive: true, force: true });
}

console.log(`\n${pass} passed / ${fail} failed`);
process.exit(fail ? 1 : 0);

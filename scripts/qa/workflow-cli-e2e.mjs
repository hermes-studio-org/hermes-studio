/**
 * Agent工作流 CLI 真 E2E — 用真 CLI 子进程打真服务端，覆盖 16 个动词 + 状态机 + 错误码 + params 投影。
 * 前提：被测实例已起在 HERMES_STUDIO_BASE（默认 :8952），数据目录 HERMES_STUDIO_DATA。
 *
 *   HERMES_STUDIO_BASE=http://127.0.0.1:8952 HERMES_STUDIO_DATA=<dir> \
 *     node scripts/qa/workflow-cli-e2e.mjs
 *
 * 关键：CLI 进程必须清掉继承来的 cockpit identity/endpoint，否则会打到 live :8788 —— 这是同一
 * 坑第三次踩的教训，脚本用 CLEAN_ENV 显式剥离，绝不复用调用者的环境。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const BASE = process.env.HERMES_STUDIO_BASE || "http://127.0.0.1:8952";
const BIN = path.resolve(import.meta.dirname, "../../bin/cli.mjs");
const CLI_ENV = { ...process.env, HERMES_STUDIO_ENDPOINT: BASE };
for (const k of [
  "HERMES_STUDIO_COCKPIT_ENDPOINT", "HERMES_STUDIO_COCKPIT_TOKEN", "HERMES_STUDIO_COCKPIT_SESSION",
  "HERMES_SESSION_CHAT_ID", "HERMES_SESSION_ID", "HERMES_STUDIO_SESSION_ROLE", "AGENTUS_ENDPOINT",
]) delete CLI_ENV[k];

let pass = 0, fail = 0;
const check = (label, cond, detail = "") => {
  if (cond) { pass++; console.log(`  PASS ${label}`); }
  else { fail++; console.error(`  FAIL ${label} ${detail}`); }
};
const cli = (args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { env: CLI_ENV, encoding: "utf8", timeout: 30000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch {}
  return { code: r.status, json, out: r.stdout, err: r.stderr };
};
const launcherBin = path.resolve(import.meta.dirname, "../../bin/hermes-studio.mjs");
const launcher = (args) => {
  const r = spawnSync(process.execPath, [launcherBin, ...args], { env: CLI_ENV, encoding: "utf8", timeout: 30000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch {}
  return { code: r.status, json, out: r.stdout, err: r.stderr };
};
const ok = (args) => { const r = cli(args); if (!r.json?.success) throw new Error(`${args.join(" ")}: ${r.err || r.out}`); return r.json.data; };
const errCode = (args) => cli(args).json?.error?.code;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitStatus = async (id, pred, label, timeout = 30000) => {
  const t = Date.now();
  while (Date.now() - t < timeout) {
    const d = ok(["workflow", "instance", "show", id]);
    if (pred(d.instance)) return d.instance;
    await sleep(150);
  }
  throw new Error(`timeout waiting ${label}`);
};
const node = (inst, nid) => inst.nodes.find((n) => n.nodeId === nid);
const start = (input) => ok(["workflow", "instance", "start", "builtin.quickstart", "--input", input, "--backend", "mock"]).instance;

console.log("== Agent工作流 CLI E2E ==");
console.log(`base=${BASE} bin=${BIN}`);

console.log("\n[launcher — the documented `hermes-studio workflow …` path]");
check("launcher routes workflow to the CLI", launcher(["workflow", "template", "list"]).json?.success === true);
check("launcher --help lists workflow", launcher(["--help"]).out.includes("hermes-studio workflow template"));

// --- template -----------------------------------------------------------------
console.log("\n[template]");
const defs = ok(["workflow", "template", "list"]).defs;
check("template list returns builtins", defs.length >= 2 && defs.some((d) => d.id === "builtin.quickstart"));
const paramsR = cli(["workflow", "template", "params", "builtin.quickstart"]);
const params = paramsR.json.data;
const flags = new Set(params.fields.map((f) => f.flag));
for (const f of ["<defId>", "--input", "--cwd", "--backend", "--model", "--mode", "--config id=value", "--attachment"]) {
  check(`params exposes ${f}`, flags.has(f));
}
check("params exposes backends", Array.isArray(params.backends) && params.backends.includes("mock"));
check("params exposes node graph", params.nodes.length === 3 && params.nodes.some((n) => n.kind === "human"));
check("params exposes gate commands", !!params.gate_decision?.approve && !!params.gate_decision?.reject);
check("params exposes status labels (meta)", !!paramsR.json.meta.labels?.instance?.awaiting_gate);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wfcli-qa-"));
const nodesFile = path.join(tmp, "nodes.json");
const edgesFile = path.join(tmp, "edges.json");
fs.writeFileSync(nodesFile, JSON.stringify([
  { id: "a1", kind: "agent", title: "起手", prompt: "hi", output: "text" },
  { id: "a2", kind: "human", title: "人工门", prompt: "check", output: "ok" },
]));
fs.writeFileSync(edgesFile, JSON.stringify([{ id: "e1", source: "a1", target: "a2" }]));
const made = ok(["workflow", "template", "create", "QA-CLI-模板", "--backend", "mock",
  "--description", "created by CLI E2E", "--nodes", `@${nodesFile}`, "--edges", `@${edgesFile}`]).def;
check("template create via @file", made.id.startsWith("custom_") && made.nodes.length === 2);
check("template show reads it back", ok(["workflow", "template", "show", made.id]).def.name === "QA-CLI-模板");
const deleted = ok(["workflow", "template", "delete", made.id]);
check("template delete custom", typeof deleted.deleted === "string" && deleted.deleted === made.id);
check("template delete builtin refused", errCode(["workflow", "template", "delete", "builtin.quickstart"]) === "builtin_def");
check("template list --table renders", cli(["workflow", "template", "list", "--table"]).out.includes("builtin.quickstart"));

// --- instance: approve happy path ----------------------------------------------
console.log("\n[instance + approve]");
const i1 = start("cli-e2e-approve");
check("start returns early (running/pending)", i1.status === "running" || i1.status === "awaiting_gate");
check("start carries the 8 fields", i1.defId === "builtin.quickstart" && !!i1.cwd && !!i1.backend);
const gated = await waitStatus(i1.id, (i) => i.status === "awaiting_gate", "approve gate");
check("n1 done, n2 gate, n3 pending", node(gated, "n1").status === "done" && node(gated, "n2").status === "awaiting_gate" && node(gated, "n3").status === "pending");
check("node show at gate", ok(["workflow", "node", "show", i1.id, "n2"]).node.status === "awaiting_gate");
check("continue at gate => gate_bypass", errCode(["workflow", "instance", "continue", i1.id]) === "gate_bypass");
check("approve advances", ok(["workflow", "node", "approve", i1.id, "n2", "--comment", "E2E 通过"]).instance.status !== "awaiting_gate");
const done = await waitStatus(i1.id, (i) => i.status === "completed", "completion");
check("instance reaches completed", done.status === "completed" && done.nodes.every((n) => n.status === "done"));
check("watch on completed returns immediately", ok(["workflow", "instance", "watch", i1.id, "--timeout", "2000"]).instance.status === "completed");
check("approve again => not_awaiting_gate", errCode(["workflow", "node", "approve", i1.id, "n2"]) === "not_awaiting_gate");

// --- node chat + transcript ----------------------------------------------------
console.log("\n[node chat + transcript]");
const beforeChat = ok(["workflow", "node", "show", i1.id, "n1"]).node;
const chat = ok(["workflow", "node", "chat", i1.id, "n1", "CLI E2E 续聊"]);
check("chat appended to chat[]", chat.node.chat.length > beforeChat.chat.length);
check("chat never changes output", chat.node.output === beforeChat.output);
const tr = ok(["workflow", "node", "transcript", i1.id, "--tail", "3"]);
check("transcript has messages + hasOlder", Array.isArray(tr.messages) && tr.messages.length > 0 && typeof tr.hasOlder === "boolean");

// --- reject rerun --------------------------------------------------------------
console.log("\n[reject rerun]");
const i2 = start("cli-e2e-rerun");
await waitStatus(i2.id, (i) => i.status === "awaiting_gate", "rerun gate");
const rerun = ok(["workflow", "node", "reject", i2.id, "n2", "--reason", "回灌重跑", "--mode", "rerun"]).instance;
check("rerun keeps instance running", rerun.status === "running");
check("rerun records gate decision", node(rerun, "n2").gate?.outcome === "reject" && node(rerun, "n2").gate?.mode === "rerun" && node(rerun, "n2").gate?.comment === "回灌重跑");
check("rerun feeds reason back into node input", node(rerun, "n2").input.includes("回灌重跑"));

// --- reject terminate ----------------------------------------------------------
console.log("\n[reject terminate]");
const i3 = start("cli-e2e-terminate");
await waitStatus(i3.id, (i) => i.status === "awaiting_gate", "terminate gate");
const term = ok(["workflow", "node", "reject", i3.id, "n2", "--reason", "整实例结束", "--mode", "terminate"]).instance;
check("terminate => rejected", term.status === "rejected");
check("terminate skips downstream", node(term, "n2").status === "skipped" && node(term, "n3").status === "skipped");
check("terminate records reason in error", String(term.error || "").includes("整实例结束"));

// --- cancel + continue error contract ------------------------------------------
console.log("\n[cancel + errors]");
const i4 = start("cli-e2e-cancel");
check("cancel works", ok(["workflow", "instance", "cancel", i4.id]).instance.status === "cancelled");
check("cancel idempotent", ok(["workflow", "instance", "cancel", i4.id]).instance.status === "cancelled");
check("instance not found error", errCode(["workflow", "instance", "show", "wfi_nope"]) === "instance_not_found");
check("node not found error", errCode(["workflow", "node", "show", i1.id, "nope"]) === "node_not_found");
check("continue completed => already_completed", errCode(["workflow", "instance", "continue", i1.id]) === "already_completed");
check("bad command => bad_request", errCode(["workflow", "instance", "bogus"]) === "bad_request");
check("error exits non-zero", cli(["workflow", "instance", "show", "wfi_nope"]).code !== 0);

// --- list filters + input from stdin/@file -------------------------------------
console.log("\n[list + input forms]");
const filtered = ok(["workflow", "instance", "list", "--status", "cancelled", "--limit", "5"]);
check("list --status filters", filtered.instances.every((i) => i.status === "cancelled"));
check("list --limit caps", filtered.instances.length <= 5);
check("list --table renders", cli(["workflow", "instance", "list", "--table"]).out.includes("instance(s)"));
const inputFile = path.join(tmp, "input.txt");
fs.writeFileSync(inputFile, "CLI E2E 从文件读入");
const i5 = ok(["workflow", "instance", "start", "builtin.quickstart", "--input", `@${inputFile}`, "--backend", "mock"]).instance;
check("start --input @file", i5.initialInput === "CLI E2E 从文件读入");

// --- review fixes: idempotency / defaults / parsing -----------------------------
console.log("\n[review fixes]");

const i6 = start("cli-e2e-decision-id");
await waitStatus(i6.id, (i) => i.status === "awaiting_gate", "decision-id gate");
const DEC = "e2e-fixed-decision-id";
const d1 = ok(["workflow", "node", "approve", i6.id, "n2", "--decision-id", DEC]);
check("approve echoes decisionId", d1.decisionId === DEC && node(d1.instance, "n2").gate?.decisionId === DEC);
const d2 = ok(["workflow", "node", "approve", i6.id, "n2", "--decision-id", DEC]);
check("same --decision-id replay is idempotent", d2.decisionId === DEC && d2.instance.status === d1.instance.status);
check("fresh id on decided node => not_awaiting_gate", errCode(["workflow", "node", "approve", i6.id, "n2", "--decision-id", "a-new-one"]) === "not_awaiting_gate");
check("empty --decision-id refused", errCode(["workflow", "node", "approve", i6.id, "n2", "--decision-id", ""]) === "bad_request");

const dup = ok(["workflow", "template", "create", "副本", "--id", "builtin.quickstart", "--backend", "mock",
  "--nodes", `@${nodesFile}`, "--edges", `@${edgesFile}`]);
check("create with builtin id echoes the REAL saved id", dup.id.startsWith("custom_") && dup.def.id === dup.id);
check("echoed id is showable", ok(["workflow", "template", "show", dup.id]).def.id === dup.id);
ok(["workflow", "template", "delete", dup.id]);

const i7 = ok(["workflow", "instance", "start", "builtin.quickstart", "--input", "@team 请审查", "--backend", "mock"]).instance;
check("@ without a matching file is literal text", i7.initialInput === "@team 请审查");
const i8 = ok(["workflow", "instance", "start", "builtin.quickstart", "--input", "backend default check"]).instance;
check("backend defaults to hermes like the web panel", i8.backend === "hermes");

const i9 = start("cli-e2e-flag-guard");
await waitStatus(i9.id, (i) => i.status === "awaiting_gate", "flag guard gate");
check("flag-as-value refused", errCode(["workflow", "node", "approve", i9.id, "n2", "--comment", "--reason"]) === "bad_request");
check("duplicate single-value flag refused", errCode(["workflow", "instance", "start", "builtin.quickstart", "--input", "x", "--model", "m1", "--model", "m2"]) === "bad_request");
check("chat on cancelled instance => instance_ended", errCode(["workflow", "node", "chat", i4.id, "n1", "hello"]) === "instance_ended");
const i10 = start("cli-e2e-transcript-early");
check("early transcript is never instance_not_found", cli(["workflow", "node", "transcript", i10.id]).json?.success === true);

const machineToken = fs.readFileSync(path.join(process.env.HERMES_STUDIO_DATA, "auth.token"), "utf8").trim();
const badRes = await fetch(`${BASE}/api/cockpit/workflow/instances`, {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${machineToken}` }, body: "{not json",
});
const badBody = await badRes.json().catch(() => ({}));
check("malformed JSON => 400 bad_request", badRes.status === 400 && badBody.error === "bad_request");

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
if (fail) process.exit(1);

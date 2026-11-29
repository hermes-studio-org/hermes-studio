/**
 * Gateway 重启控制器 QA（0.28.0）。用假执行器验 CLI 探测/节流/回执解析/失败文案/兜底，
 * 绝不真跑 `gateway restart` 或 `launchctl`。运行：npx tsx scripts/qa/gateway-restart.mts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGatewayController, cliCandidates, type CommandResult, type CommandRunner } from "../../packages/server/src/gateway.js";
import type { CronTarget } from "../../packages/server/src/cron/jobs.js";

let pass = 0;
const ok = (label: string, fn: () => void) => { fn(); pass++; console.log(`  ✓ ${label}`); };
const target = (home: string, cmd = "hermes"): CronTarget => ({ home, profile: null, cmd });

const calls: { cmd: string; args: string[] }[] = [];
const runner = (respond: (cmd: string, args: string[]) => CommandResult): CommandRunner => async (cmd, args) => {
  calls.push({ cmd, args });
  return respond(cmd, args);
};
const statusOk = (cmd: string, args: string[]) =>
  args[0] === "gateway" && args[1] === "status" ? { code: 0, out: "" } : { code: 1, out: "bad args" };

console.log("== Gateway 重启 QA ==");

ok("CLI 候选顺序：显式覆盖 → 后端行 cmd → installs → hermes-dev → PATH", () => {
  const list = cliCandidates(target("/tmp/wf-gw-home", "/opt/row/hermes"));
  assert.equal(list[0], process.env.AGENTUS_HERMES_CLI || process.env.HERMES_STUDIO_HERMES_CLI || "/opt/row/hermes");
  assert.ok(list.includes("/opt/row/hermes"));
  assert.ok(list.includes("hermes"));
  assert.equal(new Set(list).size, list.length);
});

{
  calls.length = 0;
  let clock = 1000;
  // 显式覆盖指向坏 CLI，后端行 cmd 指向好 CLI —— 验探测会跳过坏的而不是用第一个。
  const savedOverride = process.env.AGENTUS_HERMES_CLI;
  process.env.AGENTUS_HERMES_CLI = "/opt/bad/hermes";
  const ctl = createGatewayController({
    now: () => clock,
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return cmd === "/opt/good/hermes" ? { code: 0, out: "" } : { code: 1, out: "no" };
      return { code: 0, out: "✓ Gateway relaunched by its supervisor (PID 4242)\n" };
    }),
  });
  const t = target("/tmp/gw-ok", "/opt/good/hermes");
  const r = await ctl.restart(t);
  ok("成功回执：解析新 PID、标记走 CLI、用的是探测成功的那个二进制", () => {
    assert.equal(r.ok, true);
    assert.equal(r.pid, 4242);
    assert.equal(r.command, "cli");
    assert.ok(calls.some((c) => c.cmd === "/opt/good/hermes" && c.args[0] === "gateway" && c.args[1] === "restart"));
  });
  ok("活会话过 guard：restart 带 --yes（前端已确认过，CLI 不再二次拦截）", () => {
    const restart = calls.find((c) => c.cmd === "/opt/good/hermes" && c.args[0] === "gateway" && c.args[1] === "restart");
    assert.ok(restart, "restart 调用存在");
    assert.ok(restart!.args.includes("--yes"), `restart 应带 --yes，实际 ${JSON.stringify(restart!.args)}`);
    // 只给 restart 加，不污染只读探测与其它的 gateway 动词。
    const probes = calls.filter((c) => c.args[0] === "gateway" && c.args[1] === "status");
    assert.ok(probes.every((c) => !c.args.includes("--yes")));
  });
  const before = calls.length;
  const r2 = await ctl.restart(t);
  ok("30s 内第二次请求被节流：429 形状、没再触碰 CLI", () => {
    assert.equal(r2.ok, false);
    assert.equal(r2.code, "restart_in_flight");
    assert.equal(calls.length, before);
  });
  clock += 31_000;
  const r3 = await ctl.restart(t);
  ok("30s 过后可再次重启", () => assert.equal(r3.ok, true));
  if (savedOverride === undefined) delete process.env.AGENTUS_HERMES_CLI;
  else process.env.AGENTUS_HERMES_CLI = savedOverride;
}

{
  calls.length = 0;
  const ctl = createGatewayController({
    uid: 501,
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return { code: 127, out: "not found" };
      if (cmd === "/bin/launchctl") return { code: 0, out: "" };
      return { code: 1, out: "unreachable" };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-fallback"));
  ok("CLI 探测全失败 → 兜底 launchctl：标记 kickstart、如实说立即中断、不编 PID", () => {
    assert.equal(r.ok, true);
    assert.equal(r.command, "kickstart");
    assert.equal(r.pid, undefined);
    assert.match(r.out, /立即中断/);
    assert.ok(calls.some((c) => c.cmd === "/bin/launchctl" && c.args.includes("gui/501/ai.hermes.gateway")));
  });
  ok("探测阶段只用只读 gateway status，绝不拿真 restart 试候选", () => {
    const probes = calls.filter((c) => c.args[0] === "gateway" && c.args[1] === "status");
    const restarts = calls.filter((c) => c.args[0] === "gateway" && c.args[1] === "restart");
    assert.ok(probes.length > 0);
    assert.equal(restarts.length, 0);
  });
}

for (const bad of ["Supervisor did not relaunch: gateway did not exit", "Error: gateway did not exit in time"]) {
  const ctl = createGatewayController({
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return cmd === "/opt/real/hermes" ? { code: 0, out: "" } : { code: 1, out: "no" };
      return { code: 1, out: bad };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-bad-" + bad.length, "/opt/real/hermes"));
  ok(`失败文案识别（${bad.slice(0, 24)}…）→ ok=false / cli_failed / 只回人话`, () => {
    assert.equal(r.ok, false);
    assert.equal(r.code, "cli_failed");
    assert.match(r.out, /Supervisor did not relaunch|did not exit/i);
    assert.ok(!r.out.includes("Error:") && !r.out.includes("Traceback"));
  });
}

{
  // 502 不回显 traceback / 本机路径（审查 nit）。
  const ctl = createGatewayController({
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return cmd === "/opt/real/hermes" ? { code: 0, out: "" } : { code: 1, out: "no" };
      return { code: 1, out: 'Traceback (most recent call last):\n  File "/Users/liang/private/hermes.py", line 9\nRuntimeError: secret path /Users/liang/private\nFailed to restart' };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-traceback", "/opt/real/hermes"));
  ok("CLI traceback / 本机路径不外泄给浏览器", () => {
    assert.equal(r.ok, false);
    assert.equal(r.out, "Failed to restart");
  });
}

{
  // 审查 major：首个 restart 卡在 90s exec，时钟已过 30s，第二发仍须 429 且不进 exec。
  calls.length = 0;
  let clock = 5000;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let restartEnters = 0;
  const ctl = createGatewayController({
    now: () => clock,
    run: async (cmd, args) => {
      calls.push({ cmd, args });
      if (args[0] === "gateway" && args[1] === "status") return { code: 0, out: "" };
      if (args[0] === "gateway" && args[1] === "restart") {
        restartEnters++;
        await gate;
        return { code: 0, out: "ok" };
      }
      return { code: 0, out: "" };
    },
  });
  const p1 = ctl.restart(target("/tmp/gw-inflight"));
  while (restartEnters === 0) await new Promise((r) => setTimeout(r, 5));
  clock += 31_000;
  const second = await ctl.restart(target("/tmp/gw-inflight"));
  ok("在途跨过 30s 的第二发仍 429，且不进第二条 restart exec（审查 major 回归）", () => {
    assert.equal(second.code, "restart_in_flight");
    assert.equal(restartEnters, 1);
  });
  release();
  await p1;
  clock += 31_000;
  const third = await ctl.restart(target("/tmp/gw-inflight"));
  ok("首发起结束后、冷却期外可再次重启", () => assert.equal(third.ok, true));
}

{
  // N1（审查 minor）：--yes 的 guard banner 在 stdout 首行，未识别失败时 safeOut 不能把它当错误回执。
  const ctl = createGatewayController({
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return cmd === "/opt/real/hermes" ? { code: 0, out: "" } : { code: 1, out: "no" };
      return { code: 1, out: "--yes: restart proceeds (2 live sessions)\nTraceback (most recent call last):\nRuntimeError: permission denied" };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-yes-banner", "/opt/real/hermes"));
  ok("--yes banner 不掩盖真实错误：失败回执取 RuntimeError 而非 restart proceeds", () => {
    assert.equal(r.ok, false);
    assert.equal(r.code, "cli_failed");
    assert.match(r.out, /RuntimeError/);
    assert.doesNotMatch(r.out, /proceeds/i);
  });
}

{
  const ctl = createGatewayController({
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return cmd === "/opt/real/hermes" ? { code: 0, out: "" } : { code: 1, out: "no" };
      return { code: 0, out: "重启中，请稍候" };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-no-pid", "/opt/real/hermes"));
  ok("成功但没给 PID 时不编造数字，仍按成功回执", () => {
    assert.equal(r.ok, true);
    assert.equal(r.pid, undefined);
    assert.equal(r.out, "重启中，请稍候");
  });
}

{
  // generation 目录名是 hash，字典序不等于新旧：mtime 新的必须排在前面（审查 minor 回归）。
  const savedHome = process.env.HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gw-cli-order-"));
  try {
    const envs = path.join(tmp, ".hermes", "installs", "abc", "environments");
    for (const g of ["aaa-newer", "zzz-older"]) {
      const bin = path.join(envs, g, "venv", "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "hermes"), "");
    }
    const old = new Date(Date.now() - 10_000_000);
    fs.utimesSync(path.join(envs, "zzz-older"), old, old);
    fs.utimesSync(path.join(envs, "aaa-newer"), new Date(), new Date());
    process.env.HOME = tmp;
    const list = cliCandidates(target("/tmp/gw-order"));
    const newer = list.findIndex((c) => c.includes("aaa-newer"));
    const older = list.findIndex((c) => c.includes("zzz-older"));
    ok("installs generation 按 mtime 新→旧，不靠 hash 字典序", () => {
      assert.ok(newer >= 0 && older >= 0);
      assert.ok(newer < older);
    });
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(`\nGateway 重启 QA：${pass}/${pass} PASS`);

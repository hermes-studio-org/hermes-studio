/**
 * Gateway 重启控制器 QA（0.28.0）。用假执行器验 CLI 探测/节流/回执解析/失败文案/兜底，
 * 绝不真跑 `gateway restart` 或 `launchctl`。运行：npx tsx scripts/qa/gateway-restart.mts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGatewayController, cliCandidates, restartWaitBudgetMs, type CommandResult, type CommandRunner } from "../../packages/server/src/gateway.js";
import type { CronTarget } from "../../packages/server/src/cron/jobs.js";

let pass = 0;
const ok = (label: string, fn: () => void) => { fn(); pass++; console.log(`  ✓ ${label}`); };
const target = (home: string, cmd = "hermes"): CronTarget => ({ home, profile: null, cmd });

const calls: { cmd: string; args: string[] }[] = [];
const runner = (respond: (cmd: string, args: string[], opts: { timeout: number }) => CommandResult): CommandRunner => async (cmd, args, opts) => {
  calls.push({ cmd, args });
  return respond(cmd, args, opts);
};
const statusOk = (cmd: string, args: string[]) =>
  args[0] === "gateway" && args[1] === "status" ? { code: 0, out: "" } : { code: 1, out: "bad args" };

/**
 * #140 P1 给成功回执加了「回读 gateway status」。生产默认 12s 预算 / 3s 间隔；QA 注入空 sleep
 * 与零预算，让回读只跑一次、不真等——否则每条成功用例都要多等十几秒。
 */
const mkCtl = (opts: Parameters<typeof createGatewayController>[0] = {}) =>
  createGatewayController({ sleep: async () => {}, verifyBudgetMs: 0, ...opts });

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
  const ctl = mkCtl({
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
  ok("活会话过 guard：restart 带 --yes + --detach（#140 P0），且只加在 restart 上", () => {
    const restart = calls.find((c) => c.cmd === "/opt/good/hermes" && c.args[0] === "gateway" && c.args[1] === "restart");
    assert.ok(restart, "restart 调用存在");
    assert.ok(restart!.args.includes("--yes"), `restart 应带 --yes，实际 ${JSON.stringify(restart!.args)}`);
    // #140 P0：不带 --detach 时，无 service 形态下的替换者就是这条子进程本身，会被超时杀掉。
    assert.ok(restart!.args.includes("--detach"), `restart 应带 --detach，实际 ${JSON.stringify(restart!.args)}`);
    // 只给 restart 加，不污染只读探测与其它的 gateway 动词。
    const probes = calls.filter((c) => c.args[0] === "gateway" && c.args[1] === "status");
    assert.ok(probes.every((c) => !c.args.includes("--yes")));
    assert.ok(probes.every((c) => !c.args.includes("--detach")));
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
  const ctl = mkCtl({
    uid: 501,
    platform: "darwin", // #140 P2：launchctl 兜底只在 macOS 成立，显式钉住以免跟宿主平台耦合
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
  const ctl = mkCtl({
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
  const ctl = mkCtl({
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
  const ctl = mkCtl({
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
  const ctl = mkCtl({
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
  const ctl = mkCtl({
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

{
  // 0.44.1: drain 预算不是硬编码 90s。配置的三段之和 + CLI/server 余量必须透传到执行器。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gw-budget-"));
  fs.writeFileSync(path.join(tmp, "config.yaml"), [
    "agent:",
    "  restart_after_turn_timeout: 120",
    "  cron_drain_timeout: 20",
    "  restart_drain_timeout: 0",
    "",
  ].join("\n"));
  const env = { ...process.env };
  delete env.HERMES_RESTART_AFTER_TURN_TIMEOUT;
  delete env.HERMES_CRON_DRAIN_TIMEOUT;
  delete env.HERMES_RESTART_DRAIN_TIMEOUT;
  const t = target(tmp, "/opt/good/hermes");
  // after 120 + stop max(60, max(0, 20+10)+30=60)=60 + cli 15 = 195s + 10s server margin.
  const expected = 205_000;
  ok("服务端超时按 CLI 的 drain+cron 预算推导，不再是 90s 硬编码", () => {
    assert.equal(restartWaitBudgetMs(t, env), expected);
    assert.ok(expected > 90_000);
  });
  let seenTimeout = 0;
  const ctl = mkCtl({
    env,
    run: runner((cmd, args, opts) => {
      if (args[0] === "gateway" && args[1] === "status") return { code: 0, out: "" };
      seenTimeout = opts.timeout;
      return { code: 0, out: "✓ Gateway relaunched by its supervisor (PID 7777)" };
    }),
  });
  await ctl.restart(t);
  ok("派生预算真的传给 CLI 执行器", () => assert.equal(seenTimeout, expected));
  fs.rmSync(tmp, { recursive: true, force: true });
}

{
  // 已受理形状 + 被信号杀掉 → 已受理/稍后生效，不是失败。
  const ctl = mkCtl({
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return { code: 0, out: "" };
      return { code: 1, out: "⚠ restart proceeds: 活跃回合排空后完成", timedOut: true };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-deferred"));
  ok("drain 超时但已受理 → ok:true / deferred:true / 稍后生效文案", () => {
    assert.equal(r.ok, true);
    assert.equal(r.deferred, true);
    assert.match(r.out, /已受理|稍后/);
  });
}

{
  // 真实 CLI 排空横幅（不含守卫横幅）同样算已受理。
  const ctl = mkCtl({
    run: runner((_cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return { code: 0, out: "" };
      return { code: 1, out: "→ Stopping gateway (PID 81882) — draining in-flight runs (up to 1800s)...", timedOut: true };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-deferred-real-line"));
  ok("真实排空横幅 + 信号杀 → 已受理", () => {
    assert.equal(r.ok, true);
    assert.equal(r.deferred, true);
  });
}

{
  // 普通非零退出（无已受理、无信号杀）仍必须失败。
  const ctl = mkCtl({
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return { code: 0, out: "" };
      return { code: 1, out: "RuntimeError: permission denied" };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-real-fail"));
  ok("真报错仍回失败，不会被当成已受理", () => {
    assert.equal(r.ok, false);
    assert.equal(r.code, "cli_failed");
    assert.match(r.out, /RuntimeError/);
  });
}

{
  // 超时 + 明确失败文案不能被「已受理」词翻案。
  const ctl = mkCtl({
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return { code: 0, out: "" };
      return { code: 1, out: "restart proceeds; Supervisor did not relaunch: gateway did not exit", timedOut: true };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-timeout-fail"));
  ok("超时且明确失败 → 仍回失败，不被受理词翻案", () => {
    assert.equal(r.ok, false);
    assert.equal(r.code, "cli_failed");
  });
}

// ---- #140：无 installed service 形态下的重启路径 -----------------------------------------------

{
  // 老 Hermes 不认 --detach，argparse 在做任何事前拒掉 → 退回不带 flag 重试一次。
  calls.length = 0;
  const ctl = mkCtl({
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return { code: 0, out: "" };
      if (args.includes("--detach")) return { code: 2, out: "usage: gateway restart ... error: unrecognized arguments: --detach" };
      return { code: 0, out: "✓ Gateway relaunched by its supervisor (PID 99)" };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-noflag", "/opt/real/hermes"));
  ok("老 Hermes 拒 --detach → 退回不带 flag 重试并成功", () => {
    assert.equal(r.ok, true);
    assert.equal(r.pid, 99);
    const withFlag = calls.filter((c) => c.args[0] === "gateway" && c.args[1] === "restart" && c.args.includes("--detach"));
    const without = calls.filter((c) => c.args[0] === "gateway" && c.args[1] === "restart" && !c.args.includes("--detach"));
    assert.equal(withFlag.length, 1);
    assert.equal(without.length, 1);
  });
}

{
  // #140 P1：CLI 说成功，但回读 status 正面说没跑 → 必须报失败，不能报「已优雅重启」。
  const ctl = mkCtl({
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") {
        return cmd === "/opt/real/hermes" ? { code: 0, out: "✗ Gateway is not running" } : { code: 1, out: "no" };
      }
      return { code: 0, out: "✓ Gateway relaunched by its supervisor (PID 1234)" };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-verified-down", "/opt/real/hermes"));
  ok("回执成功但回读说网关没跑 → ok:false / verified_down（不再静默）", () => {
    assert.equal(r.ok, false);
    assert.equal(r.code, "verified_down");
    assert.match(r.out, /并未在运行/);
  });
}

{
  const ctl = mkCtl({
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") {
        return cmd === "/opt/real/hermes"
          ? { code: 0, out: "✓ Gateway is supervised by launchd (PID 30816)" } : { code: 1, out: "no" };
      }
      return { code: 0, out: "✓ Gateway relaunched by its supervisor (PID 1234)" };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-verified-up", "/opt/real/hermes"));
  ok("回读确认在跑 → ok:true 且 verified:true", () => {
    assert.equal(r.ok, true);
    assert.equal(r.verified, true);
  });
}

{
  // 回读认不出来时不改判：宁可漏报，不可制造新的假失败。
  const ctl = mkCtl({
    run: runner((cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return cmd === "/opt/real/hermes" ? { code: 0, out: "" } : { code: 1, out: "no" };
      return { code: 0, out: "重启中，请稍候" };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-verify-unknown", "/opt/real/hermes"));
  ok("回读认不出状态 → 仍按成功回执，verified 不编造", () => {
    assert.equal(r.ok, true);
    assert.equal(r.verified, undefined);
  });
}

{
  // 已受理路径不做回读改判：drain 期间网关本来就不在跑，回读只会制造假失败。
  const ctl = mkCtl({
    run: runner((_cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return { code: 0, out: "✗ Gateway is not running" };
      return { code: 1, out: "⚠ restart proceeds: 活跃回合排空后完成", timedOut: true };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-deferred-not-verified"));
  ok("已受理路径不被回读翻案（drain 期间本来就没在跑）", () => {
    assert.equal(r.ok, true);
    assert.equal(r.deferred, true);
    assert.notEqual(r.code, "verified_down");
  });
}

{
  // 不支持 --detach 时，「已受理」要附一句可行动的补救，而不是让人干等。
  const ctl = mkCtl({
    run: runner((_cmd, args) => {
      if (args[0] === "gateway" && args[1] === "status") return { code: 0, out: "" };
      if (args.includes("--detach")) return { code: 2, out: "error: unrecognized arguments: --detach" };
      return { code: 1, out: "⚠ restart proceeds: 活跃回合排空后完成", timedOut: true };
    }),
  });
  const r = await ctl.restart(target("/tmp/gw-deferred-noflag"));
  ok("不支持 --detach 时的「已受理」附可行动补救", () => {
    assert.equal(r.ok, true);
    assert.equal(r.deferred, true);
    assert.match(r.out, /supervisor|--external-supervisor/);
  });
}

{
  // #140 P2：Linux 上没有 launchctl，别把「不存在」报成「兜底也失败」。
  calls.length = 0;
  const ctl = mkCtl({
    uid: 1000,
    platform: "linux",
    run: runner(() => ({ code: 127, out: "not found" })),
  });
  const r = await ctl.restart(target("/tmp/gw-linux-nocli"));
  ok("非 macOS 且 CLI 全失败 → 说清本平台无兜底，且不碰 launchctl", () => {
    assert.equal(r.ok, false);
    assert.equal(r.code, "kickstart_failed");
    assert.match(r.out, /没有 launchctl 兜底/);
    assert.ok(!calls.some((c) => c.cmd === "/bin/launchctl"));
  });
}

console.log(`\nGateway 重启 QA：${pass}/${pass} PASS`);

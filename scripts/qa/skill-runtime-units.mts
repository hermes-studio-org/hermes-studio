// Hermes runtime resolution — red/green units (0.44.2).
//
// The 0.44.1 fix resolved the skill scope but still asked a shell wrapper for
// --print-runtime-command. A wrapper that execs the CLI does not understand that flag, so the
// catalog read died at JSON.parse. This pins the whole fallback chain and the readable error.
//
//   npx tsx scripts/qa/skill-runtime-units.mts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveHermesRuntime, type RuntimeRunner } from "../../packages/server/src/skills.ts";

let pass = 0, fail = 0;
const check = (name: string, fn: () => void) => {
  try { fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { fail++; console.error(`  FAIL ${name} — ${(e as Error).message}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-runtime-"));
const install = path.join(tmp, "hermes-agent");
const launcher = path.join(install, ".hermes", "bin", "hermes");
const venvPython = path.join(install, ".venv", "bin", "python");
fs.mkdirSync(path.dirname(launcher), { recursive: true });
fs.mkdirSync(path.dirname(venvPython), { recursive: true });
fs.writeFileSync(launcher, "#!/bin/sh\n");
fs.writeFileSync(venvPython, "#!/bin/sh\n");
const root = path.join(install, "src");
const wrapper = path.join(tmp, "hermes-acp-src");
const runtimeJson = JSON.stringify(["/probe/python", "-I", "-c", `sys.path.insert(0, '${root}')`]);
const versionOut = `Hermes Agent vgit.test\nInstall directory: ${install}\nInstall method: git\n`;

type Call = { file: string; args: string[] };
function runner(fn: (call: Call) => string): { run: RuntimeRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: RuntimeRunner = (file, args) => { calls.push({ file, args }); return fn({ file, args }); };
  return { run, calls };
}
const unrecognized = () => { throw Object.assign(new Error("Command failed"), { stderr: "hermes: error: unrecognized arguments: --print-runtime-command" }); };

check("包装脚本：配置命令不认参数 → --version 找安装目录 → 启动器成功", () => {
  const { run, calls } = runner(({ file, args }) => {
    if (file === wrapper && args[0] === "--print-runtime-command") return unrecognized();
    if (file === wrapper && args[0] === "--version") return versionOut;
    if (file === launcher && args[0] === "--print-runtime-command") return runtimeJson;
    throw new Error(`unexpected call ${file} ${args.join(" ")}`);
  });
  const got = resolveHermesRuntime({ AGENTUS_HERMES_CMD: wrapper }, run);
  assert.equal(got.python, "/probe/python");
  assert.equal(got.root, root);
  assert.deepEqual(calls.map((c) => [c.file, c.args[0]]), [
    [wrapper, "--print-runtime-command"], [wrapper, "--version"], [launcher, "--print-runtime-command"],
  ]);
});

check("配置命令直接支持参数 → 一步成功", () => {
  const { run, calls } = runner(({ args }) => args[0] === "--print-runtime-command" ? runtimeJson : versionOut);
  const got = resolveHermesRuntime({ AGENTUS_HERMES_CMD: wrapper }, run);
  assert.equal(got.python, "/probe/python");
  assert.equal(got.root, root);
  assert.equal(calls.length, 1);
});

check("启动器也不认参数 → 退回安装目录的 venv python", () => {
  const { run } = runner(({ file, args }) => {
    if (file === wrapper && args[0] === "--print-runtime-command") return unrecognized();
    if (file === wrapper && args[0] === "--version") return versionOut;
    if (file === launcher && args[0] === "--print-runtime-command") return unrecognized();
    throw new Error(`unexpected call ${file} ${args.join(" ")}`);
  });
  const got = resolveHermesRuntime({ AGENTUS_HERMES_CMD: wrapper }, run);
  assert.equal(got.python, venvPython);
  assert.equal(got.root, install);
});

check("全失败 → 可读错误列出候选与各自原因", () => {
  const { run } = runner(({ args }) => {
    if (args[0] === "--print-runtime-command") return unrecognized();
    return "no install directory here";
  });
  assert.throws(
    () => resolveHermesRuntime({ AGENTUS_HERMES_CMD: wrapper }, run),
    (e: unknown) => {
      const msg = (e as Error).message;
      assert.match(msg, /tried:/);
      assert.match(msg, /--print-runtime-command/);
      assert.match(msg, /Install directory/);
      return true;
    },
  );
});

check("两个环境变量显式覆盖 → 不跑任何子进程", () => {
  const { run, calls } = runner(() => { throw new Error("should not run"); });
  const got = resolveHermesRuntime({
    AGENTUS_HERMES_CMD: wrapper,
    AGENTUS_SKILLS_PYTHON: "/explicit/python",
    AGENTUS_SKILLS_HERMES_ROOT: "/explicit/root",
  }, run);
  assert.deepEqual(got, { python: "/explicit/python", root: "/explicit/root" });
  assert.equal(calls.length, 0);
});

check("单个 root 覆盖：发现到 python 时仍以显式 root 为准", () => {
  const { run } = runner(({ args }) => args[0] === "--print-runtime-command" ? runtimeJson : versionOut);
  const got = resolveHermesRuntime({
    AGENTUS_HERMES_CMD: wrapper, AGENTUS_SKILLS_HERMES_ROOT: "/explicit/root",
  }, run);
  assert.equal(got.python, "/probe/python");
  assert.equal(got.root, "/explicit/root");
});

// The rename put HERMES_STUDIO_* in front of AGENTUS_* everywhere the cockpit documents it, but
// this module still read only the old spelling: a server started with HERMES_STUDIO_HERMES_CMD
// silently asked PATH's `hermes` — a different install — and its dependency check (a 1.0 `pm`
// install with no committed environment) failed the whole catalog instead of resolving here.
check("HERMES_STUDIO_HERMES_CMD 单独设置即生效（不回落到 PATH 的 hermes）", () => {
  const { run, calls } = runner(({ args }) => args[0] === "--print-runtime-command" ? runtimeJson : versionOut);
  const got = resolveHermesRuntime({ HERMES_STUDIO_HERMES_CMD: wrapper }, run);
  assert.equal(got.python, "/probe/python");
  assert.equal(got.root, root);
  assert.equal(calls[0].file, wrapper);
});

check("新旧前缀同时存在 → 新前缀优先", () => {
  const other = path.join(tmp, "legacy-wrapper");
  const { run, calls } = runner(({ args }) => args[0] === "--print-runtime-command" ? runtimeJson : versionOut);
  resolveHermesRuntime({ HERMES_STUDIO_HERMES_CMD: wrapper, AGENTUS_HERMES_CMD: other }, run);
  assert.equal(calls[0].file, wrapper);
});

check("新前缀的 python/root 覆盖也认", () => {
  const { run, calls } = runner(() => { throw new Error("should not run"); });
  const got = resolveHermesRuntime({
    HERMES_STUDIO_SKILLS_PYTHON: "/new/python", HERMES_STUDIO_SKILLS_HERMES_ROOT: "/new/root",
  }, run);
  assert.deepEqual(got, { python: "/new/python", root: "/new/root" });
  assert.equal(calls.length, 0);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nskill runtime：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

// #139 回归守卫：cockpit 身份必须真进到 gateway-owned 会话自己的工具子进程。
//
// 两半：
//   A 段（总能跑）——Studio 侧纯函数：插件落盘/幂等/启用判定、CLI wrapper、预设文案与升级链、
//     CLI 对两套变量名的双读。
//   B 段（需要 Hermes 运行时）——在临时 HERMES_HOME 里真装一个插件，证明四个变量进得了工具
//     子进程环境、token 躲得过凭据 scrub、没有身份文件的会话一个都拿不到。找不到 Hermes 树就
//     标 SKIP，不算失败。
//
//   npx tsx scripts/qa/agent-env-plugin.mts
//   HERMES_TREE=/path/to/hermes-agent npx tsx scripts/qa/agent-env-plugin.mts
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import {
  AGENT_ENV_PLUGIN_ID,
  AGENT_ENV_NAMES,
  ensureCliWrapper,
  installAgentEnvPlugin,
} from "../../packages/server/src/cockpit/agent-env.ts";
import {
  MAIN_BOT_AGENTS_MD,
  MAIN_BOT_AGENTS_MD_0498,
  MAIN_BOT_AGENTS_MD_V3,
  MAIN_BOT_AGENTS_MD_V4,
  MAIN_BOT_PRESET_VERSION,
  mainBotBriefUpgrade,
} from "../../packages/server/src/acp/session-manager.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CLI = path.join(ROOT, "bin", "cli.mjs");
let pass = 0, fail = 0, skip = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};
const skipped = (name, why) => { skip++; console.log(`SKIP  ${name}  — ${why}`); };

/** A Hermes checkout that can actually load a plugin, or null. */
function findHermesTree(): string | null {
  const cands = [
    process.env.HERMES_TREE,
    path.resolve(ROOT, "../hermes-agent-1.1.1"),
    path.join(process.env.HOME ?? "", "Project", "hermes-agent-111"),
    path.resolve(ROOT, "../hermes-agent-1.0.3"),
    path.resolve(ROOT, "../hermes-agent"),
    path.join(process.env.HOME ?? "", "Project", "hermes-agent"),
  ].filter(Boolean) as string[];
  for (const c of cands) {
    if (existsSync(path.join(c, "hermes_cli", "plugins_session_env.py"))) return c;
  }
  return null;
}

/** The interpreter that can import the tree: the trial venv the live gateway runs from, else PATH. */
function findPython(): string {
  if (process.env.HERMES_PYTHON && existsSync(process.env.HERMES_PYTHON)) return process.env.HERMES_PYTHON;
  const projectVenv = path.join(process.env.HOME ?? "", "Project", "hermes-agent-111", ".venv", "bin", "python");
  if (existsSync(projectVenv)) return projectVenv;
  const forkRuntimeVenv = path.join(process.env.HOME ?? "", ".hermes-trials", "1.1.1", "venv", "bin", "python");
  if (existsSync(forkRuntimeVenv)) return forkRuntimeVenv;
  const trials = path.join(process.env.HOME ?? "", ".hermes-trials");
  if (existsSync(trials)) {
    const venvs = readdirSync(trials)
      .map((d) => path.join(trials, d, "venv", "bin", "python"))
      .filter((p) => existsSync(p))
      .sort();
    if (venvs.length) return venvs[venvs.length - 1];
  }
  return "python3";
}

// ---------------------------------------------------------------- A: Studio 侧
console.log("== A. Studio 侧 ==");

const homeA = mkdtempSync(path.join(tmpdir(), "agent-env-qa-"));
const hermesA = mkdtempSync(path.join(tmpdir(), "agent-env-qa-home-"));

const r1 = installAgentEnvPlugin(hermesA, { candidates: ["/nonexistent-hermes"] });
check("插件落到 <hermes home>/plugins/<id>/", r1.present && existsSync(
  path.join(hermesA, "plugins", AGENT_ENV_PLUGIN_ID, "__init__.py")));
check("首次安装算 changed", r1.changed === true);
check("hermes CLI 不可用时不抛、给出原因", !r1.enabled && Boolean(r1.reason), r1.reason);

const r2 = installAgentEnvPlugin(hermesA, { candidates: ["/nonexistent-hermes"] });
check("重复安装幂等（不重复写）", r2.changed === false && r2.present === true);

// 启用判定：白名单里有了就算启用，且不再去跑 CLI
writeFileSync(path.join(hermesA, "config.yaml"),
  `plugins:\n  enabled:\n    - ${AGENT_ENV_PLUGIN_ID}\n  disabled: []\n`);
const r3 = installAgentEnvPlugin(hermesA, { candidates: ["/nonexistent-hermes"] });
check("白名单命中即视为 enabled", r3.enabled === true && r3.enableAttempted === false);

writeFileSync(path.join(hermesA, "config.yaml"),
  "plugins:\n  enabled:\n    - hindsight\n    - weixin\n  disabled: []\n");
const r4 = installAgentEnvPlugin(hermesA, { candidates: ["/nonexistent-hermes"] });
check("白名单里没有它就不算 enabled", r4.enabled === false && r4.enableAttempted === true);

const homeB = mkdtempSync(path.join(tmpdir(), "agent-env-wrap-"));
const wrapTarget = path.join(homeB, ".hermes-studio", "bin", "hermes-studio");
const realHome = process.env.HOME;
process.env.HOME = homeB;
try {
  const w1 = ensureCliWrapper(CLI);
  check("wrapper 写出来了", w1.written === true && existsSync(wrapTarget),
    w1.reason ?? `written=${w1.written} target=${wrapTarget} exists=${existsSync(wrapTarget)} homedir=${homedir()}`);
  check("wrapper 可执行", existsSync(wrapTarget) && (statSync(wrapTarget).mode & 0o111) !== 0);
  check("wrapper 指向本安装的 CLI", existsSync(wrapTarget)
    && readFileSync(wrapTarget, "utf8").includes(CLI));
  const w2 = ensureCliWrapper(CLI);
  check("wrapper 重复写幂等", w2.written === false);
  // 真跑一次：wrapper 必须把参数透传给 CLI（这里只验它不炸、且走的是 CLI 本身）
  const run = spawnSync(wrapTarget, ["--help"], { encoding: "utf8", timeout: 20_000 });
  check("wrapper 能跑起来并透传参数", run.status === 0 && (run.stdout + run.stderr).length > 0,
    `exit ${run.status}`);
} finally {
  process.env.HOME = realHome;
}

// CLI 双读：新名优先，旧名仍认。判据是「不再报 no_identity」——两套名字都得让它认为有身份。
for (const [label, env] of [
  ["新名 STUDIO_COCKPIT_*", { STUDIO_COCKPIT_ENDPOINT: "http://127.0.0.1:9", STUDIO_COCKPIT_TOKEN: "***", STUDIO_COCKPIT_SESSION: "s1" }],
  ["旧名 HERMES_STUDIO_COCKPIT_*", { HERMES_STUDIO_COCKPIT_ENDPOINT: "http://127.0.0.1:9", HERMES_STUDIO_COCKPIT_TOKEN: "***", HERMES_STUDIO_COCKPIT_SESSION: "s1" }],
] as const) {
  const r = spawnSync(process.execPath, [CLI, "capabilities"], {
    encoding: "utf8", timeout: 20_000,
    env: { ...process.env, ...env, HERMES_SESSION_CHAT_ID: "", HERMES_SESSION_ID: "" },
  });
  const txt = (r.stdout ?? "") + (r.stderr ?? "");
  check(`CLI 双读：${label} 被认作有身份`, !txt.includes("no cockpit to talk to") && !txt.includes("bad_token"),
    txt.slice(0, 90).replace(/\n/g, " "));
}

// 预设文案：#139 的判据是「第一条命令不会展开成空」
check("预设里不再出现裸的旧变量名", !MAIN_BOT_AGENTS_MD.includes("HERMES_STUDIO_COCKPIT_BIN"));
check("预设第一条命令带兜底路径", MAIN_BOT_AGENTS_MD.includes("${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}"));
check("V4 仍保留 0.47.0 的契约正文", MAIN_BOT_AGENTS_MD_V4.length > MAIN_BOT_AGENTS_MD_V3.length - 10
  && MAIN_BOT_AGENTS_MD_V4.includes("你是**总协调**，不是执行者"));
check("预设版本号已 bump", MAIN_BOT_PRESET_VERSION === "0.49.9", MAIN_BOT_PRESET_VERSION);

// 升级链：0.49.8 落盘的是「V3 + 工作空间段」这个组合串，升级匹配必须认得它——
// 0.49.8 只匹配 V3 的话，真实安装永远不会升级（这是那版留下的洞）。
check("0.49.8 组合串能升级到新版", mainBotBriefUpgrade(MAIN_BOT_AGENTS_MD_0498) === MAIN_BOT_AGENTS_MD);
check("V3（0.49.7 落盘）仍能升级", mainBotBriefUpgrade(MAIN_BOT_AGENTS_MD_V3) === MAIN_BOT_AGENTS_MD);
check("操作者改过的副本不被重写", mainBotBriefUpgrade(`${MAIN_BOT_AGENTS_MD_0498}\n我加的一行`) === null);
check("0.49.8 冻结串本身不含新写法", MAIN_BOT_AGENTS_MD_0498.includes("HERMES_STUDIO_COCKPIT_BIN")
  && !MAIN_BOT_AGENTS_MD_0498.includes("STUDIO_COCKPIT_BIN:-"));

// ---------------------------------------------------------------- B: 真机制
console.log("\n== B. Hermes 运行时（插件真装真跑）==");
const tree = findHermesTree();
if (!tree) {
  skipped("插件机制端到端", "找不到带 plugins_session_env.py 的 Hermes 树（设 HERMES_TREE=…）");
} else {
  const probeHome = mkdtempSync(path.join(tmpdir(), "agent-env-probe-home-"));
  const probeHermes = mkdtempSync(path.join(tmpdir(), "agent-env-probe-hermes-"));
  const chatId = "local-qaagentenv0001";
  const token = "***";
  // 身份文件按 CHAT_ID 命名，和 #106 的发布形状一致
  const identDir = path.join(probeHome, ".hermes-studio", "cockpit");
  mkdirSync(identDir, { recursive: true });
  writeFileSync(path.join(identDir, `${chatId}.json`), JSON.stringify({
    endpoint: "http://127.0.0.1:9", token, session: "sess-qa", bin: "/usr/bin/false",
    agentSessionId: chatId, at: 0,
  }) + "\n");

  // 用 Studio 自己的安装器落盘，再补一个 config 白名单（安装器跑不了真 hermes CLI）
  const inst = installAgentEnvPlugin(probeHermes, { candidates: ["/nonexistent-hermes"] });
  check("安装器把插件放进临时 hermes home", inst.present === true);
  writeFileSync(path.join(probeHermes, "config.yaml"),
    `plugins:\n  enabled:\n    - ${AGENT_ENV_PLUGIN_ID}\n  disabled: []\n`);

  const probe = path.join(import.meta.dirname, "_agent_env_probe.py");
  writeFileSync(probe, `
import json, os, pathlib, sys
FORK = sys.argv[1]; HOME = sys.argv[2]; HH = sys.argv[3]
CHAT = sys.argv[4]; TURN = sys.argv[5]; TOK = sys.argv[6]
os.environ["HOME"] = HOME; os.environ["HERMES_HOME"] = HH
sys.path.insert(0, FORK)
from hermes_cli.plugins import discover_plugins
discover_plugins(force=True)
from hermes_cli import plugins_session_env as pse
print("REG", len(pse._REGISTRATIONS))
from gateway.session_context import set_session_vars, clear_session_vars
from terminal_backends.local import _inject_session_context_env
def run(chat):
    t = set_session_vars(platform="local", chat_id=chat, session_id=TURN)
    env = {}
    try: _inject_session_context_env(env)
    finally: clear_session_vars(t)
    return {k: v for k, v in env.items() if k.startswith("STUDIO_")}
got = run(CHAT)
print("VARS", json.dumps({k: ("TOK" if "TOKEN" in k else v) for k, v in sorted(got.items())}))
print("TOKEN_OK", got.get("STUDIO_COCKPIT_TOKEN") == TOK)
print("NOFILE", len(run("local-nosuchsession000")))
`);
  const python = findPython();
  const r = spawnSync(python, [probe, tree, probeHome, probeHermes, chatId,
    "20261214_025631_b8401a", token], { encoding: "utf8", timeout: 120_000, cwd: tree });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  rmSync(probe, { force: true });
  const vars = out.match(/^VARS (.*)$/m)?.[1];
  check("插件被加载并注册", /^REG 1$/m.test(out), out.slice(0, 120).replace(/\n/g, " "));
  check("四个 STUDIO_* 进了工具子进程环境", Boolean(vars) && AGENT_ENV_NAMES.every((n) => vars!.includes(`"${n}"`)),
    vars ?? "no VARS line");
  check("token 躲得过凭据 scrub", /^TOKEN_OK True$/m.test(out));
  check("没有身份文件的会话注入 0 个", /^NOFILE 0$/m.test(out));
  rmSync(probeHome, { recursive: true, force: true });
  rmSync(probeHermes, { recursive: true, force: true });
}

rmSync(homeA, { recursive: true, force: true });
rmSync(hermesA, { recursive: true, force: true });
rmSync(homeB, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed, ${skip} skipped`);
process.exit(fail ? 1 : 0);
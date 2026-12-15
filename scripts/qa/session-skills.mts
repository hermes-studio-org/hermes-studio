// #142 回归守卫：Studio 把安装目录技能根写进会话身份文件，自带插件按会话注册给 Hermes 技能发现。
// Run: npx tsx scripts/qa/session-skills.mts
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AGENT_ENV_PLUGIN_ID, installAgentEnvPlugin } from "../../packages/server/src/cockpit/agent-env.ts";
import { publishIdentity, unpublishIdentity } from "../../packages/server/src/cockpit/identity-file.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};
const tmp = mkdtempSync(path.join(tmpdir(), "session-skills-qa-"));
try {
  // 1) identity file carries the install's skills root (and unpublish removes it)
  const home = path.join(tmp, "home");
  mkdirSync(home, { recursive: true });
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  const skillsRoot = path.join(tmp, "install", "skills");
  mkdirSync(skillsRoot, { recursive: true });
  try {
    publishIdentity({
      endpoint: "http://127.0.0.1:8788", token: "tok", session: "s1",
      bin: "/opt/studio/bin/hermes-studio.mjs", skills: skillsRoot, agentSessionId: "chat-a", at: Date.now(),
    });
    const file = path.join(home, ".hermes-studio", "cockpit", "chat-a.json");
    check("identity file written with skills root", existsSync(file) && JSON.parse(readFileSync(file, "utf8")).skills === skillsRoot);
    unpublishIdentity("chat-a");
    check("unpublish removes identity file", !existsSync(file));
    publishIdentity({
      endpoint: "http://127.0.0.1:8788", token: "tok", session: "s1",
      bin: "/opt/studio/bin/hermes-studio.mjs", skills: skillsRoot, agentSessionId: "chat-a", at: Date.now(),
    });
  } finally {
    process.env.HOME = oldHome;
  }

  // 2) plugin registers a session-skill-dirs resolver when the runtime has the hook,
  //    resolves the root from the identity file, and ignores sessions/files without one.
  const hermesHome = path.join(tmp, "hermes-home");
  const inst = installAgentEnvPlugin(hermesHome, { candidates: ["/nonexistent-hermes"] });
  const pluginPy = path.join(hermesHome, "plugins", AGENT_ENV_PLUGIN_ID, "__init__.py");
  check("plugin installed", inst.present && existsSync(pluginPy));
  const code = `
import importlib.util, json, os, sys
plugin_py, identity_dir, skills = sys.argv[1:4]
os.environ["HERMES_STUDIO_IDENTITY_DIR"] = identity_dir

class Ctx:
    def __init__(self): self.names = None; self.env_resolver = None; self.skill_resolver = None
    def register_session_env(self, names, resolver): self.names = names; self.env_resolver = resolver
    def register_session_skill_dirs(self, resolver): self.skill_resolver = resolver

class OldCtx:
    def __init__(self): self.names = None
    def register_session_env(self, names, resolver): self.names = names

spec = importlib.util.spec_from_file_location("studio_plugin", plugin_py)
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)

ctx = Ctx(); mod.register(ctx)
assert ctx.skill_resolver is not None, "resolver not registered"
assert ctx.skill_resolver("chat-a") == [skills], ctx.skill_resolver("chat-a")
assert ctx.skill_resolver("chat-unknown") == []
os.remove(os.path.join(identity_dir, "chat-b.json")) if False else None
# identity exists but skills path is gone -> no root
with open(os.path.join(identity_dir, "chat-c.json"), "w") as f: json.dump({"skills": "/no/such/skills"}, f)
assert ctx.skill_resolver("chat-c") == []

old = OldCtx(); mod.register(old)
assert old.names, "older runtime still gets the env registration"
print("OK")
`;
  const identDir = path.join(tmp, "identity");
  mkdirSync(identDir, { recursive: true });
  writeFileSync(path.join(identDir, "chat-a.json"), JSON.stringify({ endpoint: "e", token: "t", session: "s", bin: "b", skills: skillsRoot }));
  const py = spawnSync("python3", ["-c", code, pluginPy, identDir, skillsRoot], { encoding: "utf8", timeout: 20_000 });
  check("plugin resolves per-session skills root + tolerates older ctx", py.status === 0 && py.stdout.includes("OK"),
    (py.stdout + py.stderr).trim().split("\n").slice(-4).join(" | "));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\nsession-skills: ${pass} ok / ${fail} FAIL`);
process.exit(fail ? 1 : 0);

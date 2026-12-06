// skill detail scope — red/green units (0.44.1).
//
// The usage popover used to ask /api/skills/content with NO home/profile, which resolved the skill
// against the server's inherited HERMES_HOME instead of the session's backend home. On a real home
// that meant 读取失败. This pins the session-scoped resolver and the shared content reader.
//
//   npx tsx scripts/qa/skill-scope-units.mts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scopeForSession, skillContent } from "../../packages/server/src/skills.ts";

let pass = 0, fail = 0;
const check = (name: string, fn: () => void) => {
  try { fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { fail++; console.error(`  FAIL ${name} — ${(e as Error).message}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-scope-"));
const home = path.join(tmp, "home");
const root = path.join(home, "profiles", "coder");
const skillsRoot = path.join(root, "skills");
fs.mkdirSync(skillsRoot, { recursive: true });
const file = path.join(skillsRoot, "alpha", "SKILL.md");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, "---\nname: alpha\ndescription: alpha\n---\n\n# alpha\n\nAlpha body\n");
const catalogFile = path.join(tmp, "catalog.json");
fs.writeFileSync(catalogFile, JSON.stringify({
  ok: true, home: root, skillsDir: skillsRoot,
  skills: [{ name: "alpha", description: "alpha", source: "local", status: "unique", path: file, root: skillsRoot }],
}));
const env = { ...process.env, AGENTUS_SKILLS_CATALOG_FIXTURE: catalogFile };

const store = {
  getSession: (id: string) => id === "s1" ? { backend: "hermes" } : undefined,
  getBackend: (id: string) => id === "hermes" ? { home, profile: "coder" } : null,
};

check("会话作用域取 backend 行的 home/profile，而不是进程继承的 home", () => {
  const scope = scopeForSession(store as never, "s1", env);
  assert.equal(scope.root, root);
  assert.equal(scope.profile, "coder");
  assert.equal(scope.home, home);
});

check("未知会话直接 404，不回落到别的 home", () => {
  assert.throws(
    () => scopeForSession(store as never, "missing", { ...env, HERMES_HOME: path.join(tmp, "other") }),
    /unknown session: missing/,
  );
});

check("builtin 空 home 用显式 defaultHome，不读 HERMES_HOME", () => {
  const nullHome = {
    getSession: () => ({ backend: "builtin" }),
    getBackend: (id: string) => id === "builtin" ? { home: null, profile: null } : null,
  };
  const scope = scopeForSession(
    nullHome as never, "s1", { ...env, HERMES_HOME: path.join(tmp, "other") }, root,
  );
  assert.equal(scope.home, root);
  assert.equal(scope.root, root);
});

check("session-scoped 内容读取拿到的是这个 profile 的 SKILL.md 正文", () => {
  const scope = scopeForSession(store as never, "s1", env);
  const body = skillContent(scope, "alpha", null, env) as { content: string; markdown: string };
  assert.match(body.content, /Alpha body/);
  assert.match(body.markdown, /# alpha/);
});

check("变异判据：换一个 backend profile，作用域随之改变（不是写死的 root）", () => {
  const other = scopeForSession({
    getSession: () => ({ backend: "other" }),
    getBackend: (id: string) => id === "other" ? { home, profile: "other" } : null,
  } as never, "s1", env);
  assert.equal(other.root, path.join(home, "profiles", "other"));
  assert.notEqual(other.root, root);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nskill scope：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

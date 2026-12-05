// Skills page sweep (v0.41.0 requirement B) — REST + served-bundle UI states.
//
//   npx tsx scripts/qa/skills-page-sweep.mts
//
// Self-contained: a scratch server on a free port, a fixture Hermes home, and a catalog
// fixture injected through AGENTUS_SKILLS_CATALOG_FIXTURE (so the suite never needs the
// operator's live Hermes home, and never writes to it). The fixture exercises the exact
// shapes the real Hermes adapter emits; `skills-catalog.py` was separately verified
// against the real ~/.hermes before this suite was written.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createServer as createTcp } from "node:net";
import { fileURLToPath } from "node:url";
import { decorateSkills, inspectExternalDirs, readUsage, resolveScope, sortSkills, SkillsError, assertWithinRoot } from "../../packages/server/src/skills.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const killGroup = (target) => {
  const pid = typeof target === "number" ? target : target?.pid;
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
};
const CHILDREN = new Set();
process.on("exit", () => { for (const c of CHILDREN) killGroup(c); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${detail ? ` — ${detail}` : ""}`);
};

async function freePort() {
  return new Promise((res, rej) => {
    const s = createTcp();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
  });
}
async function boot(port, dataDir, extraEnv) {
  const proc = spawn(path.join(ROOT, "node_modules/.bin/tsx"), ["packages/server/src/index.ts"], {
    detached: true, cwd: ROOT,
    env: {
      ...process.env, NODE_ENV: "development",
      HERMES_STUDIO_PORT: String(port), HERMES_STUDIO_DATA: dataDir,
      HERMES_STUDIO_USERNAME: "qa-skills", HERMES_STUDIO_PASSWORD: "qa-skills-password",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  CHILDREN.add(proc);
  let log = "";
  proc.stdout.on("data", (d) => { log += String(d); });
  proc.stderr.on("data", (d) => { log += String(d); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${base}/healthz`); if (r.status > 0) return { proc, base, log: () => log }; } catch { /* booting */ }
    await sleep(250);
  }
  killGroup(proc);
  throw new Error(`server never came up: ${log}`);
}

// ---- fixture home (never under ~/.hermes: that would be the operator's live tree) ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agentus-skills-qa-"));
const home = path.join(tmp, "home");
const root = path.join(home, "profiles", "coder");
const skillsRoot = path.join(root, "skills");
fs.mkdirSync(skillsRoot, { recursive: true });
fs.mkdirSync(path.join(skillsRoot, "missing-placeholder"), { recursive: true });

const md = (name, body) => {
  const dir = path.join(skillsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} 的描述\n---\n\n# ${name}\n\n${body}\n`);
  return path.join(dir, "SKILL.md");
};
const alpha = md("alpha", "Alpha body");
const beta = md("beta", "Beta body");
const gamma = md("gamma", "Gamma body");
const external = path.join(tmp, "external");
fs.mkdirSync(external, { recursive: true });
const deltaDir = path.join(external, "delta");
fs.mkdirSync(deltaDir, { recursive: true });
fs.writeFileSync(path.join(deltaDir, "SKILL.md"), "---\nname: delta\ndescription: 外部技能\n---\n\n# delta\n");
// A skill whose SKILL.md is a symlink OUT of the allowed root — must be refused, not resolved.
const escapeDir = path.join(skillsRoot, "escape");
fs.mkdirSync(escapeDir, { recursive: true });
fs.symlinkSync("/etc/passwd", path.join(escapeDir, "SKILL.md"));
// A regular file used as an "external dir" → notDir anomaly.
fs.writeFileSync(path.join(tmp, "not-a-dir"), "x");
// Missing path → missing anomaly; local skills dir → duplicate anomaly.
fs.writeFileSync(path.join(root, "config.yaml"), [
  "skills:",
  "  external_dirs:",
  `    - ${path.join(tmp, "does-not-exist")}`,
  `    - ${path.join(tmp, "not-a-dir")}`,
  `    - ${skillsRoot}`,
  "  disabled: []",
  "",
].join("\n"));
fs.writeFileSync(path.join(skillsRoot, ".usage.json"), JSON.stringify({
  alpha: { use_count: 5, view_count: 999, patch_count: 999, last_used_at: "2026-11-01T00:00:00Z" },
  beta: { use_count: 12, view_count: 1, patch_count: 1, last_used_at: "2026-12-01T00:00:00Z" },
  gamma: { use_count: 0, view_count: 500, patch_count: 500, last_used_at: "2026-10-01T00:00:00Z" },
  delta: { use_count: 2, view_count: 2, patch_count: 2, locked: true, last_used_at: "2026-11-15T00:00:00Z" },
  escape: { use_count: 1, view_count: 0, patch_count: 0 },
}, null, 2));

const catalog = {
  ok: true, home: root, skillsDir: skillsRoot,
  skills: [
    { name: "alpha", declaredName: "alpha", description: "alpha 的描述", category: "creative", source: "bundled", tier: "local", status: "unique", disabled: false, locked: false, path: alpha, root: skillsRoot },
    { name: "beta", declaredName: "beta", description: "beta 的描述", category: "", source: "agent", tier: "local", status: "unique", disabled: false, locked: false, path: beta, root: skillsRoot },
    { name: "gamma", declaredName: "gamma", description: "gamma 的描述", category: "creative", source: "hub", tier: "local", status: "unique", disabled: true, locked: false, path: gamma, root: skillsRoot },
    { name: "delta", declaredName: "delta", description: "外部技能", category: "", source: "external", tier: "external", status: "unique", disabled: false, locked: true, path: path.join(deltaDir, "SKILL.md"), root: deltaDir, sourcePath: deltaDir },
    { name: "escape", declaredName: "escape", description: "越界链接", category: "", source: "local", tier: "local", status: "unique", disabled: false, locked: false, path: path.join(escapeDir, "SKILL.md"), root: escapeDir },
  ],
  externalDirs: [external], counts: { total: 5 },
};
const catalogFile = path.join(tmp, "catalog.json");
fs.writeFileSync(catalogFile, JSON.stringify(catalog));

// ---- pure-function assertions (the red/green target) ----
const usage = readUsage(path.join(skillsRoot, ".usage.json"));
const rows = decorateSkills(catalog.skills, usage);
const byUsage = sortSkills(rows, "usage");
check("use_count 降序：beta(12) > alpha(5) > delta(2) > escape(1) > gamma(0)",
  byUsage.map((r) => r.name).join(",") === "beta,alpha,delta,escape,gamma",
  byUsage.map((r) => `${r.name}:${r.useCount}`).join(" "));
check("view_count / patch_count 不混入 useCount",
  byUsage.find((r) => r.name === "alpha")?.useCount === 5 &&
  !("viewCount" in (byUsage[0] as object)) && !("patchCount" in (byUsage[0] as object)));
check("最近使用按 last_used_at，而非 use_count",
  sortSkills(rows, "recent")[0]?.name === "beta");
const scope = resolveScope({ home, profile: "coder" });
check("profile 解析到 <home>/profiles/<profile>",
  scope.root === path.join(home, "profiles", "coder") && scope.label === `${home} · coder`, scope.label);
let escaped = false;
try { assertWithinRoot(skillsRoot, path.join(escapeDir, "SKILL.md")); } catch (e) { escaped = e instanceof SkillsError && e.code === "escape"; }
check("realpath 越界被拒绝", escaped);
const entries = inspectExternalDirs([
  path.join(tmp, "does-not-exist"), path.join(tmp, "not-a-dir"), skillsRoot,
], scope, [external]);
check("外部路径三种异常：missing / notdir / duplicate",
  entries.filter((e) => !e.fromEnv).map((e) => e.issue).join(",") === "missing,notdir,duplicate",
  entries.map((e) => `${path.basename(e.raw)}:${e.issue}`).join(" "));
check("实际生效的外部目录也出现在对照里（来自环境变量）",
  entries.some((e) => e.fromEnv && e.raw === external && e.issue === null), external);

// ---- live REST assertions ----
const port = await freePort();
const data = path.join(tmp, "server-data");
const server = await boot(port, data, {
  AGENTUS_SKILLS_CATALOG_FIXTURE: catalogFile,
});
const token = fs.readFileSync(path.join(data, "auth.token"), "utf8").trim();
const call = async (p, init = {}, withAuth = true) => {
  const r = await fetch(`${server.base}${p}`, {
    ...init,
    headers: { "content-type": "application/json", ...(withAuth ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
    redirect: "manual",
  });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
};
const q = `?home=${encodeURIComponent(home)}&profile=coder`;
try {
  check("GET /api/skills 匿名访问被 401 拒绝", (await call(`/api/skills${q}`, {}, false)).status === 401);
  const list = await call(`/api/skills${q}`);
  check("REST 列表返回合并后的 5 条", list.status === 200 && list.body.skills?.length === 5, `status=${list.status}`);
  check("REST 排序默认 use_count 降序",
    list.body.skills?.map((s) => s.name).join(",") === "beta,alpha,delta,escape,gamma",
    list.body.skills?.map((s) => `${s.name}:${s.useCount}`).join(" "));
  check("REST 顶部携带作用域标签", list.body.scope?.label === `${home} · coder`, JSON.stringify(list.body.scope));
  check("REST 保留 provenance / disabled / locked",
    list.body.skills?.find((s) => s.name === "gamma")?.source === "hub" &&
    list.body.skills?.find((s) => s.name === "gamma")?.disabled === true &&
    list.body.skills?.find((s) => s.name === "delta")?.locked === true);
  check("REST 列出外部路径三种异常",
    list.body.externalDirs?.filter((e) => !e.fromEnv).map((e) => e.issue).join(",") === "missing,notdir,duplicate",
    list.body.externalDirs?.map((e) => `${path.basename(e.raw)}:${e.issue}`).join(","));
  check("REST 不返回 viewCount / patchCount 字段",
    !list.body.skills?.some((s) => "viewCount" in s || "patchCount" in s));

  const badScope = await call(`/api/skills?home=relative&profile=coder`);
  check("非法 home 被显式拒绝（400）", badScope.status === 400, JSON.stringify(badScope.body).slice(0, 120));
  const usageRes = await call(`/api/skills/usage${q}&days=7`);
  check("REST usage 只用 use_count 累计",
    usageRes.status === 200 && usageRes.body.totalUses === 20 && usageRes.body.top?.[0]?.name === "beta",
    `total=${usageRes.body.totalUses}`);

  const symlink = await call(`/api/skills/content${q}&name=escape`);
  check("symlink 越界读文件返回 403", symlink.status === 403 && symlink.body.error === "escape",
    `${symlink.status} ${JSON.stringify(symlink.body).slice(0, 100)}`);
  const traversal = await call(`/api/skills/content${q}&name=alpha&file=${encodeURIComponent("../../etc/passwd")}`);
  check("相对路径越界返回 400", traversal.status === 400, `${traversal.status}`);
  const content = await call(`/api/skills/content${q}&name=alpha`);
  check("详情含正文 / frontmatter / 文件树", content.status === 200 &&
    content.body.markdown.includes("Alpha body") && content.body.frontmatter.includes("name: alpha") &&
    Array.isArray(content.body.files), `${content.status}`);

  const toggleNoConfirm = await call(`/api/skills/toggle${q}`, { method: "PUT", body: JSON.stringify({ name: "beta", enabled: false }) });
  check("toggle 无确认令牌同样被拒绝（400）", toggleNoConfirm.status === 400, `${toggleNoConfirm.status}`);
  const toggle = await call(`/api/skills/toggle${q}`, { method: "PUT", body: JSON.stringify({ name: "beta", enabled: false, confirm: "SAVE" }) });
  const cfgText = fs.readFileSync(path.join(root, "config.yaml"), "utf8");
  check("toggle 写入 config.yaml 并备份", toggle.status === 200 && toggle.body.backup === true &&
    cfgText.includes("beta") && fs.readdirSync(root).some((f) => f.startsWith("config.yaml.bak.")),
    `status=${toggle.status}`);
  const noConfirm = await call(`/api/skills/file${q}`, { method: "PUT", body: JSON.stringify({ name: "alpha", content: "bad" }) });
  check("无确认令牌的写操作被拒绝（400）", noConfirm.status === 400, `${noConfirm.status}`);
  const externalWrite = await call(`/api/skills/file${q}`, { method: "PUT", body: JSON.stringify({ name: "delta", content: "unlocked body", confirm: "SAVE" }) });
  check("外部技能未解锁时服务端拒绝写入（403）", externalWrite.status === 403 && externalWrite.body.error === "readonly",
    `${externalWrite.status} ${JSON.stringify(externalWrite.body).slice(0, 90)}`);
  const unlock = await call(`/api/skills/unlock${q}`, { method: "PUT", body: JSON.stringify({ name: "delta", confirm: "UNLOCK" }) });
  check("unlock 改 .usage.json 并留备份", unlock.status === 200 &&
    fs.readdirSync(skillsRoot).some((f) => f.startsWith(".usage.json.bak.")) &&
    JSON.parse(fs.readFileSync(path.join(skillsRoot, ".usage.json"), "utf8")).delta.locked === false,
    `status=${unlock.status}`);
  const externalWriteAfter = await call(`/api/skills/file${q}`, { method: "PUT", body: JSON.stringify({ name: "delta", content: "unlocked body", confirm: "SAVE" }) });
  check("显式解锁后写入外部技能成功", externalWriteAfter.status === 200 &&
    fs.readFileSync(path.join(deltaDir, "SKILL.md"), "utf8").includes("unlocked body"), `${externalWriteAfter.status}`);
  const saveDirs = await call(`/api/skills/external-dirs${q}`, { method: "PUT", body: JSON.stringify({ dirs: [external], confirm: "SAVE" }) });
  check("外部目录保存后显式回报异常", saveDirs.status === 200 &&
    Array.isArray(saveDirs.body.entries) && saveDirs.body.dirs.length === 1, `${saveDirs.status}`);

  // Served bundle carries the UI states (the full browser E2E is reported separately).
  const dist = path.join(ROOT, "packages/web/dist/index.html");
  if (fs.existsSync(dist)) {
    const html = fs.readFileSync(dist, "utf8");
    const asset = /src="\/(assets\/[^"]+\.js)"/.exec(html)?.[1];
    const js = asset ? fs.readFileSync(path.join(ROOT, "packages/web/dist", asset), "utf8") : "";
    check("构建产物含技能页 UI 钩子（scope / 排序 / 异常 / 详情）",
      ["skills-scope", "skills-sort", "skills-external-dirs", "skill-frontmatter", "skill-row"].every((k) => js.includes(k)),
      `asset=${asset ?? "none"}`);
  } else {
    check("构建产物含技能页 UI 钩子（scope / 排序 / 异常 / 详情）", false, "dist missing — run npm run build first");
  }
} finally {
  killGroup(server.proc);
  CHILDREN.delete(server.proc);
}

console.log(`\n${fail ? "RED" : "GREEN"}  ${pass} passed / ${fail} failed  (fixture ${tmp})`);
process.exitCode = fail ? 1 : 0;

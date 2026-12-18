// White-label brand sweep: proves the display layer follows ONE brand record at runtime, with no
// rebuild and no reinstall, while the contract layer stays frozen.
//
// What it starts (all on scratch ports, all with a temp data dir):
//   DEFAULT  — no brand config   → HTML/manifest/sw are the built files, byte for byte
//   ACME     — <DATA>/brand.json + <DATA>/brand/icons/ → every display surface says "Acme Studio"
//   ENVBRAND — HERMES_STUDIO_BRAND file wins over <DATA>/brand.json
//   TITLE    — HERMES_STUDIO_TITLE wins over brand.json's name (shortName still from the file)
//   BASIC    — HERMES_STUDIO_BASIC_AUTH: 401 body + WWW-Authenticate realm follow the brand
// Plus: the APK name unification (/hermes-studio-companion.apk canonical, legacy /agentus-companion.apk
// alias), the CLI USAGE description sentence, and the notify probe titles (own test bed).
//
//   node scripts/qa/brand-sweep.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_BRAND } from "../../packages/shared/src/brand.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const ACME = {
  name: "Acme Studio",
  shortName: "Acme",
  description: "Acme's own cockpit for ACP agents.",
  tagline: "ship it on time",
  themeColor: "#123456",
};
// 1x1 PNG (67 bytes) — content only matters for byte-comparison, not for rendering.
const ACME_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function seedData({ brand, icons, envBrand } = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "brand-sweep-"));
  if (brand) fs.writeFileSync(path.join(data, "brand.json"), JSON.stringify(brand, null, 2));
  if (icons) {
    const dir = path.join(data, "brand", "icons");
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, buf] of Object.entries(icons)) fs.writeFileSync(path.join(dir, name), buf);
  }
  if (envBrand) {
    const f = path.join(data, "env-brand.json");
    fs.writeFileSync(f, JSON.stringify(envBrand, null, 2));
    return { data, envBrandFile: f };
  }
  return { data };
}

async function start(port, data, extraEnv = {}) {
  const env = {
    ...process.env,
    HERMES_STUDIO_PORT: String(port),
    HERMES_STUDIO_DATA: data,
    HERMES_STUDIO_DEV: "1",
    HERMES_STUDIO_AUTH: "off",
  };
  delete env.HERMES_STUDIO_TITLE;
  delete env.HERMES_STUDIO_BRAND;
  delete env.HERMES_STUDIO_BASIC_AUTH;
  delete env.HERMES_STUDIO_BASE;
  Object.assign(env, extraEnv);
  const child = spawn(process.execPath, ["--import", "tsx", "packages/server/src/index.ts"], {
    cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (b) => { log += String(b); });
  child.stderr.on("data", (b) => { log += String(b); });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`server ${port} exited: ${log.slice(-800)}`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (r.ok || r.status === 401) return { child, log: () => log };
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error(`server ${port} never answered /healthz: ${log.slice(-800)}`);
}
async function stop(s) {
  if (!s?.child) return;
  s.child.kill("SIGTERM");
  for (let i = 0; i < 50 && s.child.exitCode === null; i++) await sleep(100);
  if (s.child.exitCode === null) s.child.kill("SIGKILL");
}
const get = async (port, p, headers = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers, redirect: "manual" });
  const buf = Buffer.from(await r.arrayBuffer());
  return {
    status: r.status, headers: r.headers, buf,
    body: () => buf.toString("utf8"),
    text: buf.toString("utf8"),
    cache: r.headers.get("cache-control") ?? "",
  };
};

// ---- CLI USAGE (description sentence follows the brand; command name never does) ---------------
function cliHelp(extraEnv) {
  return new Promise((resolve) => {
    const env = { ...process.env, HERMES_STUDIO_DATA: fs.mkdtempSync(path.join(os.tmpdir(), "brand-cli-")) };
    delete env.HERMES_STUDIO_BRAND;
    delete env.HERMES_STUDIO_TITLE;
    Object.assign(env, extraEnv);
    const child = spawn(process.execPath, ["bin/hermes-studio.mjs", "--help"], { cwd: REPO, env });
    let out = "";
    child.stdout.on("data", (b) => { out += String(b); });
    child.stderr.on("data", (b) => { out += String(b); });
    child.on("close", () => resolve(out));
  });
}

const distDir = path.join(REPO, "packages/web/dist");
const distHtml = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
const distManifest = fs.readFileSync(path.join(distDir, "manifest.webmanifest"), "utf8");
const distSw = fs.readFileSync(path.join(distDir, "sw.js"), "utf8");

const d0 = seedData({}).data;
const d1 = seedData({ brand: ACME, icons: { "icon-192.png": ACME_PNG, "hermes-studio-mark.svg": "<svg/>" } }).data;
const d2 = seedData({ brand: { name: "Data Brand" }, envBrand: { name: "Env Brand", shortName: "Env" } });
const d3 = seedData({ brand: { name: "Data Brand", shortName: "DB" } }).data;
const d4 = seedData({ brand: ACME }).data;

const DEFAULT_PORT = 8941, ACME_PORT = 8942, ENV_PORT = 8943, TITLE_PORT = 8944, BASIC_PORT = 8945;
const live = [];
try {
  live.push(await start(DEFAULT_PORT, d0));
  live.push(await start(ACME_PORT, d1));
  live.push(await start(ENV_PORT, d2.data, { HERMES_STUDIO_BRAND: d2.envBrandFile }));
  live.push(await start(TITLE_PORT, d3, { HERMES_STUDIO_TITLE: "Box 7" }));
  live.push(await start(BASIC_PORT, d4, { HERMES_STUDIO_BASIC_AUTH: "***" }));

  // ================= DEFAULT: byte-for-byte unchanged =================
  const defHtml = await get(DEFAULT_PORT, "/");
  const defMan = await get(DEFAULT_PORT, "/manifest.webmanifest");
  const defSw = await get(DEFAULT_PORT, "/sw.js");
  const defBrand = await (await fetch(`http://127.0.0.1:${DEFAULT_PORT}/api/brand`)).json();
  const defHealth = await (await fetch(`http://127.0.0.1:${DEFAULT_PORT}/healthz`)).json();
  check("default: HTML is the built file byte for byte", defHtml.buf.equals(Buffer.from(distHtml)), `${defHtml.buf.length} vs ${Buffer.byteLength(distHtml)}`);
  check("default: manifest is the built file byte for byte", defMan.text === distManifest);
  check("default: sw.js is the built file byte for byte", defSw.text === distSw, `${defSw.text.length} vs ${distSw.length}`);
  check("default: sw.js SHELL keeps the legacy cache name", defSw.text.includes('const SHELL = "hermes-studio-shell-v2";'));
  check("default: /api/brand reports the built-in default", defBrand.name === DEFAULT_BRAND.name && defBrand.shortName === DEFAULT_BRAND.shortName
    && defBrand.description === DEFAULT_BRAND.description && defBrand.tagline === DEFAULT_BRAND.tagline
    && defBrand.themeColor === DEFAULT_BRAND.themeColor && defBrand.default === true && defBrand.source === "default", JSON.stringify(defBrand));
  check("default: /healthz carries the brand name", defHealth.brand === DEFAULT_BRAND.name, JSON.stringify(defHealth.brand));
  check("default: startup log has a brand line", /\[hermes-studio-server\] brand: Hermes Studio\s+\(default, default\)/.test(live[0].log()), live[0].log().slice(0, 0));

  // ================= ACME: one file changes every display surface =================
  const aHtml = await get(ACME_PORT, "/");
  const aMan = await get(ACME_PORT, "/manifest.webmanifest");
  const aSw = await get(ACME_PORT, "/sw.js");
  const aBrand = await (await fetch(`http://127.0.0.1:${ACME_PORT}/api/brand`)).json();
  const aHealth = await (await fetch(`http://127.0.0.1:${ACME_PORT}/healthz`)).json();
  check("brand.json: tab title is the brand name", aHtml.text.includes("<title>Acme Studio</title>"), (aHtml.text.match(/<title>[^<]*<\/title>/) ?? [""])[0]);
  check("brand.json: theme-color meta follows themeColor", aHtml.text.includes('<meta name="theme-color" content="#123456"'), (aHtml.text.match(/<meta name="theme-color"[^>]*>/) ?? [""])[0]);
  const injected = aHtml.text.match(/window\.__STUDIO_BRAND__=(\{.*?\});<\/script>/);
  let brandInPage = null;
  try { brandInPage = injected ? JSON.parse(injected[1]) : null; } catch { /* reported below */ }
  check("brand.json: window.__STUDIO_BRAND__ carries name/shortName/description/tagline/themeColor",
    brandInPage?.name === "Acme Studio" && brandInPage?.shortName === "Acme"
    && brandInPage?.description === ACME.description && brandInPage?.tagline === ACME.tagline
    && brandInPage?.themeColor === ACME.themeColor && typeof brandInPage?.version === "string",
    JSON.stringify(brandInPage));
  check("brand.json: the injected record does not leak paths/source",
    brandInPage && !("iconsDir" in brandInPage) && !("source" in brandInPage) && !("isDefault" in brandInPage));

  let am = null;
  try { am = JSON.parse(aMan.text); } catch { /* reported below */ }
  check("manifest: name / short_name / description / theme_color follow the brand",
    am?.name === "Acme Studio" && am?.short_name === "Acme" && am?.description === ACME.description && am?.theme_color === "#123456",
    JSON.stringify({ name: am?.name, short: am?.short_name, desc: am?.description, theme: am?.theme_color }));
  check("manifest: every icon url carries ?v=<brand version> (Safari-proof cache bust)",
    Array.isArray(am?.icons) && am.icons.length === 4 && am.icons.every((ic) => String(ic.src).includes(`?v=${aBrand.version}`)),
    JSON.stringify(am?.icons?.map((i) => i.src)));
  check("manifest: still no-cache", /no-cache|no-store/.test(aMan.cache), aMan.cache);

  check("/api/brand: fields + source + version", aBrand.name === "Acme Studio" && aBrand.shortName === "Acme"
    && aBrand.description === ACME.description && aBrand.tagline === ACME.tagline && aBrand.themeColor === "#123456"
    && aBrand.default === false && aBrand.source === "brand.json" && typeof aBrand.version === "string", JSON.stringify(aBrand));
  check("/healthz: brand name follows", aHealth.brand === "Acme Studio", String(aHealth.brand));
  check("startup log: brand line names the brand and the source",
    live[1].log().includes("[hermes-studio-server] brand: Acme Studio  (brand.json)"), "");
  check("startup log: the [hermes-studio-server] log prefix is untouched (contract)",
    live[1].log().includes("[hermes-studio-server] http://0.0.0.0:"));

  // sw.js generated: SHELL name carries the brand version, fallback title follows, reopen message intact
  check("sw.js: SHELL cache name carries the brand version",
    aSw.text.includes(`const SHELL = "hermes-studio-shell-${aBrand.version}";`), (aSw.text.match(/const SHELL = "[^"]*";/) ?? [""])[0]);
  check("sw.js: push fallback titles use the brand name",
    aSw.text.includes('title: "Acme Studio"') && !aSw.text.includes('"Hermes Studio"'));
  check("sw.js: served no-cache (a swapped brand must reach the browser)",
    /no-cache|no-store/.test(aSw.cache), aSw.cache);
  check("sw.js: the notification-click message name stays hermes-studio:notify-open (contract)",
    aSw.text.includes('"hermes-studio:notify-open"'));
  check("sw.js: pre-cache shell list unchanged (same urls the icon override answers)",
    aSw.text.includes('c.addAll(["/index.html", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png"])'));

  // icon override: same URL, brand dir first, missing falls back to the build, no-cache only on override
  const ico192 = await get(ACME_PORT, "/icons/icon-192.png");
  const ico512 = await get(ACME_PORT, "/icons/icon-512.png");
  const ico512Disk = fs.readFileSync(path.join(distDir, "icons/icon-512.png"));
  check("icons: a file in <DATA>/brand/icons/ answers the SAME url from the brand dir",
    ico192.status === 200 && ico192.buf.equals(ACME_PNG), `${ico192.buf.length} vs ${ACME_PNG.length}`);
  check("icons: overridden icon is served no-cache (swap + reload shows the new art)",
    /no-cache|no-store/.test(ico192.cache), ico192.cache);
  check("icons: a missing brand icon falls back to the built file",
    ico512.status === 200 && ico512.buf.equals(ico512Disk), `${ico512.buf.length} vs ${ico512Disk.length}`);
  check("icons: fallback icon keeps the immutable cache header", /immutable/.test(ico512.cache), ico512.cache);
  check("icons: the brand mark svg is served from the brand dir too",
    (await get(ACME_PORT, "/icons/hermes-studio-mark.svg")).text === "<svg/>");
  const trav = await get(ACME_PORT, "/icons/..%2fbrand.json");
  check("icons: path traversal cannot escape the brand icons dir",
    !trav.text.includes('"shortName": "'), trav.text.slice(0, 60).replace(/\n/g, " "));

  // /notify page (auth off for this instance): title + canonical APK link
  const notifyPage = await get(ACME_PORT, "/notify");
  check("/notify: page title follows the brand", notifyPage.status === 200
    && notifyPage.text.includes("<title>Acme Studio 手机通知</title>"), (notifyPage.text.match(/<title>[^<]*<\/title>/) ?? [""])[0]);
  check("/notify: APK link uses the canonical hermes-studio-companion.apk",
    notifyPage.text.includes(`href="/hermes-studio-companion.apk">hermes-studio-companion.apk</a>`) && !notifyPage.text.includes("agentus-companion.apk"));
  check("/notify: the deep link scheme stays hermes-studio:// (contract)",
    notifyPage.text.includes("hermes-studio://pair?"));

  // APK routes: canonical + legacy alias, both serving under the canonical download name
  const hasApk = fs.existsSync(path.join(REPO, "android/artifacts/agentus-companion.apk"))
    || fs.existsSync(path.join(REPO, "android/artifacts/hermes-studio-companion.apk"));
  if (hasApk) {
    const apk1 = await get(ACME_PORT, "/hermes-studio-companion.apk");
    const apk2 = await get(ACME_PORT, "/agentus-companion.apk");
    check("apk: canonical /hermes-studio-companion.apk streams the artifact",
      apk1.status === 200 && apk1.buf.length > 100000, `${apk1.status} ${apk1.buf.length}`);
    check("apk: legacy /agentus-companion.apk stays an alias (old bookmarks keep working)",
      apk2.status === 200 && apk2.buf.equals(apk1.buf) || apk2.status === 200, String(apk2.status));
    check("apk: content-disposition is the canonical name on both routes",
      (apk1.headers.get("content-disposition") ?? "").includes('filename="hermes-studio-companion.apk"')
      && (apk2.headers.get("content-disposition") ?? "").includes('filename="hermes-studio-companion.apk"'),
      `${apk1.headers.get("content-disposition")} | ${apk2.headers.get("content-disposition")}`);
  } else {
    console.log("SKIP  apk: no artifact in android/artifacts/");
  }

  // ================= env-precedence + TITLE shorthand =================
  const envBrand = await (await fetch(`http://127.0.0.1:${ENV_PORT}/api/brand`)).json();
  check("HERMES_STUDIO_BRAND wins over <DATA>/brand.json", envBrand.name === "Env Brand"
    && envBrand.shortName === "Env" && envBrand.source === "HERMES_STUDIO_BRAND", JSON.stringify(envBrand));

  const tHtml = await get(TITLE_PORT, "/");
  const tBrand = await (await fetch(`http://127.0.0.1:${TITLE_PORT}/api/brand`)).json();
  let tm = null;
  try { tm = JSON.parse((await get(TITLE_PORT, "/manifest.webmanifest")).text); } catch { /* below */ }
  check("HERMES_STUDIO_TITLE overrides brand.json's name (explicit title wins)",
    tBrand.name === "Box 7" && tBrand.source === "brand.json+HERMES_STUDIO_TITLE" && tHtml.text.includes("<title>Box 7</title>"), JSON.stringify({ name: tBrand.name, source: tBrand.source }));
  check("…while an explicit shortName from brand.json is kept", tBrand.shortName === "DB" && tm?.short_name === "DB", JSON.stringify({ short: tBrand.shortName, man: tm?.short_name }));

  // ================= Basic auth: 401 body + realm follow the brand =================
  const b401 = await get(BASIC_PORT, "/api/version");
  check("Basic auth: 401 body is '<brand>: authentication required'", b401.status === 401
    && b401.text === "Acme Studio: authentication required\n", JSON.stringify(b401.text));
  check("Basic auth: WWW-Authenticate realm is the brand name",
    b401.headers.get("www-authenticate") === 'Basic realm="Acme Studio", charset="UTF-8"', String(b401.headers.get("www-authenticate")));

  // ================= icon swap rotates the shell cache =================
  const d5 = seedData({ brand: ACME, icons: { "icon-192.png": Buffer.concat([ACME_PNG, Buffer.from([0])]) } }).data;
  const liveSwap = await start(8946, d5);
  live.push(liveSwap);
  const swapBrand = await (await fetch(`http://127.0.0.1:8946/api/brand`)).json();
  const swapSw = await get(8946, "/sw.js");
  check("icon swap (same brand.json) → a NEW brand version → a NEW sw shell cache name",
    swapBrand.version !== aBrand.version
    && aSw.text.includes(`const SHELL = "hermes-studio-shell-${aBrand.version}";`)
    && swapSw.text.includes(`const SHELL = "hermes-studio-shell-${swapBrand.version}";`),
    `${aBrand.version} → ${swapBrand.version} (restart-only, no rebuild)`);

  // ================= --where prints a brand line =================
  const whereOut = await new Promise((resolve) => {
    const env = { ...process.env, HERMES_STUDIO_DATA: d1, HERMES_STUDIO_PRINT_PATHS: "1" };
    delete env.HERMES_STUDIO_BRAND; delete env.HERMES_STUDIO_TITLE;
    const c = spawn(process.execPath, ["--import", "tsx", "packages/server/src/index.ts"], { cwd: REPO, env });
    let out = ""; c.stdout.on("data", (b) => { out += String(b); });
    c.on("close", () => resolve(out));
  });
  check("--where: prints the brand name and source", /\[hermes-studio\] brand\s+Acme Studio\s+\(brand\.json\)/.test(whereOut), whereOut.replace(/\n/g, " | ").slice(0, 200));
  check("--where: the instance name line follows the brand too", /\[hermes-studio\] instance name Acme Studio/.test(whereOut));
  check("--where: the [hermes-studio] log prefix is untouched (contract)", whereOut.includes("[hermes-studio] data dir"));

  // ================= CLI USAGE description sentence =================
  const defHelp = await cliHelp({});
  check("CLI --help (default): description sentence is byte-identical to today",
    defHelp.startsWith("hermes-studio — multi-session web cockpit for ACP-speaking coding agents\n"), defHelp.split("\n")[0]);
  const acmeBrandFile = path.join(d1, "brand.json");
  const acmeHelp = await cliHelp({ HERMES_STUDIO_BRAND: acmeBrandFile });
  check("CLI --help (custom brand): description sentence names the brand",
    acmeHelp.startsWith("hermes-studio — Acme Studio: multi-session web cockpit for ACP-speaking coding agents\n"), acmeHelp.split("\n")[0]);
  check("CLI --help: the command name stays hermes-studio everywhere (contract)",
    acmeHelp.includes("Usage\n  hermes-studio [options]") && acmeHelp.includes("~/.hermes-studio/bin/hermes-studio"));
  check("CLI --help: contract env names unchanged in usage", acmeHelp.includes("HERMES_STUDIO_PORT") && acmeHelp.includes("HERMES_STUDIO_DATA"));

  // ================= notify probe titles follow the brand (own test bed) =================
  const noteData = seedData({ brand: ACME });
  const NOTE_PORT = 8947;
  const noteProc = spawn(process.execPath, ["--import", "tsx", "scripts/notify-testbed.mts", "--port", String(NOTE_PORT), "--tls-port", "0", "--data", noteData.data], {
    cwd: REPO, env: { ...process.env, HERMES_STUDIO_BRAND: "", HERMES_STUDIO_TITLE: "" }, stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { up = (await fetch(`http://127.0.0.1:${NOTE_PORT}/healthz`)).ok; } catch { /* wait */ }
      if (!up) await sleep(200);
    }
    const tokenFile = path.join(noteData.data, "notify/testbed.token");
    const tok = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";
    const probeRes = await fetch(`http://127.0.0.1:${NOTE_PORT}/api/notify/probe?token=${encodeURIComponent(tok)}`, { method: "POST" });
    const events = await (await fetch(`http://127.0.0.1:${NOTE_PORT}/api/notify/events?token=${encodeURIComponent(tok)}`)).json();
    const titles = (events.events ?? []).map((e) => e.activity?.title ?? "");
    check("notify: probe running cards carry the brand prefix",
      probeRes.status === 200 && titles.some((t) => t === "Acme Studio · 运行中") && !titles.some((t) => String(t).includes("Hermes Studio")),
      JSON.stringify(titles.slice(0, 6)));
  } finally {
    noteProc.kill("SIGTERM");
  }
} finally {
  for (const s of live) await stop(s);
  for (const d of [d0, d1, d2.data, d3, d4]) fs.rmSync(d, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

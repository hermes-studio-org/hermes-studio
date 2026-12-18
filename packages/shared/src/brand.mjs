// Brand config for white-label installs — the ONE place a brand is resolved.
//
// White-labeling is a DISPLAY-LAYER feature only. Everything that shows up in a command line, a
// path, an env var, a header, a cookie/localStorage key, a database file or an agent/skill id is
// a contract and is NOT derived from here (see the CONTRACT LIST in brand.d.mts + brand.ts).
//
// Resolution order (first hit wins; nothing configured → `isDefault: true`, and every caller
// serves the built files byte for byte exactly as before):
//   1. `HERMES_STUDIO_BRAND=<path to brand.json>` (explicit file)
//   2. `<DATA_DIR>/brand.json` (travels with the data dir, survives upgrades)
//   3. defaults (Hermes Studio)
// Then `HERMES_STUDIO_TITLE` (the pre-existing instance-name hook) overrides `name`, and — when
// the brand file named no shortened name — `shortName` with it too, keeping its old meaning.
//
// Fields (all optional except `name`):
//   { "name": "Acme Studio", "shortName": "Acme", "description": "…", "tagline": "…",
//     "themeColor": "#0c1116", "icons": { "dir": "/abs/path/icons" } }
//
// Icons: a directory mirroring the built-in `/icons/*` file names (icon-192.png, icon-512.png,
// icon-maskable-512.png, apple-touch-icon-180.png, favicon.ico, hermes-studio-icon.svg,
// hermes-studio-mark.svg, hermes-studio-mark-inverse.svg, …). Defaults to `<DATA_DIR>/brand/icons`.
// The server answers those SAME urls from this directory; a missing file falls back to the build.
// A directory that holds files counts as configuration on its own (icon-only white-label).
//
// Nothing in this module is a contract: it only ever produces display values.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

/** The built-in product identity. Must stay byte-identical to what the web build ships. */
export const DEFAULT_BRAND = Object.freeze({
  name: "Hermes Studio",
  shortName: "Hermes Studio",
  description: "Multi-session web cockpit for ACP coding agents. Keep your agents on the track.",
  tagline: "keep your agents on the track",
  themeColor: "#0c1116",
});

const HEX_COLOR = /^#[0-9a-fA-F]{3,8}$/;

function text(v) {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function readObject(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return j && typeof j === "object" && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}

/** Where the override icons live. Explicit `icons.dir`/`icons` wins and travels with the brand
 *  file (relative paths resolve against the brand file's dir); otherwise `<dataDir>/brand/icons`. */
function iconsDirOf(cfg, brandFile, dataDir) {
  const raw = typeof cfg?.icons === "string" ? cfg.icons : text(cfg?.icons?.dir);
  if (raw) {
    const base = brandFile ? path.dirname(brandFile) : dataDir ?? process.cwd();
    return path.resolve(base, raw);
  }
  return dataDir ? path.join(dataDir, "brand", "icons") : null;
}

/** Name + size + mtime of every file in the icons dir — the part of the brand that changes when
 *  someone drops in a new icon without touching brand.json. Feeds the service-worker shell name. */
function dirFingerprint(dir) {
  if (!dir) return "";
  let names;
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return "";
  }
  const parts = [];
  for (const n of names) {
    try {
      const st = fs.statSync(path.join(dir, n));
      if (st.isFile()) parts.push(`${n}:${st.size}:${Math.round(st.mtimeMs)}`);
    } catch {
      /* a file vanished mid-scan: it just doesn't fingerprint */
    }
  }
  return parts.join("|");
}

/**
 * Resolve the effective brand. Never throws: an unreadable/invalid brand file is ignored (the
 * caller keeps the defaults), and every field falls back to its default independently.
 *
 * @param {{ dataDir?: string | null, env?: Record<string, string | undefined> }} [opts]
 * @returns {{
 *   name: string, shortName: string, description: string, tagline: string, themeColor: string,
 *   iconsDir: string | null, source: string, isDefault: boolean, version: string
 * }}
 */
export function resolveBrand(opts = {}) {
  const env = opts.env ?? process.env;
  const dataDir = opts.dataDir ?? null;
  let cfg = null;
  let brandFile = null;
  let cfgSource = null;

  const envPath = text(env.HERMES_STUDIO_BRAND);
  if (envPath) {
    const abs = path.resolve(envPath);
    const j = readObject(abs);
    if (j) {
      cfg = j;
      brandFile = abs;
      cfgSource = "HERMES_STUDIO_BRAND";
    }
  }
  if (!cfg && dataDir) {
    const f = path.join(dataDir, "brand.json");
    if (fs.existsSync(f)) {
      const j = readObject(f);
      if (j) {
        cfg = j;
        brandFile = f;
        cfgSource = "brand.json";
      }
    }
  }

  const title = text(env.HERMES_STUDIO_TITLE);
  const name = title ?? text(cfg?.name) ?? DEFAULT_BRAND.name;
  const shortName = text(cfg?.shortName) ?? name;
  const description = text(cfg?.description) ?? DEFAULT_BRAND.description;
  const tagline = text(cfg?.tagline) ?? DEFAULT_BRAND.tagline;
  const themeColor = HEX_COLOR.test(String(cfg?.themeColor ?? "")) ? String(cfg.themeColor) : DEFAULT_BRAND.themeColor;
  const iconsDir = iconsDirOf(cfg, brandFile, dataDir);
  const fingerprint = dirFingerprint(iconsDir);
  const source = cfgSource
    ? title ? `${cfgSource}+HERMES_STUDIO_TITLE` : cfgSource
    : title ? "HERMES_STUDIO_TITLE" : fingerprint ? "icons" : "default";
  // Icon files alone are a configuration too: the shell cache must still rotate on an icon swap.
  const isDefault = !cfg && !title && !fingerprint;

  // Cache-busting version for the service-worker SHELL name and icon urls: changes whenever a
  // display field or any icon file changes. Deterministic for a given brand + icons dir.
  const version = createHash("sha256")
    .update(JSON.stringify({ name, shortName, description, tagline, themeColor, fingerprint }))
    .digest("hex")
    .slice(0, 8);

  return { name, shortName, description, tagline, themeColor, iconsDir, source, isDefault, version };
}

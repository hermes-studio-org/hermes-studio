// Process-wide brand record. Resolved ONCE at boot in index.ts (right after DATA_DIR is known)
// and read by every display-layer consumer (HTML/manifest/sw, 401 text, Basic realm, notification
// titles, /notify page, /api/brand, /healthz). Resolution itself lives in shared/src/brand.mjs so
// the two CLI entry points can read the same thing without a second implementation.
//
// CONTRACT LIST — none of these may ever be derived from the brand:
//   CLI/bin name `hermes-studio`, env prefixes `HERMES_STUDIO_*` / `STUDIO_COCKPIT_*`,
//   cookie `hermes_studio_session`, localStorage keys `hermes-studio.*`, sqlite file
//   `hermes-studio.sqlite`, data dir default `~/.hermes-studio`, identity dir `~/.hermes-studio/cockpit`
//   + wrapper `~/.hermes-studio/bin/hermes-studio`, plugin/skill id `hermes-studio-cockpit`,
//   deep link `hermes-studio://`, the `[hermes-studio]` log prefix, Android applicationId.
import { DEFAULT_BRAND, resolveBrand, type BrandConfig } from "../../shared/src/brand.mjs";

export type Brand = BrandConfig;
export { DEFAULT_BRAND, resolveBrand };

let current: Brand = resolveBrand({ dataDir: null, env: {} });

export function setBrand(brand: Brand): void {
  current = brand;
}

export function getBrand(): Brand {
  return current;
}

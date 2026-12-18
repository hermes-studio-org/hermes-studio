// The display brand the SPA renders with.
//
// The server injects `window.__STUDIO_BRAND__` into index.html when a brand is configured (see
// packages/server/src/index.ts `brandScript`). Unconfigured → the script is absent and the values
// below are the built-in defaults, so a stock install renders exactly what it always has.
//
// Display strings only: names in page chrome (login card, sidebar, empty state), tagline, and the
// theme colour. Never a key, path, env name or id — those are frozen contracts (see server brand.ts).
export type StudioBrand = {
  name: string;
  shortName: string;
  description: string;
  tagline: string;
  themeColor: string;
  version?: string;
};

const DEFAULTS: StudioBrand = {
  name: "Hermes Studio",
  shortName: "Hermes Studio",
  description: "Multi-session web cockpit for ACP coding agents. Keep your agents on the track.",
  tagline: "keep your agents on the track",
  themeColor: "#0c1116",
};

declare global {
  interface Window {
    __STUDIO_BRAND__?: Partial<StudioBrand>;
  }
}

function readBrand(): StudioBrand {
  const injected = typeof window !== "undefined" ? window.__STUDIO_BRAND__ : undefined;
  if (!injected || typeof injected !== "object") return { ...DEFAULTS };
  const pick = (k: "name" | "shortName" | "description" | "tagline" | "themeColor"): string => {
    const v = (injected as Record<string, unknown>)[k];
    return typeof v === "string" && v.trim() ? v.trim() : DEFAULTS[k];
  };
  return {
    name: pick("name"),
    shortName: pick("shortName"),
    description: pick("description"),
    tagline: pick("tagline"),
    themeColor: pick("themeColor"),
    version: typeof injected.version === "string" ? injected.version : undefined,
  };
}

export const BRAND: StudioBrand = readBrand();

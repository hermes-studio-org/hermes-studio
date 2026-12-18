export interface BrandConfig {
  name: string;
  shortName: string;
  description: string;
  tagline: string;
  themeColor: string;
  iconsDir: string | null;
  source: string;
  isDefault: boolean;
  version: string;
}

export const DEFAULT_BRAND: Readonly<{
  name: string;
  shortName: string;
  description: string;
  tagline: string;
  themeColor: string;
}>;

export function resolveBrand(opts?: {
  dataDir?: string | null;
  env?: Record<string, string | undefined>;
}): BrandConfig;

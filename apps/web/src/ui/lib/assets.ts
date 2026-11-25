/** Asset-pack paths served from `apps/web/public/assets/pack-default/`. */
const PACK_BASE = `${import.meta.env.BASE_URL}assets/pack-default`;

/** Absolute URL of the default pack root (no trailing slash). */
export const PACK_BASE_URL: string = PACK_BASE;

/** Resolve a pack-relative file (e.g. `characters/gemini/head.webp`) to its served URL. */
export function packAssetUrl(relativePath: string): string {
  return `${PACK_BASE}/${relativePath.replace(/^\/+/, "")}`;
}

export type AssetIconName = "coin" | "snack" | "quest" | "shield" | "crown" | "build";

export type PortraitFamily = "gemini" | "claude" | "gpt";

export const PORTRAIT_FAMILIES: readonly PortraitFamily[] = ["gemini", "claude", "gpt"];

export function iconSrc(name: AssetIconName): string {
  return `${PACK_BASE}/icons/icon_${name}.webp`;
}

export function portraitSrc(family: PortraitFamily): string {
  return `${PACK_BASE}/portraits/portrait_${family}.webp`;
}

const FAMILY_MATCHERS: ReadonlyArray<readonly [PortraitFamily, RegExp]> = [
  ["claude", /claude|anthropic|opus|sonnet|haiku|fable/i],
  ["gemini", /gemini|google/i],
  ["gpt", /gpt|openai|codex|\bo[134]\b/i],
];

/** Map a `canonicalModelFamily` / model slug onto an art-pack portrait family. */
export function resolvePortraitFamily(modelFamily: string): PortraitFamily | null {
  for (const [family, pattern] of FAMILY_MATCHERS) {
    if (pattern.test(modelFamily)) return family;
  }
  return null;
}

/** Signature accent colour token for a model family (gold for unknown families). */
export function familyAccentColor(family: PortraitFamily | null): string {
  return family ? `var(--color-family-${family})` : "var(--color-gold)";
}

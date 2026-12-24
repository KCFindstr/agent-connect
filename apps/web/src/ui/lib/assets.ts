import type { SeatInstance } from "@acr/shared-types";

import type { GuildTheme } from "./theme";
import { packIdForTheme } from "./theme";

/** Root of served asset packs under `apps/web/public/assets/`. */
const ASSETS_BASE = `${import.meta.env.BASE_URL}assets`;

/** Default art-pack path served from `apps/web/public/assets/pack-fantasy/`. */
const PACK_BASE = `${ASSETS_BASE}/pack-fantasy`;

/** Absolute URL of the default pack root (no trailing slash). */
export const PACK_BASE_URL: string = PACK_BASE;

/** Absolute URL of the active scene pack root for a Guild theme (no trailing slash). */
export function packBaseUrlForTheme(theme: GuildTheme): string {
  return `${ASSETS_BASE}/${packIdForTheme(theme)}`;
}

/** Theme-specific icon overrides shipped inside `pack-modern` and `pack-cyberpunk`. */
const THEMED_ICON_PATHS: ReadonlySet<string> = new Set(["icons/icon_shield.webp"]);

/**
 * Resolve a pack-relative file (e.g. `characters/gemini/head.webp` or `furniture/desk_front.webp`)
 * to its served URL. When `theme` is supplied, `tiles/`, `furniture/`, and theme-overridden crest
 * icons (`icons/icon_shield.webp`) resolve against that theme's scene pack
 * (`pack-modern` / `pack-fantasy` / `pack-cyberpunk`), while shared `characters/`, `portraits/`,
 * and remaining `icons/` resolve against `pack-fantasy`.
 */
export function packAssetUrl(relativePath: string, theme?: GuildTheme): string {
  const normalized = relativePath.replace(/^\/+/, "");
  const themed =
    theme &&
    (normalized.startsWith("tiles/") ||
      normalized.startsWith("furniture/") ||
      THEMED_ICON_PATHS.has(normalized));
  const path = `${themed ? packIdForTheme(theme) : "pack-fantasy"}/${normalized}`;
  const version = __ASSET_VERSIONS__[path];
  return `${ASSETS_BASE}/${path}${version ? `?v=${version}` : ""}`;
}

export type AssetIconName = "coin" | "snack" | "scone" | "trophy" | "headpat" | "quest" | "shield" | "crown" | "build";

export const ASSET_ICONS: Readonly<Record<AssetIconName, string>> = {
  coin: "icons/icon_coin.webp",
  snack: "icons/icon_snack.webp",
  scone: "icons/icon_scone.webp",
  trophy: "icons/icon_trophy.webp",
  headpat: "icons/icon_headpat.webp",
  quest: "icons/icon_quest.webp",
  shield: "icons/icon_shield.webp",
  crown: "icons/icon_crown.webp",
  build: "icons/icon_build.webp",
};

/** Character looks. `deepseek` is appearance only: no harness, quota or driver ever maps to it. */
export type PortraitFamily = "gemini" | "claude" | "gpt" | "grok" | "deepseek";

export const PORTRAIT_FAMILIES: readonly PortraitFamily[] = ["gemini", "claude", "gpt", "grok", "deepseek"];

export function iconSrc(name: AssetIconName, theme?: GuildTheme): string {
  return packAssetUrl(ASSET_ICONS[name], theme);
}

export function portraitSrc(family: PortraitFamily): string {
  return packAssetUrl(`portraits/portrait_${family}.webp`);
}

const FAMILY_MATCHERS: ReadonlyArray<readonly [PortraitFamily, RegExp]> = [
  ["claude", /claude|anthropic|opus|sonnet|haiku|fable/i],
  ["gemini", /gemini|google/i],
  ["gpt", /gpt|openai|codex|\bo[134]\b/i],
  ["grok", /grok|xai/i],
  // Whole word only: a non-alphanumeric character or the string edge on both sides, so `notdeepseek` stays unmatched.
  ["deepseek", /(?<![a-z0-9])deepseek(?![a-z0-9])/i],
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

/** The seat fields that decide which character a seat looks like. */
export type SeatVisualSource = Pick<SeatInstance, "avatarFamily" | "canonicalModelFamily" | "modelSlug">;

/**
 * The family to draw a seat as: its Profile appearance override, else the harness model family.
 * Visual only (portraits, rigs, accent colours); domain logic keeps reading `canonicalModelFamily`.
 */
export function seatVisualFamily(seat: SeatVisualSource): string {
  return seat.avatarFamily?.trim() || seat.canonicalModelFamily || seat.modelSlug || "claude";
}

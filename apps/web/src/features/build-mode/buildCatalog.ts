/**
 * Build Mode catalog backed by the default art pack: the Project Carpet (`rug_pod`, which founds or
 * extends a Project Pod's workspace zone) leads, then furniture & props from `/furniture`. Stations
 * are free; decor and specialty stations unlock with Guild Coins (or Creative Mode).
 */
import type { StationKind } from "@acr/shared-types";

import type { TranslationKey } from "../../i18n";
import type { GuildTheme } from "../../ui";
import { packAssetUrl } from "../../ui";

export interface BuildCatalogItem {
  /** `furniture.json` item (or tile) id. */
  assetId: string;
  stationKind: StationKind;
  /** Pack-relative path (e.g. `furniture/desk_front.webp`), resolved per active theme. */
  packPath: string;
  labelKey: TranslationKey;
  /** Guild Coins required before the item unlocks (0 = always available). */
  unlockCoins: number;
}

function entry(assetId: string, stationKind: StationKind, packPath: string, labelKey: TranslationKey, unlockCoins = 0): BuildCatalogItem {
  return { assetId, stationKind, packPath, labelKey, unlockCoins };
}

export function catalogThumbnailUrl(item: BuildCatalogItem, theme: GuildTheme): string {
  return packAssetUrl(item.packPath, theme);
}

export function catalogFallbackThumbnailUrl(item: BuildCatalogItem): string {
  return packAssetUrl(item.packPath, "fantasy");
}

const furniture = (file: string): string => `furniture/${file}.webp`;

export const BUILD_CATALOG: readonly BuildCatalogItem[] = [
  entry("rug_pod", "rug_pod", "tiles/rug_pod.webp", "campus.station.rug_pod"),
  entry("coding_desk", "coding_desk", furniture("desk_front"), "campus.station.coding_desk"),
  entry("browser_bay", "browser_bay", furniture("browser_bay"), "campus.station.browser_bay", 200),
  entry("drawing_corner", "drawing_corner", furniture("drawing_corner"), "campus.station.drawing_corner", 400),
  entry("research_nook", "research_nook", furniture("research_nook"), "campus.station.research_nook", 300),
  entry("whiteboard", "guild_whiteboard", furniture("whiteboard"), "campus.station.guild_whiteboard"),
  entry("quest_bell", "quest_bell", furniture("quest_bell"), "campus.station.quest_bell", 150),
  entry("prop_plant", "decor", furniture("prop_plant"), "build.item.prop_plant"),
  entry("prop_cafe", "decor", furniture("prop_cafe"), "build.item.prop_cafe", 100),
  entry("prop_lantern", "decor", furniture("prop_lantern"), "build.item.prop_lantern", 250),
];

export function catalogItemFor(assetId: string): BuildCatalogItem | null {
  return BUILD_CATALOG.find((candidate) => candidate.assetId === assetId) ?? null;
}

/**
 * Build Mode furniture & prop catalog backed by the default art pack (`/assets/pack-default/furniture`).
 * Stations are free; decor and specialty stations unlock with Guild Coins (or Creative Mode).
 */
import type { StationKind } from "@agc/shared-types";

import type { TranslationKey } from "../../i18n";
import { packAssetUrl } from "../../ui";

export interface BuildCatalogItem {
  /** `furniture.json` item id. */
  assetId: string;
  stationKind: StationKind;
  thumbnail: string;
  labelKey: TranslationKey;
  /** Guild Coins required before the item unlocks (0 = always available). */
  unlockCoins: number;
}

function item(assetId: string, stationKind: StationKind, file: string, labelKey: TranslationKey, unlockCoins = 0): BuildCatalogItem {
  return { assetId, stationKind, thumbnail: packAssetUrl(`furniture/${file}.webp`), labelKey, unlockCoins };
}

export const BUILD_CATALOG: readonly BuildCatalogItem[] = [
  item("coding_desk", "coding_desk", "desk_front", "campus.station.coding_desk"),
  item("browser_bay", "browser_bay", "browser_bay", "campus.station.browser_bay", 200),
  item("drawing_corner", "drawing_corner", "drawing_corner", "campus.station.drawing_corner", 400),
  item("research_nook", "research_nook", "research_nook", "campus.station.research_nook", 300),
  item("whiteboard", "guild_whiteboard", "whiteboard", "campus.station.guild_whiteboard"),
  item("quest_bell", "quest_bell", "quest_bell", "campus.station.quest_bell", 150),
  item("prop_plant", "decor", "prop_plant", "build.item.prop_plant"),
  item("prop_cafe", "decor", "prop_cafe", "build.item.prop_cafe", 100),
  item("prop_lantern", "decor", "prop_lantern", "build.item.prop_lantern", 250),
];

export function catalogItemFor(assetId: string): BuildCatalogItem | null {
  return BUILD_CATALOG.find((entry) => entry.assetId === assetId) ?? null;
}

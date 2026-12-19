/**
 * Build Mode catalog backed by the active theme's art pack: Project Carpets, coding/specialty
 * stations, Wave 2 lounge & decor furniture, floor tile paint brushes, and back-wall style brushes.
 * Stations, floor and wall brushes are free; decor and specialty stations unlock with Guild Coins
 * (or Creative Mode).
 */
import type { StationKind } from "@acr/shared-types";

import type { BuildDraftMode } from "../../campus/types";
import { WALL_STYLES } from "../../campus/wallStyles";
import type { TranslationKey } from "../../i18n";
import type { GuildTheme } from "../../ui";
import { packAssetUrl } from "../../ui";

export type BuildCatalogCategory = "all" | "stations" | "lounge" | "carpets" | "floors" | "walls";
export type BuildItemCategory = Exclude<BuildCatalogCategory, "all">;

export interface BuildCatalogItem {
  /** `furniture.json` item id (or floor tile id when `mode === "tile"`). */
  assetId: string;
  stationKind: StationKind;
  category: BuildItemCategory;
  mode: BuildDraftMode;
  /** Rot-0 grid footprint (`{ w, h }`). */
  footprint: Readonly<{ w: number; h: number }>;
  /** Pack-relative path (e.g. `furniture/desk_front.webp` or `tiles/tile_wood.webp`), resolved per active theme. */
  packPath: string;
  labelKey: TranslationKey;
  /** Guild Coins required before the item unlocks (0 = always available). */
  unlockCoins: number;
}

export const BUILD_CATALOG_CATEGORIES: readonly { id: BuildCatalogCategory; labelKey: TranslationKey }[] = [
  { id: "all", labelKey: "build.category.all" },
  { id: "stations", labelKey: "build.category.stations" },
  { id: "lounge", labelKey: "build.category.lounge" },
  { id: "carpets", labelKey: "build.category.carpets" },
  { id: "floors", labelKey: "build.category.floors" },
  { id: "walls", labelKey: "build.category.walls" },
];

function entry(
  assetId: string,
  stationKind: StationKind,
  category: BuildItemCategory,
  packPath: string,
  labelKey: TranslationKey,
  options: { unlockCoins?: number; mode?: BuildDraftMode; footprint?: { w: number; h: number } } = {},
): BuildCatalogItem {
  return {
    assetId,
    stationKind,
    category,
    mode: options.mode ?? "object",
    footprint: options.footprint ?? { w: 1, h: 1 },
    packPath,
    labelKey,
    unlockCoins: options.unlockCoins ?? 0,
  };
}

const THEMED_LABEL_KEYS: Readonly<Record<string, Readonly<Record<string, TranslationKey>>>> = {
  "pack-fantasy": {
    prop_arcade: "build.item.guildHarp",
    prop_server_rack: "build.item.arcaneConduit",
    prop_portal_arch: "build.item.guildWaygate",
    wall_brick: "build.item.guildStone",
    wall_garden: "build.item.ivyTrellis",
  },
  "pack-cyberpunk": {
    prop_coffee_bar: "build.item.ramenBar",
    prop_server_rack: "build.item.mainframe",
    prop_portal_arch: "build.item.uplinkGate",
    wall_brick: "build.item.cyberPanel",
    wall_garden: "build.item.hydroBioWall",
  },
};

/** Some themes use a different object for the same layout slot. */
export function catalogLabelKey(item: BuildCatalogItem, packId: string): TranslationKey {
  return THEMED_LABEL_KEYS[packId]?.[item.assetId] ?? item.labelKey;
}

export function catalogThumbnailUrl(item: BuildCatalogItem, theme: GuildTheme): string {
  return packAssetUrl(item.packPath, theme);
}

const furniture = (file: string): string => `furniture/${file}.webp`;
const tile = (file: string): string => `tiles/${file}.webp`;

export const BUILD_CATALOG: readonly BuildCatalogItem[] = [
  // Carpets
  entry("rug_pod", "rug_pod", "carpets", tile("rug_pod"), "campus.station.rug_pod", { footprint: { w: 2, h: 2 } }),
  // Stations
  entry("coding_desk", "coding_desk", "stations", furniture("desk_front"), "campus.station.coding_desk", { footprint: { w: 2, h: 1 } }),
  entry("browser_bay", "browser_bay", "stations", furniture("browser_bay"), "campus.station.browser_bay", { unlockCoins: 200, footprint: { w: 2, h: 1 } }),
  entry("drawing_corner", "drawing_corner", "stations", furniture("drawing_corner"), "campus.station.drawing_corner", { unlockCoins: 400 }),
  entry("research_nook", "research_nook", "stations", furniture("research_nook"), "campus.station.research_nook", { unlockCoins: 300, footprint: { w: 2, h: 1 } }),
  entry("whiteboard", "guild_whiteboard", "stations", furniture("whiteboard"), "campus.station.guild_whiteboard"),
  entry("quest_bell", "quest_bell", "stations", furniture("quest_bell"), "campus.station.quest_bell", { unlockCoins: 150 }),
  // Functional decor that opens app panels (see `campus/functionalFurniture.ts`)
  entry("prop_server_rack", "decor", "stations", furniture("prop_server_rack_se"), "build.item.prop_server_rack", { unlockCoins: 160 }),
  entry("prop_portal_arch", "decor", "stations", furniture("prop_portal_arch_se"), "build.item.prop_portal_arch", { unlockCoins: 240 }),
  // Lounge & Decor (Wave 2 showcase items lead the decor group)
  entry("prop_sofa", "decor", "lounge", furniture("prop_sofa_se"), "build.item.prop_sofa", { unlockCoins: 150, footprint: { w: 1, h: 2 } }),
  entry("prop_coffee_bar", "decor", "lounge", furniture("prop_coffee_bar_se"), "build.item.prop_coffee_bar", { unlockCoins: 200, footprint: { w: 1, h: 2 } }),
  entry("prop_arcade", "decor", "lounge", furniture("prop_arcade_se"), "build.item.prop_arcade", { unlockCoins: 250 }),
  entry("prop_cat_tree", "decor", "lounge", furniture("prop_cat_tree"), "build.item.prop_cat_tree", { unlockCoins: 120 }),
  entry("prop_trophy_case", "decor", "lounge", furniture("prop_trophy_case_se"), "build.item.prop_trophy_case", { unlockCoins: 180 }),
  entry("prop_divider", "decor", "lounge", furniture("prop_divider_se"), "build.item.prop_divider", { unlockCoins: 80, footprint: { w: 1, h: 2 } }),
  entry("prop_aquarium", "decor", "lounge", furniture("prop_aquarium"), "build.item.prop_aquarium", { unlockCoins: 220 }),
  entry("prop_vinyl_deck", "decor", "lounge", furniture("prop_vinyl_deck_se"), "build.item.prop_vinyl_deck", { unlockCoins: 190 }),
  entry("prop_snack_bar", "decor", "lounge", furniture("prop_snack_bar_se"), "build.item.prop_snack_bar", { unlockCoins: 160 }),
  entry("prop_bulletin_kiosk", "decor", "lounge", furniture("prop_bulletin_kiosk_se"), "build.item.prop_bulletin_kiosk", { unlockCoins: 140 }),
  entry("prop_cafe", "decor", "lounge", furniture("prop_cafe"), "build.item.prop_cafe", { unlockCoins: 100 }),
  entry("prop_plant", "decor", "lounge", furniture("prop_plant"), "build.item.prop_plant"),
  entry("prop_lantern", "decor", "lounge", furniture("prop_lantern"), "build.item.prop_lantern", { unlockCoins: 250 }),
  // Floor tile paint brushes
  entry("tile_wood", "decor", "floors", tile("tile_wood"), "build.item.tile_wood", { mode: "tile" }),
  entry("tile_stone", "decor", "floors", tile("tile_stone"), "build.item.tile_stone", { mode: "tile" }),
  entry("tile_accent", "decor", "floors", tile("tile_accent"), "build.item.tile_accent", { mode: "tile" }),
  // Back-wall style brushes
  ...WALL_STYLES.map((style) => entry(style, "decor", "walls", tile(style), `build.item.${style}`, { mode: "wall" })),
];

export const FLOOR_TILE_KINDS = ["tile_wood", "tile_stone", "tile_accent"] as const;
export type AllowedFloorTileKind = (typeof FLOOR_TILE_KINDS)[number];

const FLOOR_TILE_KIND_SET: ReadonlySet<string> = new Set(FLOOR_TILE_KINDS);

export function isAllowedFloorTileKind(tileKind: string): tileKind is AllowedFloorTileKind {
  return FLOOR_TILE_KIND_SET.has(tileKind);
}

export const DECOR_ASSET_IDS = [
  "prop_sofa",
  "prop_coffee_bar",
  "prop_arcade",
  "prop_cat_tree",
  "prop_trophy_case",
  "prop_divider",
  "prop_aquarium",
  "prop_vinyl_deck",
  "prop_snack_bar",
  "prop_bulletin_kiosk",
  "prop_cafe",
  "prop_plant",
  "prop_lantern",
  "prop_server_rack",
  "prop_portal_arch",
] as const;
export type AllowedDecorAssetId = (typeof DECOR_ASSET_IDS)[number];

export function catalogItemFor(assetId: string): BuildCatalogItem | null {
  return BUILD_CATALOG.find((candidate) => candidate.assetId === assetId) ?? null;
}

export function catalogItemsForCategory(category: BuildCatalogCategory): readonly BuildCatalogItem[] {
  if (category === "all") return BUILD_CATALOG;
  return BUILD_CATALOG.filter((item) => item.category === category);
}

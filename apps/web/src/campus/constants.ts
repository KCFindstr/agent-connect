import type { StationKind } from "@acr/shared-types";

import type { LayerOrderMap } from "./types";

/** `furniture.json → projection.layerOrder` defaults (used when the manifest is unavailable). */
export const DEFAULT_LAYER_ORDER: LayerOrderMap = Object.freeze({
  floor: 0,
  rug: 1,
  wall: 2,
  back: 3,
  seat: 4,
  character: 5,
  front: 6,
  bubble: 7,
});

/** 2:1 isometric tile size in world pixels (overridden by `furniture.json → projection`). */
export const DEFAULT_TILE_WIDTH_PX = 128;
export const DEFAULT_TILE_HEIGHT_PX = 64;

/** Source pixel width of the reference floor tile (the pack's art density anchor). */
export const DEFAULT_FLOOR_ART_WIDTH_PX = 416;

/** Frame delta clamp after tab hide / breakpoint stalls (seconds). */
export const MAX_FRAME_DT_S = 0.05;

/**
 * Quantized camera zoom steps (`0.4` → `2.0`). Two extra wide steps let the reset view frame a whole
 * room (floor diamond + back-wall art) on laptop screens.
 */
export const ZOOM_STEPS: readonly number[] = [0.4, 0.47, 0.55, 0.65, 0.75, 0.875, 1, 1.15, 1.3, 1.5, 1.75, 2];
export const DEFAULT_ZOOM = 1;

/** Keyboard pan speed in CSS px/s (divided by zoom so it feels constant on screen). */
export const KEYBOARD_PAN_SPEED_PX = 720;

/** Camera smoothing rate (1/s) for the critically-damped follow. */
export const CAMERA_FOLLOW_RATE = 11;

/** Pointer travel (CSS px) before a press becomes a drag. */
export const DRAG_THRESHOLD_PX = 6;

/** Character locomotion speeds in tiles/s (PoC values). */
export const LEAD_WALK_SPEED_TILES = 2.3;
export const SUBAGENT_WALK_SPEED_TILES = 2.8;

/** Reward celebration length. */
export const CELEBRATION_DURATION_S = 2.5;
/** `@mention` attentive hop length. */
export const MENTION_HOP_DURATION_S = 0.5;

/** Inter-agent exchanges at or below this tile distance draw a peer link instead of a flight. */
export const PEER_EXCHANGE_MAX_TILES = 5;

/** Mini-chibis rendered per Lead before collapsing into a `+N` badge. */
export const MAX_VISIBLE_SUBAGENTS = 6;

/** Far-limb cool anime shadow as a multiplicative cutout material tint (≈ `#261C44 @ 0.18`). */
export const FAR_LIMB_TINT = 0xd7d2e6;

/** Procedural contact shadow defaults (`furniture.json → projection.proceduralShadow`). */
export const DEFAULT_CONTACT_SHADOW = Object.freeze({ color: 0x2b1f1a, alpha: 0.22 });

/** Default room when the snapshot has no tiles yet (keeps the campus beautiful while empty). */
export const DEFAULT_ROOM_TILES = Object.freeze({ width: 14, depth: 12 });

/** Default `furniture.json` item per shared-types `StationKind`. */
export const STATION_ITEM_BY_KIND: Readonly<Record<StationKind, string>> = Object.freeze({
  coding_desk: "coding_desk",
  browser_bay: "browser_bay",
  drawing_corner: "drawing_corner",
  research_nook: "research_nook",
  guild_whiteboard: "whiteboard",
  quest_bell: "quest_bell",
  decor: "prop_plant",
  rug_pod: "rug_pod",
});

/** Item used for the per-pod Guild Table (Project-Talk). */
export const POD_GUILD_TABLE_ITEM = "prop_cafe";

/** Stations a character can be seated at (they expose a seat anchor). */
export const SEATABLE_STATION_KINDS: ReadonlySet<StationKind> = new Set<StationKind>([
  "coding_desk",
  "browser_bay",
  "drawing_corner",
  "research_nook",
  "guild_whiteboard",
]);

/**
 * Pure 2.5D placement of the pack's hand-drawn 2D art in real 3D space (no Three.js objects).
 *
 * Every sprite keeps the exact iso world-px rectangle the 2D campus drew it in (`artScale`, `pivot`,
 * `offset`, `flipX` mirror, `verticalStrips`), and stands in the vertical camera-facing plane through
 * one floor point, its `ground`. Because the camera is a fixed 2:1 orthographic view, sliding a plane
 * along the view ray never moves its pixels, so the `ground` point only decides true 3D depth:
 *
 * - A `front` strip stands at the centre of its `stripDepthTile`, clamped into the item's own
 *   footprint (a station never claims a tile another object or a walker may legally occupy).
 * - When the seat lies inside that strip tile (the chair cell of a 2-tile desk, or a 1-tile station
 *   sharing its seat's tile), the strip is the station edge the sitter faces: it stands
 *   `SEAT_FACE_GAP_TILES` from the seat along the sitter's facing direction (behind a back-3/4 sitter,
 *   in front of a front-3/4 sitter) so the two never z-fight.
 * - The chair backrest follows the sitter's facing: closer than an NW/NE sitter, farther than an
 *   SE/SW sitter. The seat and wheels always stand just behind the sitter.
 * - Walkers sort against each strip by their real floor position.
 */
import type { GridCoord, StationKind } from "@acr/shared-types";

import { DEFAULT_FLOOR_ART_WIDTH_PX, DEFAULT_TILE_WIDTH_PX } from "./constants";
import {
  itemAnchorPoint,
  itemCells,
  resolveFurnitureArt,
  seatPlacementFor,
  stripDepthTile,
  type FurnitureArt,
  type SeatPlacement,
} from "./furnitureGeometry";
import { gridToWorld, normalizeRot, type IsoProjection } from "./IsoMath";
import type {
  ChairDrawOrder,
  FurnitureItemSpec,
  FurnitureLayerSpec,
  FurnitureManifest,
  GridBounds,
  GridPoint,
  TileSpec,
  VerticalStrip,
  WallSide,
} from "./types";
import { DEFAULT_WALL_STYLE, wallArtFor, wallSlotOf, type WallArt } from "./wallStyles";
import { alongCameraDepth } from "./world3d";

/** Furniture art px → iso world px, anchored on the pack's reference floor tile art width (128 / 416). */
export function computeArtScale(furniture: FurnitureManifest): number {
  const floor = furniture.tiles.tile_wood ?? Object.values(furniture.tiles).find((tile) => tile.kind === "floor");
  const width = floor?.size[0] ?? DEFAULT_FLOOR_ART_WIDTH_PX;
  const tileWidth = furniture.projection.tileWidthPx || DEFAULT_TILE_WIDTH_PX;
  return width > 0 ? tileWidth / width : DEFAULT_TILE_WIDTH_PX / DEFAULT_FLOOR_ART_WIDTH_PX;
}

/** Gap (tiles) between a sitter and the station edge they face when both share a tile. */
export const SEAT_FACE_GAP_TILES = 0.18;
/** Chair backrest offset (tiles) from the seat along the camera depth axis. */
export const CHAIR_BACKREST_OFFSET_TILES = 0.12;
const CHAIR_SEAT_BASE_OFFSET_TILES = 0.08;

/** Rectangle in iso world px (zoom 1): top-left corner + size. */
export interface ArtRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One drawable 2D art quad and the floor point whose camera-facing plane it stands in. */
export interface SpritePlane {
  file: string;
  role: "front" | "chairBackrest" | "chairSeatBase";
  /** Source rectangle in declared art px. */
  src: ArtRect;
  /** Declared art size (UV normalisation; texture-size independent). */
  artWidth: number;
  artHeight: number;
  /** Destination rectangle in iso world px. */
  rect: ArtRect;
  /** `-1` = horizontally mirrored (`flipX`). */
  mirror: 1 | -1;
  /** Floor point of the sprite's vertical depth plane. */
  ground: GridPoint;
  /** Footprint tile a `front` strip belongs to (`null` for the chair). */
  tile: GridCoord | null;
}

export interface FurniturePlacement {
  gx: number;
  gz: number;
  rot: number;
  kind: StationKind;
}

export interface FurnitureSprites {
  art: FurnitureArt;
  seat: SeatPlacement | null;
  cells: GridCoord[];
  chairDrawOrder: ChairDrawOrder | null;
  planes: SpritePlane[];
}

function tileCenterOf(tile: GridCoord): GridPoint {
  return { gx: tile.gx + 0.5, gz: tile.gz + 0.5 };
}

/** True when floor point `p` lies inside tile `t` (`[gx, gx+1) × [gz, gz+1)`). */
export function pointInTile(p: GridPoint, t: GridCoord): boolean {
  return p.gx >= t.gx && p.gx < t.gx + 1 && p.gz >= t.gz && p.gz < t.gz + 1;
}

/** `tile` itself when it belongs to `cells`, else the nearest footprint cell (anchor wins ties). */
export function clampTileToFootprint(tile: GridCoord, cells: readonly GridCoord[]): GridCoord {
  let best: GridCoord | null = null;
  let bestDist = Infinity;
  for (const cell of cells) {
    const d = Math.hypot(cell.gx - tile.gx, cell.gz - tile.gz);
    if (d < bestDist - 1e-9) {
      best = cell;
      bestDist = d;
    }
  }
  return best ?? tile;
}

/** Chair stacking for an item direction (legacy single-view items derive it from the seat side). */
export function chairOrderFor(art: FurnitureArt, seat: SeatPlacement | null): ChairDrawOrder | null {
  if (!art.back || !seat) return null;
  return art.chairDrawOrder ?? (seat.isBack ? "in_front_of_character" : "behind_character");
}

/** Depth-plane floor point of a `front` strip keyed at footprint `tile` (see module doc). */
export function frontStripGround(tile: GridCoord, seat: SeatPlacement | null): GridPoint {
  if (seat && pointInTile(seat.point, tile)) {
    return {
      gx: seat.point.gx + seat.faceDir.gx * SEAT_FACE_GAP_TILES,
      gz: seat.point.gz + seat.faceDir.gz * SEAT_FACE_GAP_TILES,
    };
  }
  return tileCenterOf(tile);
}

/** Depth-plane floor point of the separate chair sprite. */
export function chairGround(seat: SeatPlacement, order: ChairDrawOrder): GridPoint {
  const offset = order === "in_front_of_character" ? CHAIR_BACKREST_OFFSET_TILES : -CHAIR_BACKREST_OFFSET_TILES;
  return alongCameraDepth(seat.point, offset);
}

/**
 * Iso world-px rectangle + UV source of one vertical strip of `layer` drawn at `base` (identical to
 * the 2D campus, minus pixel snapping). Mirrored, source column `u` lands at
 * `base.x − (offset.dx + (u − pivot.px·width)·s)`, the exact flip around `base.x`, so neighbouring
 * strips share their edge with zero seam for 1- and 2-strip art alike.
 */
export function stripRect(layer: FurnitureLayerSpec, strip: VerticalStrip, base: { x: number; y: number }, mirror: 1 | -1, artScale: number): ArtRect {
  const s = artScale;
  const originX = base.x + mirror * (layer.offset.dx - layer.pivot.px * layer.width * s);
  const originY = base.y + layer.offset.dy - layer.pivot.py * layer.height * s;
  const left = strip.x * s;
  const right = (strip.x + strip.width) * s;
  return {
    x: mirror === 1 ? originX + left : originX - right,
    y: originY + strip.y * s,
    width: right - left,
    height: strip.height * s,
  };
}

function wholeLayerStrip(layer: FurnitureLayerSpec): VerticalStrip {
  return { stripIndex: 0, x: 0, y: 0, width: layer.width, height: layer.height, tileAnchor: { dx: 0, dz: 0 }, depthBias: 0 };
}

function layerStrips(layer: FurnitureLayerSpec): readonly VerticalStrip[] {
  return layer.verticalStrips.length > 0 ? layer.verticalStrips : [wholeLayerStrip(layer)];
}

/** Every sprite plane of a placed item (front strips + separate chair) at its exact 3D depth. */
export function furnitureSpritePlanes(item: FurnitureItemSpec, at: FurniturePlacement, artScale: number, proj: IsoProjection): FurnitureSprites {
  const art = resolveFurnitureArt(item, at.rot);
  const seat = seatPlacementFor(item, { gx: at.gx, gz: at.gz, rot: normalizeRot(at.rot), kind: at.kind });
  const cells = itemCells(item, at.gx, at.gz, at.rot);
  const chairDrawOrder = chairOrderFor(art, seat);
  const planes: SpritePlane[] = [];
  const front = art.front;
  if (front) {
    const anchor = itemAnchorPoint(at.gx, at.gz);
    const base = gridToWorld(anchor.gx, anchor.gz, 0, proj);
    const strips = layerStrips(front);
    // For multi-tile items with one vertical strip per footprint cell, pair strips left-to-right by
    // screen-X with footprint cells sorted by screen-X so mirrored (SW/NE) and negative-axis (NW/NE)
    // desks assign every strip to its exact distinct footprint tile without collapsing or swapping.
    const stripEntries = strips.map((strip) => ({
      strip,
      rect: stripRect(front, strip, base, art.mirror, artScale),
    }));
    const tilesByIndex = new Map<number, GridCoord>();
    if (stripEntries.length > 1 && stripEntries.length === cells.length) {
      const cellsByScreenX = [...cells].sort(
        (a, b) => gridToWorld(a.gx + 0.5, a.gz + 0.5, 0, proj).x - gridToWorld(b.gx + 0.5, b.gz + 0.5, 0, proj).x,
      );
      const distinctX = cellsByScreenX.every(
        (c, i) => i === 0 || Math.abs(gridToWorld(c.gx + 0.5, c.gz + 0.5, 0, proj).x - gridToWorld(cellsByScreenX[i - 1]!.gx + 0.5, cellsByScreenX[i - 1]!.gz + 0.5, 0, proj).x) > 1,
      );
      if (distinctX) {
        const orderedIndices = stripEntries
          .map((e, i) => ({ i, cx: e.rect.x + e.rect.width / 2 }))
          .sort((a, b) => a.cx - b.cx);
        orderedIndices.forEach((entry, rank) => {
          const cell = cellsByScreenX[rank];
          if (cell) tilesByIndex.set(entry.i, cell);
        });
      }
    }
    stripEntries.forEach(({ strip, rect }, idx) => {
      const tile = tilesByIndex.get(idx) ?? clampTileToFootprint(stripDepthTile(at.gx, at.gz, strip, at.rot, art, strips), cells);
      planes.push({
        file: front.file,
        role: "front",
        src: { x: strip.x, y: strip.y, width: strip.width, height: strip.height },
        artWidth: front.width,
        artHeight: front.height,
        rect,
        mirror: art.mirror,
        ground: frontStripGround(tile, seat),
        tile,
      });
    });
  }
  const chair = art.back;
  if (chair && seat && chairDrawOrder) {
    const base = gridToWorld(seat.point.gx, seat.point.gz, 0, proj);
    // The two shared chair views are authored for NW and SE sitters, even on four-view desks.
    const chairMirror = seat.isBack ? (seat.facing === 1 ? -1 : 1) : seat.facing;
    const ground = chairGround(seat, chairDrawOrder);
    for (const strip of layerStrips(chair)) {
      const backrest: SpritePlane = {
        file: chair.file,
        role: "chairBackrest",
        src: { x: strip.x, y: strip.y, width: strip.width, height: strip.height },
        artWidth: chair.width,
        artHeight: chair.height,
        rect: stripRect(chair, strip, base, chairMirror, artScale),
        mirror: chairMirror,
        ground,
        tile: null,
      };
      planes.push(backrest);
      if (chair.seatBaseFile) {
        planes.push({
          ...backrest,
          file: chair.seatBaseFile,
          role: "chairSeatBase",
          ground: alongCameraDepth(seat.point, -CHAIR_SEAT_BASE_OFFSET_TILES),
        });
      }
    }
  }
  return { art, seat, cells, chairDrawOrder, planes };
}

// ── Lamp glows ──────────────────────────────────────────────────────────────

export type GlowHue = "primary" | "secondary";

/** A light baked into specific art (image-space `u, v` fractions of a front-layer file). */
export interface GlowAnchorSpec {
  u: number;
  v: number;
  /** Glow pool radius in iso world px. */
  radiusPx: number;
  /** Cyberpunk alternates electric cyan (`primary`) and magenta (`secondary`). */
  hue: GlowHue;
}

const DEFAULT_GLOW_ANCHORS: Readonly<Record<string, GlowAnchorSpec>> = {
  "furniture/prop_lantern.webp": { u: 0.5, v: 0.14, radiusPx: 150, hue: "primary" },
  "furniture/prop_lantern_nw.webp": { u: 0.5, v: 0.14, radiusPx: 150, hue: "primary" },
  "furniture/desk_front_se.webp": { u: 0.25, v: 0.3, radiusPx: 80, hue: "primary" },
  "furniture/desk_front_sw.webp": { u: 0.39, v: 0.15, radiusPx: 80, hue: "primary" },
  "furniture/desk_front_nw.webp": { u: 0.76, v: 0.22, radiusPx: 80, hue: "primary" },
  "furniture/desk_front_ne.webp": { u: 0.62, v: 0.39, radiusPx: 80, hue: "primary" },
};

const PACK_GLOW_ANCHORS: Readonly<Record<string, Readonly<Record<string, GlowAnchorSpec>>>> = {
  "pack-modern": {
    "furniture/prop_lantern.webp": { u: 0.5, v: 0.08, radiusPx: 150, hue: "primary" },
    "furniture/prop_lantern_nw.webp": { u: 0.5, v: 0.08, radiusPx: 150, hue: "primary" },
    "furniture/desk_front_se.webp": { u: 0.29, v: 0.2, radiusPx: 80, hue: "primary" },
    "furniture/desk_front_sw.webp": { u: 0.4, v: 0.07, radiusPx: 80, hue: "primary" },
    "furniture/desk_front_nw.webp": { u: 0.72, v: 0.1, radiusPx: 80, hue: "primary" },
    "furniture/desk_front_ne.webp": { u: 0.64, v: 0.25, radiusPx: 80, hue: "primary" },
  },
  "pack-cyberpunk": {
    "furniture/prop_lantern.webp": { u: 0.5, v: 0.27, radiusPx: 150, hue: "secondary" },
    "furniture/prop_lantern_nw.webp": { u: 0.5, v: 0.27, radiusPx: 150, hue: "secondary" },
    "furniture/desk_front_se.webp": { u: 0.3, v: 0.24, radiusPx: 84, hue: "primary" },
    "furniture/desk_front_sw.webp": { u: 0.36, v: 0.21, radiusPx: 84, hue: "primary" },
    "furniture/desk_front_nw.webp": { u: 0.72, v: 0.2, radiusPx: 84, hue: "secondary" },
    "furniture/desk_front_ne.webp": { u: 0.66, v: 0.26, radiusPx: 84, hue: "secondary" },
    "furniture/browser_bay_se.webp": { u: 0.42, v: 0.22, radiusPx: 84, hue: "secondary" },
    "furniture/browser_bay_sw.webp": { u: 0.48, v: 0.22, radiusPx: 84, hue: "secondary" },
    "furniture/research_nook_se.webp": { u: 0.5, v: 0.06, radiusPx: 70, hue: "primary" },
  },
};

export function glowAnchorFor(packId: string, file: string): GlowAnchorSpec | null {
  return PACK_GLOW_ANCHORS[packId]?.[file] ?? DEFAULT_GLOW_ANCHORS[file] ?? null;
}

/** Iso world px of image point `(u, v)` of a layer drawn at `base` (mirror-aware). */
export function layerImagePoint(layer: FurnitureLayerSpec, u: number, v: number, base: { x: number; y: number }, mirror: 1 | -1, artScale: number): { x: number; y: number } {
  return {
    x: base.x + mirror * (layer.offset.dx + (u - layer.pivot.px) * layer.width * artScale),
    y: base.y + layer.offset.dy + (v - layer.pivot.py) * layer.height * artScale,
  };
}

// ── Back walls ──────────────────────────────────────────────────────────────

export interface WallSprite {
  file: string;
  side: WallSide;
  /** Wall plane: `x = edge` (NW) or `z = edge` (NE). */
  edge: number;
  src: ArtRect;
  artWidth: number;
  artHeight: number;
  rect: ArtRect;
  /** `-1` when the art was painted for the other side and is drawn mirrored. */
  mirror: 1 | -1;
  /** 2-tile segment this strip belongs to (`wallSlotOf` of its wall cell). */
  slot: number;
}

/** The pack's default wall art for one back side (`wall_window` on NW, `wall_wood` on NE). */
export function wallSpecFor(tiles: Readonly<Record<string, TileSpec>>, side: WallSide): TileSpec | null {
  return wallArtFor(tiles, DEFAULT_WALL_STYLE[side], side)?.spec ?? null;
}

/**
 * Tile a wall along a back edge for a specific `[visibleStart, visibleEnd]` span clipped to `bounds`.
 * Segments align to even wall cells (`slot = floor(cell / 2)`) so a restyled segment stays put when
 * the room grows, and `artForSlot` picks each segment's (possibly mirrored) art. Enables infinite
 * room expansion with O(viewport width) wall draw calls and zero span cutoff.
 */
export function wallSpritesInSpan(
  artForSlot: (slot: number) => WallArt | null,
  side: WallSide,
  bounds: GridBounds,
  visibleStart: number,
  visibleEnd: number,
  proj: IsoProjection,
): WallSprite[] {
  const boundStart = side === "ne" ? bounds.minGx : bounds.minGz;
  const boundEnd = side === "ne" ? bounds.maxGx : bounds.maxGz;
  const clampedStart = Math.max(boundStart, Math.floor(visibleStart));
  const clampedEnd = Math.min(boundEnd, Math.ceil(visibleEnd));
  if (clampedEnd <= clampedStart) return [];
  const edge = side === "ne" ? bounds.minGz : bounds.minGx;
  const out: WallSprite[] = [];
  for (let slot = wallSlotOf(clampedStart); slot * 2 < clampedEnd; slot += 1) {
    const art = artForSlot(slot);
    if (!art) continue;
    const { spec, mirror } = art;
    const span = Math.max(1, Math.round(Math.max(spec.footprint.w, spec.footprint.h)));
    const [artW, artH] = spec.size;
    const segStart = slot * 2;
    const scale = (span * proj.tileWidthPx) / 2 / Math.max(1, artW);
    const strips = spec.verticalStrips.length === span
      ? spec.verticalStrips
      : [{ stripIndex: 0, x: 0, y: 0, width: artW, height: artH, tileAnchor: { dx: 0, dz: 0 }, depthBias: 0 }];
    const sliced = strips.length === span;
    // Mirrored art keeps each strip's pixels but places it at the reflected x.
    const pieces = strips
      .map((strip) => ({ strip, drawX: mirror === 1 ? strip.x : artW - strip.x - strip.width }))
      .sort((a, c) => a.drawX - c.drawX);
    const anchorPx = mirror === 1 ? spec.anchor.px : 1 - spec.anchor.px;
    const mid = segStart + span / 2;
    const anchor = side === "ne" ? gridToWorld(mid, bounds.minGz, 0, proj) : gridToWorld(bounds.minGx, mid, 0, proj);
    pieces.forEach(({ strip, drawX }, k) => {
      const tileIndex = sliced ? (side === "ne" ? k : span - 1 - k) : 0;
      const cellCoord = segStart + tileIndex;
      if (sliced && (cellCoord < clampedStart || cellCoord >= clampedEnd)) return;
      out.push({
        file: spec.file,
        side,
        edge,
        src: { x: strip.x, y: strip.y, width: strip.width, height: strip.height },
        artWidth: artW,
        artHeight: artH,
        rect: {
          x: anchor.x + (drawX - anchorPx * artW) * scale,
          y: anchor.y + (strip.y - spec.anchor.py * artH) * scale,
          width: strip.width * scale,
          height: strip.height * scale,
        },
        mirror,
        slot,
      });
    });
  }
  return out;
}

/** UV rectangle of a source rect (three.js `flipY`: `v = 1` at the image top), mirror-aware. */
export function srcUv(src: ArtRect, artWidth: number, artHeight: number, mirror: 1 | -1): { u0: number; v0: number; u1: number; v1: number } {
  const w = Math.max(1, artWidth);
  const h = Math.max(1, artHeight);
  const left = src.x / w;
  const right = (src.x + src.width) / w;
  return {
    u0: mirror === 1 ? left : right,
    u1: mirror === 1 ? right : left,
    v0: 1 - src.y / h,
    v1: 1 - (src.y + src.height) / h,
  };
}

/**
 * Restyleable back walls: every pack ships four wall styles, each drawn for one side (`side` in
 * `furniture.json`) and mirrored onto the other, so any style works on both the NW and NE wall.
 * Styles are stored per 2-tile segment (`slot` covers wall cells `2 * slot` and `2 * slot + 1`),
 * mirroring Rust `acr_core::settings::ALLOWED_WALL_STYLES`.
 */
import type { BuildEditRequest, TownWall, WallSide } from "@acr/shared-types";

import type { IsoProjection } from "./IsoMath";
import type { GridBounds, TileSpec } from "./types";

export const WALL_STYLES = ["wall_window", "wall_wood", "wall_brick", "wall_garden"] as const;
export type WallStyle = (typeof WALL_STYLES)[number];

export const DEFAULT_WALL_STYLE: Readonly<Record<WallSide, WallStyle>> = { nw: "wall_window", ne: "wall_wood" };
/** Mirrors Rust `LAYOUT_WALL_SLOT_MIN` / `LAYOUT_WALL_SLOT_MAX` (layout coordinates -512..=512). */
export const WALL_SLOT_MIN = -256;
export const WALL_SLOT_MAX = 256;

const WALL_STYLE_SET: ReadonlySet<string> = new Set(WALL_STYLES);

export function isWallStyle(value: unknown): value is WallStyle {
  return typeof value === "string" && WALL_STYLE_SET.has(value);
}

export function isWallSlot(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= WALL_SLOT_MIN && value <= WALL_SLOT_MAX;
}

/** The 2-tile segment holding wall cell `cell` (a `gz` on the NW wall, a `gx` on the NE wall). */
export function wallSlotOf(cell: number): number {
  return Math.floor(cell / 2);
}

export function wallKey(side: WallSide, slot: number): string {
  return `${side}:${slot}`;
}

export function wallStyleMap(walls: readonly TownWall[] | undefined): ReadonlyMap<string, string> {
  return new Map((walls ?? []).map((wall) => [wallKey(wall.side, wall.slot), wall.style]));
}

export function resolveWallStyle(styles: ReadonlyMap<string, string>, side: WallSide, slot: number): WallStyle {
  const style = styles.get(wallKey(side, slot));
  return isWallStyle(style) ? style : DEFAULT_WALL_STYLE[side];
}

export interface WallArt {
  spec: TileSpec;
  /** `-1` draws the art mirrored because it was painted for the other side. */
  mirror: 1 | -1;
}

/** Art for `style` on `side`, falling back to the side default when the pack lacks the style. */
export function wallArtFor(tiles: Readonly<Record<string, TileSpec>>, style: string, side: WallSide): WallArt | null {
  const pick = (id: string): TileSpec | null => {
    const spec = tiles[id];
    return spec && spec.kind === "wall" ? spec : null;
  };
  const spec = pick(style) ?? pick(DEFAULT_WALL_STYLE[side]);
  if (!spec) return null;
  return { spec, mirror: spec.side !== null && spec.side !== side ? -1 : 1 };
}

/** Height (iso px) of the wall art above the floor line. */
export function wallHeightPx(spec: TileSpec, proj: IsoProjection): number {
  const span = Math.max(1, Math.round(Math.max(spec.footprint.w, spec.footprint.h)));
  const [artW, artH] = spec.size;
  return spec.anchor.py * artH * ((span * proj.tileWidthPx) / 2 / Math.max(1, artW));
}

export interface WallSegmentRef {
  side: WallSide;
  slot: number;
}

/**
 * The back-wall segment under iso world px `(wx, wy)`: the NW plane `x = minGx` and the NE plane
 * `z = minGz` project to disjoint screen regions split at the back corner.
 */
export function wallSegmentAt(wx: number, wy: number, bounds: GridBounds, proj: IsoProjection, heightPx: number): WallSegmentRef | null {
  if (bounds.maxGx <= bounds.minGx || bounds.maxGz <= bounds.minGz) return null;
  const d = wx / (proj.tileWidthPx / 2);
  const candidates: ReadonlyArray<{ side: WallSide; x: number; z: number; along: number; min: number; max: number }> = [
    { side: "nw", x: bounds.minGx, z: bounds.minGx - d, along: bounds.minGx - d, min: bounds.minGz, max: bounds.maxGz },
    { side: "ne", x: bounds.minGz + d, z: bounds.minGz, along: bounds.minGz + d, min: bounds.minGx, max: bounds.maxGx },
  ];
  for (const { side, x, z, along, min, max } of candidates) {
    if (along < min || along >= max) continue;
    const above = (x + z) * (proj.tileHeightPx / 2) - wy;
    if (above >= 0 && above <= heightPx) return { side, slot: wallSlotOf(Math.floor(along)) };
  }
  return null;
}

/** The edit that paints `style` onto a segment, or `null` when it already shows that style. */
export function wallEditFor(walls: readonly TownWall[] | undefined, side: WallSide, slot: number, style: WallStyle): BuildEditRequest | null {
  const stored = (walls ?? []).find((wall) => wall.side === side && wall.slot === slot);
  const shown = stored && isWallStyle(stored.style) ? stored.style : DEFAULT_WALL_STYLE[side];
  if (shown === style && (stored === undefined || stored.style === style)) return null;
  if (style === DEFAULT_WALL_STYLE[side] && stored !== undefined) return { kind: "remove_wall", side, slot };
  return { kind: "set_wall", wall: { side, slot, style } };
}

/**
 * All `TownObject` stations + per-Pod Guild Tables.
 *
 * Stations draw the grid-locked art of their axial direction (`furniture.json → rotations`) and are
 * split into independent depth-sorted entries: the `front` layer sliced into `verticalStrips`
 * (`layerOrder.front`, each strip keyed at its tile and fenced against the sitter) and the chair
 * keyed at the seat anchor. `chairDrawOrder` decides the chair's side of the seated character
 * (`layerOrder.character`), so the stacking is deterministic in every direction:
 * - SE / SW (back-3/4 sitter facing the station): desk < character < chair backrest.
 * - NW / NE (front-3/4 sitter facing the camera): chair < character < desk front.
 */
import type { AxialRotation, GridCoord, ObjectId, ProjectId, StationKind, TownObject } from "@acr/shared-types";
import { Container, Graphics, Sprite } from "pixi.js";

import type { AssetPackLoader } from "./AssetPackLoader";
import { POD_GUILD_TABLE_ITEM } from "./constants";
import {
  frontStripBias,
  itemAnchorPoint,
  itemCells,
  resolveFurnitureArt,
  resolveItemSpec,
  seatPlacementFor,
  stripDepthTile,
  type FurnitureArt,
  type SeatPlacement,
} from "./furnitureGeometry";
import { floorRectPolygon } from "./graphicsUtils";
import { boundsOfCells, depthKey, gridToWorld, type IsoProjection } from "./IsoMath";
import type { CampusPalette } from "./palette";
import type {
  CampusHitResult,
  FurnitureItemSpec,
  FurnitureLayerSpec,
  FurnitureManifest,
  GridPoint,
  LayerOrderMap,
  Vec2,
  VerticalStrip,
} from "./types";

export interface FurnitureLayerDeps {
  loader: AssetPackLoader;
  furniture: FurnitureManifest;
  proj: IsoProjection;
  artScale: number;
  palette: CampusPalette;
  layerOrder: LayerOrderMap;
  shadow: { color: number; alpha: number; enabled: boolean };
  /** Depth-sorted world container (`sortableChildren`). */
  worldStage: Container;
  /** Floor-level contact shadows (shared with characters). */
  shadowRoot: Container;
  /** Floor-level footprint highlights. */
  highlightRoot: Container;
}

export interface PodTablePlacement {
  projectId: ProjectId;
  tile: GridCoord;
}

type FurnitureSource = { kind: "object"; objectId: ObjectId } | { kind: "pod_table"; projectId: ProjectId };

interface PlacedFurniture {
  key: string;
  source: FurnitureSource;
  stationKind: StationKind;
  item: FurnitureItemSpec;
  art: FurnitureArt;
  gx: number;
  gz: number;
  rot: number;
  cells: GridCoord[];
  seat: SeatPlacement | null;
  sprites: Sprite[];
  shadow: Graphics;
  signature: string;
  maxDepth: number;
}

export interface GlowPoint {
  x: number;
  y: number;
  radius: number;
}

/** Light sources baked into specific art (image-space `u, v` fractions of a front-layer file). */
const GLOW_ANCHORS: Readonly<Record<string, { u: number; v: number; radius: number }>> = {
  "furniture/prop_lantern.webp": { u: 0.5, v: 0.14, radius: 150 },
  "furniture/desk_front.webp": { u: 0.22, v: 0.2, radius: 80 },
  "furniture/desk_front_se.webp": { u: 0.22, v: 0.2, radius: 80 },
  "furniture/desk_front_nw.webp": { u: 0.79, v: 0.2, radius: 80 },
};

const POD_TABLE_PREFIX = "pod-table:";

export class FurnitureLayer {
  private readonly placed = new Map<string, PlacedFurniture>();
  private readonly highlight = new Graphics({ label: "furniture-highlight" });
  private hoverKey: string | null = null;
  private selectedObjectId: ObjectId | null = null;
  private movingObjectId: ObjectId | null = null;
  private compatibility: ReadonlyMap<ObjectId, boolean> | null = null;
  private reduceMotion = false;
  private time = 0;

  constructor(private readonly deps: FurnitureLayerDeps) {
    deps.highlightRoot.addChild(this.highlight);
  }

  setObjects(objects: readonly TownObject[], podTables: readonly PodTablePlacement[]): void {
    const next = new Map<string, Omit<PlacedFurniture, "sprites" | "shadow" | "maxDepth">>();
    for (const obj of objects) {
      if (obj.kind === "rug_pod") continue;
      if (!Number.isInteger(obj.rot) || obj.rot < 0 || obj.rot > 3) {
        console.warn(`[campus] skipped object ${obj.id} with invalid stored rotation`, obj.rot);
        continue;
      }
      const item = resolveItemSpec(this.deps.furniture, obj.kind, obj.assetId);
      if (!item) continue;
      next.set(obj.id, this.describe({ kind: "object", objectId: obj.id }, obj.id, obj.kind, item, obj.gx, obj.gz, obj.rot));
    }
    const tableItem = this.deps.furniture.items[POD_GUILD_TABLE_ITEM];
    if (tableItem) {
      for (const table of podTables) {
        const key = `${POD_TABLE_PREFIX}${table.projectId}`;
        next.set(key, this.describe({ kind: "pod_table", projectId: table.projectId }, key, "decor", tableItem, table.tile.gx, table.tile.gz, 1));
      }
    }
    for (const [key, entry] of this.placed) {
      const desc = next.get(key);
      if (!desc || desc.signature !== entry.signature) this.removeEntry(key);
    }
    for (const [key, desc] of next) {
      if (this.placed.has(key)) continue;
      const entry: PlacedFurniture = { ...desc, sprites: [], shadow: new Graphics({ label: `shadow:${key}` }), maxDepth: 0 };
      this.buildVisuals(entry);
      this.placed.set(key, entry);
    }
    this.applyMovingAlpha();
  }

  setHover(hit: CampusHitResult | null): void {
    this.hoverKey =
      hit?.kind === "object" ? hit.objectId : hit?.kind === "pod_table" ? `${POD_TABLE_PREFIX}${hit.projectId}` : null;
  }

  setSelectedObject(objectId: ObjectId | null): void {
    this.selectedObjectId = objectId;
  }

  setMovingObject(objectId: ObjectId | null): void {
    this.movingObjectId = objectId;
    this.applyMovingAlpha();
  }

  /** Map of seatable objectId → compatible, while a character is being dragged (null = idle). */
  setDragCompatibility(map: ReadonlyMap<ObjectId, boolean> | null): void {
    this.compatibility = map;
    this.applyMovingAlpha();
  }

  setReduceMotion(reduce: boolean): void {
    this.reduceMotion = reduce;
  }

  /** Exact seat anchor for a station (feet point, facing, sit offset, seated pose). */
  getSeatAnchor(objectId: ObjectId): SeatPlacement | null {
    return this.placed.get(objectId)?.seat ?? null;
  }

  /** Anchor-tile centre of a placed object (cable endpoints, overlays, airplanes). */
  getObjectCenter(objectId: ObjectId): GridPoint | null {
    const entry = this.placed.get(objectId);
    return entry ? itemAnchorPoint(entry.gx, entry.gz) : null;
  }

  /** World point just above the tallest part of the object (station bubbles). */
  getObjectTopWorld(objectId: ObjectId): Vec2 | null {
    const entry = this.placed.get(objectId);
    if (!entry) return null;
    let top = Infinity;
    for (const sprite of entry.sprites) top = Math.min(top, sprite.y);
    const c = itemAnchorPoint(entry.gx, entry.gz);
    const base = gridToWorld(c.gx, c.gz, 0, this.deps.proj);
    return { x: base.x, y: Number.isFinite(top) ? top : base.y - 80 };
  }

  /** Topmost furniture under a world point (sprite bounds, then footprint). */
  hitTestObject(wx: number, wy: number): CampusHitResult | null {
    let best: PlacedFurniture | null = null;
    let bestDepth = -Infinity;
    for (const entry of this.placed.values()) {
      if (entry.maxDepth <= bestDepth) continue;
      if (this.entryContains(entry, wx, wy)) {
        best = entry;
        bestDepth = entry.maxDepth;
      }
    }
    if (!best) return null;
    return best.source.kind === "object"
      ? { kind: "object", objectId: best.source.objectId }
      : { kind: "pod_table", projectId: best.source.projectId };
  }

  glowPoints(): GlowPoint[] {
    const points: GlowPoint[] = [];
    for (const entry of this.placed.values()) {
      const front = entry.art.front;
      const glow = front ? GLOW_ANCHORS[front.file] : undefined;
      if (!front || !glow) continue;
      const p = this.imagePointToWorld(entry, front, glow.u, glow.v);
      points.push({ x: p.x, y: p.y, radius: glow.radius });
    }
    return points;
  }

  update(dt: number): void {
    if (!this.reduceMotion) this.time += dt;
    this.drawHighlights();
  }

  rebuildGraphics(): void {
    for (const entry of this.placed.values()) {
      this.destroyVisuals(entry);
      this.buildVisuals(entry);
    }
    this.applyMovingAlpha();
  }

  destroy(): void {
    for (const key of [...this.placed.keys()]) this.removeEntry(key);
    this.highlight.destroy();
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private describe(
    source: FurnitureSource,
    key: string,
    stationKind: StationKind,
    item: FurnitureItemSpec,
    gx: number,
    gz: number,
    rot: AxialRotation,
  ): Omit<PlacedFurniture, "sprites" | "shadow" | "maxDepth"> {
    return {
      key,
      source,
      stationKind,
      item,
      art: resolveFurnitureArt(item, rot),
      gx,
      gz,
      rot,
      cells: itemCells(item, gx, gz, rot),
      seat: seatPlacementFor(item, { gx, gz, rot, kind: stationKind }),
      signature: `${item.id}:${gx}:${gz}:${rot}:${stationKind}`,
    };
  }

  private buildVisuals(entry: PlacedFurniture): void {
    const { art, gx, gz, rot, seat } = entry;
    const { proj, layerOrder, worldStage } = this.deps;
    const anchor = itemAnchorPoint(gx, gz);
    const anchorWorld = gridToWorld(anchor.gx, anchor.gz, 0, proj);
    const front = art.front;
    if (front) {
      for (const strip of front.verticalStrips) {
        const tile = stripDepthTile(gx, gz, strip, rot, art);
        const bias = frontStripBias(tile, strip.depthBias + front.depthOffset, seat);
        const z = depthKey(tile.gx + 0.5, tile.gz + 0.5, layerOrder.front, bias);
        entry.sprites.push(this.stripSprite(front, strip, anchorWorld, art.mirror, z));
      }
    }
    const chair = art.back;
    if (chair && seat) {
      // Centred on the sitter: a backrest covering a back-3/4 sitter outranks `character`; else it sorts below.
      const chairLayer = art.chairDrawOrder === "in_front_of_character" ? layerOrder.front : layerOrder.back;
      const seatWorld = gridToWorld(seat.point.gx, seat.point.gz, 0, proj);
      for (const strip of chair.verticalStrips) {
        const z = depthKey(seat.point.gx, seat.point.gz, chairLayer, strip.depthBias + chair.depthOffset);
        entry.sprites.push(this.stripSprite(chair, strip, seatWorld, art.mirror, z));
      }
    }
    for (const sprite of entry.sprites) worldStage.addChild(sprite);
    entry.maxDepth = Math.max(0, ...entry.sprites.map((s) => s.zIndex));
    this.drawShadow(entry, anchorWorld);
  }

  /**
   * One vertical strip of `layer`. All strips share the layer's pixel-snapped origin and snap only
   * their own edges, so neighbours meet without a seam. Mirrored (`mirror = -1`), the negative x-scale
   * draws leftward from the sprite position: source column `u` lands at
   * `base.x - (offset.dx + (u - pivot.px·width)·s)`, the exact flip of the unmirrored
   * `base.x + offset.dx + (u - pivot.px·width)·s` around `base.x`. The source-left strip therefore
   * ends up on the world right, matching the flipped silhouette for 1- and 2-strip art alike.
   */
  private stripSprite(layer: FurnitureLayerSpec, strip: VerticalStrip, base: Vec2, mirror: 1 | -1, zIndex: number): Sprite {
    const s = this.deps.artScale;
    const texture = this.deps.loader.getStripTexture(layer.file, strip, layer.width, layer.height);
    const sprite = new Sprite(texture);
    const originX = Math.round(base.x + mirror * (layer.offset.dx - layer.pivot.px * layer.width * s));
    const originY = Math.round(base.y + layer.offset.dy - layer.pivot.py * layer.height * s);
    const left = Math.round(strip.x * s);
    const right = Math.round((strip.x + strip.width) * s);
    sprite.scale.set((mirror * (right - left)) / Math.max(1, texture.width), (s * strip.height) / Math.max(1, texture.height));
    sprite.position.set(originX + mirror * left, originY + Math.round(strip.y * s));
    sprite.zIndex = zIndex;
    return sprite;
  }

  private drawShadow(entry: PlacedFurniture, anchorWorld: Vec2): void {
    const { shadow, shadowRoot, proj } = this.deps;
    const g = entry.shadow;
    g.clear();
    if (shadow.enabled) {
      const { rx, ry, offsetY } = entry.item.shadow;
      g.ellipse(anchorWorld.x, anchorWorld.y + offsetY, rx, ry).fill({ color: shadow.color, alpha: shadow.alpha });
      if (entry.art.back && entry.seat) {
        const seat = gridToWorld(entry.seat.point.gx, entry.seat.point.gz, 0, proj);
        g.ellipse(seat.x, seat.y + 4, rx * 0.5, ry * 0.55).fill({ color: shadow.color, alpha: shadow.alpha * 0.85 });
      }
    }
    shadowRoot.addChild(g);
  }

  private imagePointToWorld(entry: PlacedFurniture, layer: FurnitureLayerSpec, u: number, v: number): Vec2 {
    const s = this.deps.artScale;
    const anchor = itemAnchorPoint(entry.gx, entry.gz);
    const base = gridToWorld(anchor.gx, anchor.gz, 0, this.deps.proj);
    return {
      x: base.x + entry.art.mirror * (layer.offset.dx + (u - layer.pivot.px) * layer.width * s),
      y: base.y + layer.offset.dy + (v - layer.pivot.py) * layer.height * s,
    };
  }

  private entryContains(entry: PlacedFurniture, wx: number, wy: number): boolean {
    for (const sprite of entry.sprites) {
      const w = sprite.texture.width * sprite.scale.x;
      const h = sprite.texture.height * sprite.scale.y;
      const x0 = Math.min(sprite.x, sprite.x + w);
      const x1 = Math.max(sprite.x, sprite.x + w);
      const insetX = (x1 - x0) * 0.08;
      if (wx >= x0 + insetX && wx <= x1 - insetX && wy >= sprite.y + h * 0.06 && wy <= sprite.y + h) return true;
    }
    return false;
  }

  /** True when the world-space AABB `[minX, maxX] x [minY, maxY]` intersects any rendered furniture sprite. */
  intersectsWorldRect(minX: number, minY: number, maxX: number, maxY: number): boolean {
    for (const entry of this.placed.values()) {
      for (const sprite of entry.sprites) {
        const w = sprite.texture.width * sprite.scale.x;
        const h = sprite.texture.height * sprite.scale.y;
        const x0 = Math.min(sprite.x, sprite.x + w);
        const x1 = Math.max(sprite.x, sprite.x + w);
        const y0 = Math.min(sprite.y, sprite.y + h);
        const y1 = Math.max(sprite.y, sprite.y + h);
        if (maxX >= x0 && minX <= x1 && maxY >= y0 && minY <= y1) return true;
      }
    }
    return false;
  }

  private applyMovingAlpha(): void {
    for (const entry of this.placed.values()) {
      const objectId = entry.source.kind === "object" ? entry.source.objectId : null;
      let alpha = 1;
      if (objectId !== null && objectId === this.movingObjectId) alpha = 0.3;
      else if (this.compatibility && objectId !== null && this.compatibility.get(objectId) === false) alpha = 0.5;
      else if (this.compatibility && entry.seat === null) alpha = 0.72;
      for (const sprite of entry.sprites) sprite.alpha = alpha;
    }
  }

  private drawHighlights(): void {
    const { palette, proj } = this.deps;
    const g = this.highlight;
    g.clear();
    const pulse = this.reduceMotion ? 0.75 : 0.6 + 0.4 * Math.sin(this.time * 4.2);
    const outline = (entry: PlacedFurniture): number[] | null => {
      const b = boundsOfCells(entry.cells);
      return b ? floorRectPolygon(b, proj) : null;
    };
    if (this.compatibility) {
      for (const [objectId, compatible] of this.compatibility) {
        const entry = this.placed.get(objectId);
        const poly = entry ? outline(entry) : null;
        if (!poly || !compatible) continue;
        g.poly(poly, true).fill({ color: palette.mint, alpha: 0.18 + 0.12 * pulse }).stroke({ width: 2.5, color: palette.mint, alpha: 0.9 });
      }
    }
    const selected = this.selectedObjectId ? this.placed.get(this.selectedObjectId) : undefined;
    const selectedPoly = selected ? outline(selected) : null;
    if (selectedPoly) {
      g.poly(selectedPoly, true)
        .fill({ color: palette.goldHi, alpha: 0.12 + 0.1 * pulse })
        .stroke({ width: 3, color: palette.goldHi, alpha: 0.75 + 0.25 * pulse });
    }
    const hovered = this.hoverKey && this.hoverKey !== this.selectedObjectId ? this.placed.get(this.hoverKey) : undefined;
    const hoverPoly = hovered ? outline(hovered) : null;
    if (hoverPoly) g.poly(hoverPoly, true).stroke({ width: 2, color: palette.gold, alpha: 0.85 });
  }

  private destroyVisuals(entry: PlacedFurniture): void {
    for (const sprite of entry.sprites) sprite.destroy();
    entry.sprites = [];
    entry.shadow.clear();
    entry.shadow.removeFromParent();
  }

  private removeEntry(key: string): void {
    const entry = this.placed.get(key);
    if (!entry) return;
    this.destroyVisuals(entry);
    entry.shadow.destroy();
    this.placed.delete(key);
  }
}

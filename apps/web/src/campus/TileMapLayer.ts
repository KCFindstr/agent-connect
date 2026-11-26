/**
 * Static ground of the Guildhouse: beveled oak slab, honey-oak / cream-stone floor tiles,
 * strip-sliced sunlit back walls, mood-adaptive sunlight shafts, Project Pod rugs with glyph
 * medallions and a golden hover trim, animated dashed cable bridges between a Pod's desks, and the
 * Build Mode snap grid.
 */
import type { ObjectId, ProjectId, TownTile } from "@acr/shared-types";
import { Container, Graphics, Sprite } from "pixi.js";

import { parseShapeGlyph } from "../ui";
import { affineFromTriangles, toPixiMatrix } from "./Affine";
import type { AssetPackLoader } from "./AssetPackLoader";
import { rugTileSpec } from "./furnitureGeometry";
import { dashPolyline, drapeRugSprite, floorRectPolygon, glyphPath, polyline } from "./graphicsUtils";
import { boundsContainTile, gridToWorld, worldToGrid, type IsoProjection } from "./IsoMath";
import type { CampusPalette } from "./palette";
import { mixColor } from "./palette";
import type { PodLayout } from "./sceneModel";
import type { FurnitureManifest, GridBounds, GridPoint, LightingMood, TileSpec, Vec2, WallSide } from "./types";

export interface TileMapLayerDeps {
  loader: AssetPackLoader;
  furniture: FurnitureManifest;
  proj: IsoProjection;
  palette: CampusPalette;
}

interface SunMood {
  tint: number;
  alpha: number;
  length: number;
  drift: number;
}

const SUN_BY_MOOD: Readonly<Record<LightingMood, SunMood>> = {
  morning: { tint: 0xfff0c2, alpha: 0.34, length: 5.5, drift: 1.1 },
  afternoon: { tint: 0xffc56e, alpha: 0.4, length: 7.2, drift: 2.0 },
  "lantern-evening": { tint: 0xb8a6ff, alpha: 0.1, length: 4.5, drift: 0.6 },
};

const SLAB_DEPTH_PX = 18;
const CABLE_FLOW_PX_PER_S = 26;
/** Inset (tiles) of the soft inner glow band inside a hovered Project Carpet's gold trim. */
const RUG_GLOW_INSET = 0.14;

interface CablePath {
  points: Vec2[];
  color: number;
}

export class TileMapLayer {
  /** Ground plane (drawn under everything depth-sorted). */
  readonly floorRoot = new Container({ label: "campus:floor" });
  /** Back walls (always behind the sorted world stage). */
  readonly wallRoot = new Container({ label: "campus:walls" });

  private readonly slab = new Graphics({ label: "slab" });
  private readonly tilesRoot = new Container({ label: "tiles" });
  private readonly rugRoot = new Container({ label: "rugs" });
  private readonly rugHighlight = new Graphics({ label: "rug-hover-trim" });
  private readonly medallions = new Graphics({ label: "pod-medallions" });
  private readonly sunRoot = new Container({ label: "sunlight" });
  private readonly cables = new Graphics({ label: "cables" });
  private readonly grid = new Graphics({ label: "build-grid" });

  private tiles: readonly TownTile[] = [];
  private bounds: GridBounds = { minGx: 0, minGz: 0, maxGx: 0, maxGz: 0 };
  private tilesSignature = "";
  private podsSignature = "";
  private pods: readonly PodLayout[] = [];
  private hoveredPodId: ProjectId | null = null;
  private cablePaths: CablePath[] = [];
  private sunShafts: Array<{ sprite: Sprite; phase: number }> = [];
  private mood: LightingMood = "morning";
  private reduceMotion = false;
  private time = 0;

  constructor(private readonly deps: TileMapLayerDeps) {
    this.floorRoot.addChild(
      this.slab,
      this.tilesRoot,
      this.rugRoot,
      this.rugHighlight,
      this.medallions,
      this.sunRoot,
      this.cables,
      this.grid,
    );
    this.grid.visible = false;
  }

  setTiles(tiles: readonly TownTile[], bounds: GridBounds): void {
    const signature = `${bounds.minGx},${bounds.minGz},${bounds.maxGx},${bounds.maxGz}#${tiles.map((t) => `${t.gx},${t.gz},${t.tileKind}`).join("|")}`;
    if (signature === this.tilesSignature) return;
    this.tilesSignature = signature;
    this.tiles = tiles;
    this.bounds = bounds;
    this.rebuildGround();
  }

  setPods(pods: readonly PodLayout[], deskPoint: (objectId: ObjectId) => GridPoint | null): void {
    const cablePaths = pods.flatMap((pod) => this.cablePathsFor(pod, deskPoint));
    const signature = [
      ...pods.map((p) => `${p.projectId}:${p.accentColor}:${p.shapeGlyph}:${p.rug.minGx},${p.rug.minGz},${p.rug.maxGx},${p.rug.maxGz}`),
      ...cablePaths.map((c) => c.points.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`).join(";")),
    ].join("|");
    if (signature === this.podsSignature) return;
    this.podsSignature = signature;
    this.pods = pods;
    this.cablePaths = cablePaths;
    this.rebuildPods();
  }

  setLightingMood(mood: LightingMood): void {
    if (mood === this.mood) return;
    this.mood = mood;
    this.rebuildSunlight();
  }

  setReduceMotion(reduce: boolean): void {
    this.reduceMotion = reduce;
    this.drawCables();
  }

  setBuildMode(enabled: boolean): void {
    this.grid.visible = enabled;
  }

  /** Topmost Project Carpet under a world point (later pods draw on top). */
  hitTestPodRug(wx: number, wy: number): ProjectId | null {
    const g = worldToGrid(wx, wy, this.deps.proj);
    for (let i = this.pods.length - 1; i >= 0; i -= 1) {
      const pod = this.pods[i];
      if (pod && boundsContainTile(pod.rug, g.gx, g.gz)) return pod.projectId;
    }
    return null;
  }

  setHoveredPod(projectId: ProjectId | null): void {
    if (projectId === this.hoveredPodId) return;
    this.hoveredPodId = projectId;
    this.drawRugHighlight();
  }

  update(dt: number): void {
    if (this.reduceMotion) return;
    this.time += dt;
    const sun = SUN_BY_MOOD[this.mood];
    for (const shaft of this.sunShafts) {
      shaft.sprite.alpha = sun.alpha * (0.86 + 0.14 * Math.sin(this.time * 0.55 + shaft.phase));
    }
    if (this.cablePaths.length > 0) this.drawCables();
  }

  /** Re-issue every geometry/sprite after a WebGL context restore. */
  rebuildGraphics(): void {
    this.rebuildGround();
    this.rebuildPods();
  }

  destroy(): void {
    this.floorRoot.destroy({ children: true });
    this.wallRoot.destroy({ children: true });
  }

  // ── Ground ────────────────────────────────────────────────────────────────

  private rebuildGround(): void {
    this.drawSlab();
    this.placeFloorTiles();
    this.placeWalls();
    this.rebuildSunlight();
    this.drawGrid();
  }

  private drawSlab(): void {
    const { proj, palette } = this.deps;
    const b = this.bounds;
    const L = gridToWorld(b.minGx, b.maxGz, 0, proj);
    const B = gridToWorld(b.maxGx, b.maxGz, 0, proj);
    const R = gridToWorld(b.maxGx, b.minGz, 0, proj);
    const d = SLAB_DEPTH_PX;
    this.slab.clear();
    this.slab
      .poly([L.x + 6, L.y + d + 10, B.x, B.y + d + 14, R.x - 6, R.y + d + 10, B.x, B.y + 4], true)
      .fill({ color: palette.ink, alpha: 0.12 });
    this.slab.poly([L.x, L.y, B.x, B.y, B.x, B.y + d, L.x, L.y + d], true).fill({ color: palette.oakDeep });
    this.slab.poly([B.x, B.y, R.x, R.y, R.x, R.y + d, B.x, B.y + d], true).fill({ color: palette.oak });
    this.slab
      .moveTo(L.x, L.y + d * 0.45)
      .lineTo(B.x, B.y + d * 0.45)
      .lineTo(R.x, R.y + d * 0.45)
      .stroke({ width: 1.5, color: palette.goldDeep, alpha: 0.55 });
    this.slab.moveTo(L.x, L.y).lineTo(B.x, B.y).lineTo(R.x, R.y).stroke({ width: 2.5, color: palette.goldHi, alpha: 0.9 });
    this.slab
      .moveTo(L.x, L.y + d)
      .lineTo(B.x, B.y + d)
      .lineTo(R.x, R.y + d)
      .stroke({ width: 2, color: palette.ink, alpha: 0.45 });
  }

  private floorSpecFor(tileKind: string): TileSpec | null {
    const tiles = this.deps.furniture.tiles;
    const direct = tiles[tileKind];
    if (direct?.kind === "floor") return direct;
    const wanted = /stone|terrace|court/i.test(tileKind) ? "tile_stone" : "tile_wood";
    return tiles[wanted] ?? Object.values(tiles).find((t) => t.kind === "floor") ?? null;
  }

  /** Hard render budgets so sparse or distant room coordinates never stall Pixi (P1 #1 / P2 #1). */
  private static readonly MAX_FLOOR_SPRITES = 4096;
  private static readonly MAX_GRID_EDGES = 4096;
  private static readonly MAX_WALL_SPAN_TILES = 96;
  private static readonly MAX_SUN_SHAFTS = 32;

  private placeFloorTiles(): void {
    const { proj, loader } = this.deps;
    for (const child of this.tilesRoot.removeChildren()) child.destroy();
    const sorted = [...this.tiles]
      .sort((a, b) => a.gx + a.gz - (b.gx + b.gz) || a.gz - b.gz)
      .slice(0, TileMapLayer.MAX_FLOOR_SPRITES);
    for (const tile of sorted) {
      const spec = this.floorSpecFor(tile.tileKind);
      if (!spec) continue;
      const texture = loader.getTexture(spec.file);
      const sprite = new Sprite(texture);
      sprite.anchor.set(spec.anchor.px, spec.anchor.py);
      const scale = proj.tileWidthPx / Math.max(1, texture.width);
      sprite.scale.set(scale);
      const p = gridToWorld(tile.gx + 0.5, tile.gz + 0.5, 0, proj);
      sprite.position.set(p.x, p.y);
      if ((tile.gx + tile.gz) % 2 === 1) sprite.tint = 0xfaf2e4;
      this.tilesRoot.addChild(sprite);
    }
  }

  private wallSpec(side: WallSide): TileSpec | null {
    return Object.values(this.deps.furniture.tiles).find((t) => t.kind === "wall" && t.side === side) ?? null;
  }

  private placeWalls(): void {
    for (const child of this.wallRoot.removeChildren()) child.destroy();
    const b = this.bounds;
    if (b.maxGx - b.minGx > TileMapLayer.MAX_WALL_SPAN_TILES || b.maxGz - b.minGz > TileMapLayer.MAX_WALL_SPAN_TILES) {
      return;
    }
    for (const side of ["nw", "ne"] as const) {
      const spec = this.wallSpec(side);
      if (spec) this.placeWallEdge(spec, side);
    }
  }

  /**
   * Tile a wall along a back edge. NE runs along +gx at `gz = minGz` (art reads upper-left →
   * lower-right); NW runs along +gz at `gx = minGx` (art reads lower-left → upper-right).
   * Strips let odd-length edges end on a single-tile slice.
   */
  private placeWallEdge(spec: TileSpec, side: WallSide): void {
    const { proj, loader } = this.deps;
    const b = this.bounds;
    const span = Math.max(1, Math.round(Math.max(spec.footprint.w, spec.footprint.h)));
    const [artW, artH] = spec.size;
    const start = side === "ne" ? b.minGx : b.minGz;
    const end = Math.min(side === "ne" ? b.maxGx : b.maxGz, start + TileMapLayer.MAX_WALL_SPAN_TILES);
    const scale = (span * proj.tileWidthPx) / 2 / Math.max(1, artW);
    const strips = [...spec.verticalStrips].sort((a, c) => a.x - c.x);
    const sliced = strips.length === span;
    const pieces = sliced ? strips : [{ stripIndex: 0, x: 0, y: 0, width: artW, height: artH, tileAnchor: { dx: 0, dz: 0 }, depthBias: 0 }];

    for (let segStart = start; segStart < end; segStart += span) {
      const mid = segStart + span / 2;
      const anchor = side === "ne" ? gridToWorld(mid, b.minGz, 0, proj) : gridToWorld(b.minGx, mid, 0, proj);
      pieces.forEach((strip, k) => {
        const tileIndex = sliced ? (side === "ne" ? k : span - 1 - k) : 0;
        if (sliced && segStart + tileIndex >= end) return;
        const texture = loader.getStripTexture(spec.file, strip, artW, artH);
        const sprite = new Sprite(texture);
        sprite.scale.set(scale * (strip.width / Math.max(1, texture.width)));
        sprite.position.set(
          anchor.x + (strip.x - spec.anchor.px * artW) * scale,
          anchor.y + (strip.y - spec.anchor.py * artH) * scale,
        );
        this.wallRoot.addChild(sprite);
      });
    }
  }

  private rebuildSunlight(): void {
    const { proj, loader } = this.deps;
    for (const child of this.sunRoot.removeChildren()) child.destroy();
    this.sunShafts = [];
    const sun = SUN_BY_MOOD[this.mood];
    const b = this.bounds;
    if (b.maxGx - b.minGx > TileMapLayer.MAX_WALL_SPAN_TILES || b.maxGz - b.minGz > TileMapLayer.MAX_WALL_SPAN_TILES) {
      return;
    }
    const texture = loader.sunShaftTexture;
    const maxLength = Math.max(1, b.maxGx - b.minGx - 0.5);
    const length = Math.min(sun.length, maxLength);
    let index = 0;
    for (let seg = b.minGz; seg + 1 <= b.maxGz && index < TileMapLayer.MAX_SUN_SHAFTS; seg += 2) {
      const gz0 = seg + 0.45;
      const gz1 = Math.min(b.maxGz, seg + 1.55);
      const drift = Math.min(sun.drift, b.maxGz - gz1);
      const p0 = gridToWorld(b.minGx, gz0, 0, proj);
      const p1 = gridToWorld(b.minGx, gz1, 0, proj);
      const p3 = gridToWorld(b.minGx + length, gz0 + drift, 0, proj);
      const sprite = new Sprite(texture);
      sprite.setFromMatrix(
        toPixiMatrix(
          affineFromTriangles(
            [
              { x: 0, y: 0 },
              { x: texture.width, y: 0 },
              { x: 0, y: texture.height },
            ],
            [p0, p3, p1],
          ),
        ),
      );
      sprite.tint = sun.tint;
      sprite.alpha = sun.alpha;
      sprite.blendMode = "add";
      this.sunRoot.addChild(sprite);
      this.sunShafts.push({ sprite, phase: index * 1.7 });
      index += 1;
    }
  }

  /** Deduplicated tile grid edges capped at `MAX_GRID_EDGES` so Build Mode stays light on large maps (P2 #1). */
  private drawGrid(): void {
    const { proj, palette } = this.deps;
    this.grid.clear();
    const seen = new Set<string>();
    let edges = 0;
    const emitEdge = (ax: number, az: number, bx: number, bz: number): boolean => {
      const key = ax < bx || (ax === bx && az < bz) ? `${ax},${az}|${bx},${bz}` : `${bx},${bz}|${ax},${az}`;
      if (seen.has(key)) return true;
      if (edges >= TileMapLayer.MAX_GRID_EDGES) return false;
      seen.add(key);
      edges += 1;
      const p0 = gridToWorld(ax, az, 0, proj);
      const p1 = gridToWorld(bx, bz, 0, proj);
      this.grid.moveTo(p0.x, p0.y).lineTo(p1.x, p1.y);
      return true;
    };
    for (const tile of this.tiles) {
      const { gx, gz } = tile;
      if (
        !emitEdge(gx, gz, gx + 1, gz) ||
        !emitEdge(gx + 1, gz, gx + 1, gz + 1) ||
        !emitEdge(gx + 1, gz + 1, gx, gz + 1) ||
        !emitEdge(gx, gz + 1, gx, gz)
      ) {
        break;
      }
    }
    this.grid.stroke({ width: 1, color: palette.goldHi, alpha: 0.42 });
  }

  // ── Pods ──────────────────────────────────────────────────────────────────

  private cablePathsFor(pod: PodLayout, deskPoint: (objectId: ObjectId) => GridPoint | null): CablePath[] {
    const { proj } = this.deps;
    const points = pod.deskChain.map(deskPoint).filter((p): p is GridPoint => p !== null);
    const paths: CablePath[] = [];
    for (let i = 0; i < points.length - 1; i += 1) {
      const a = points[i];
      const c = points[i + 1];
      if (!a || !c) continue;
      const route = [a, { gx: c.gx, gz: a.gz }, c].map((g) => gridToWorld(g.gx, g.gz, 0, proj));
      paths.push({ points: route, color: pod.accentColor });
    }
    return paths;
  }

  private rebuildPods(): void {
    const { proj, loader, palette, furniture } = this.deps;
    for (const child of this.rugRoot.removeChildren()) child.destroy();
    this.medallions.clear();
    const rugSpec = rugTileSpec(furniture);
    for (const pod of this.pods) {
      if (rugSpec) {
        const sprite = new Sprite(loader.getTexture(rugSpec.file));
        drapeRugSprite(sprite, pod.rug, proj);
        sprite.tint = mixColor(0xffffff, pod.accentColor, 0.28);
        this.rugRoot.addChild(sprite);
      }
      const c = gridToWorld(pod.rug.maxGx - 0.6, pod.rug.maxGz - 0.6, 0, proj);
      this.medallions.ellipse(c.x, c.y, 19, 9.5).fill({ color: palette.parchmentElevated }).stroke({ width: 2, color: palette.gold });
      this.medallions.ellipse(c.x, c.y, 14, 7).stroke({ width: 1, color: palette.goldHi, alpha: 0.9 });
      glyphPath(this.medallions, parseShapeGlyph(pod.shapeGlyph) ?? "circle", c.x, c.y, 8, 0.5)
        .fill({ color: pod.accentColor })
        .stroke({ width: 1.5, color: palette.ink });
    }
    this.drawRugHighlight();
    this.drawCables();
  }

  /** Warm antique-gold trim with a gentle inner amber glow around the hovered Project Carpet. */
  private drawRugHighlight(): void {
    const { proj, palette } = this.deps;
    const g = this.rugHighlight;
    g.clear();
    const pod = this.pods.find((p) => p.projectId === this.hoveredPodId);
    if (!pod) return;
    const r = pod.rug;
    const inset = Math.min(RUG_GLOW_INSET, (r.maxGx - r.minGx) / 4, (r.maxGz - r.minGz) / 4);
    const inner = { minGx: r.minGx + inset, minGz: r.minGz + inset, maxGx: r.maxGx - inset, maxGz: r.maxGz - inset };
    g.poly(floorRectPolygon(r, proj), true).fill({ color: palette.amberHi, alpha: 0.12 });
    g.poly(floorRectPolygon(inner, proj), true).stroke({ width: 10, color: palette.amberHi, alpha: 0.16, join: "round" });
    g.poly(floorRectPolygon(r, proj), true).stroke({ width: 2.5, color: palette.gold, alpha: 0.95, join: "round" });
  }

  private drawCables(): void {
    const { palette } = this.deps;
    const g = this.cables;
    g.clear();
    const offset = this.reduceMotion ? 0 : -this.time * CABLE_FLOW_PX_PER_S;
    for (const path of this.cablePaths) {
      polyline(g, path.points).stroke({ width: 8, color: path.color, alpha: 0.16, cap: "round", join: "round" });
      polyline(g, path.points).stroke({ width: 3.5, color: palette.oakDeep, alpha: 0.35, cap: "round", join: "round" });
      dashPolyline(g, path.points, 10, 8, offset).stroke({
        width: 2.5,
        color: mixColor(path.color, palette.goldHi, 0.45),
        alpha: 0.95,
        cap: "round",
      });
      for (const p of [path.points[0], path.points[path.points.length - 1]]) {
        if (p) g.circle(p.x, p.y, 3.5).fill({ color: palette.goldHi }).stroke({ width: 1, color: palette.ink, alpha: 0.6 });
      }
    }
  }
}

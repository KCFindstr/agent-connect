/**
 * The PCR-style 2.5D Guildhouse room, composed in real 3D space:
 *
 * - `floorRoot` (painter-ordered backdrop pass on `y = 0`, no depth interaction): the beveled slab
 *   tinted from the active theme's `CampusPalette`, crisp floor tiles (the pack's 2:1 tile art
 *   un-projected onto the floor through its diamond UVs), Project Carpets (`rug_pod.webp`) with glyph
 *   medallions and a golden hover trim, mood sunlight shafts, flowing cable bridges and the Build Mode
 *   snap grid.
 * - `wallRoot` (wall pass): the active pack's hand-drawn back-wall art along NW `gx = minGx` and NE
 *   `gz = minGz`, one style per 2-tile segment (`wallStyles.ts`: `wall_window` / `wall_wood` by
 *   default, art painted for the other side drawn mirrored), mapped with exact affine UVs onto the
 *   real wall planes and drawn with the 2-pass alpha pair. The wall pass renders before every interior sprite
 *   and its depth is cleared afterwards, so the walls sit strictly behind all furniture and
 *   characters: no clipping and no z-fighting near the back edges.
 */
import type { ObjectId, ProjectId, TownTile, TownWall } from "@acr/shared-types";
import {
  AdditiveBlending,
  BufferGeometry,
  CircleGeometry,
  Color,
  CylinderGeometry,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  type MeshBasicMaterial,
  Shape,
  ShapeGeometry,
  TorusGeometry,
} from "three";

import { parseShapeGlyph } from "../ui";
import type { AssetPackLoader } from "./AssetPackLoader";
import { draftRugFootprint, rugTileSpec } from "./furnitureGeometry";
import { rugResizeHandles, type RugResizeHandleId } from "./rugResize";
import { rugSliceGeometry } from "./rugSlices";
import { shapeGlyphPolygon } from "./graphicsUtils";
import { boundsContainTile, cellKey, gridToWorld, type IsoProjection } from "./IsoMath";
import type { CampusPalette } from "./palette";
import { mixColor } from "./palette";
import type { PodLayout } from "./sceneModel";
import { srcUv, wallSpritesInSpan } from "./spritePlanes";
import type { FurnitureManifest, GridBounds, GridPoint, GuildTheme, LightingMood, TileSpec, Vec2, Vec3 } from "./types";
import {
  resolveWallStyle,
  wallArtFor,
  wallHeightPx,
  wallSegmentAt,
  wallSlotOf,
  wallStyleMap,
  type WallSegmentRef,
} from "./wallStyles";
import {
  artMaterial,
  DashedTube,
  disposeObject3D,
  elevPxPerUnit,
  floorMaterial,
  FLOOR_ORDER,
  floorRectGeometry,
  floorRectOutlineGeometry,
  levelPointAt,
  quadGeometry,
  ROOM_HEIGHTS,
  SpriteQuad,
  wallPointAt,
} from "./world3d";

export interface TileMapLayerDeps {
  loader: AssetPackLoader;
  furniture: FurnitureManifest;
  palette: CampusPalette;
  proj: IsoProjection;
  theme?: GuildTheme;
}

interface SunMood {
  tint: number;
  opacity: number;
  /** Shaft reach across the floor (tiles). */
  length: number;
  /** Sideways drift along `gz` over the shaft length (tiles). */
  drift: number;
}

const SUN_BY_THEME: Readonly<Record<GuildTheme, Readonly<Record<LightingMood, SunMood>>>> = {
  fantasy: {
    morning: { tint: 0xfff0c2, opacity: 0.34, length: 5.5, drift: 1.1 },
    afternoon: { tint: 0xffc56e, opacity: 0.4, length: 7.2, drift: 2.0 },
    "lantern-evening": { tint: 0xb8a6ff, opacity: 0.1, length: 4.5, drift: 0.6 },
  },
  modern: {
    morning: { tint: 0xe4f2ff, opacity: 0.3, length: 5.8, drift: 1.1 },
    afternoon: { tint: 0xffdca8, opacity: 0.36, length: 7.4, drift: 2.0 },
    "lantern-evening": { tint: 0x7cb8ff, opacity: 0.12, length: 4.5, drift: 0.6 },
  },
  cyberpunk: {
    morning: { tint: 0x5cf2ff, opacity: 0.24, length: 5.2, drift: 1.0 },
    afternoon: { tint: 0xff6bb5, opacity: 0.26, length: 6.4, drift: 1.8 },
    "lantern-evening": { tint: 0x00d8f5, opacity: 0.2, length: 4.8, drift: 0.7 },
  },
};

export const FLOOR_TILE_UV_SHRINK = 0.96;

const CABLE_FLOW_UNITS_PER_S = 0.28;
const RUG_Y = ROOM_HEIGHTS.decal;
/** Spatial chunk width/depth (tiles) for floor tiles and Build Mode grids; off-screen chunks are culled. */
export const FLOOR_CHUNK_SIZE = 8;
/** Quantization window (tiles) for dynamic viewport-clipped back walls so huge rooms never run out of walls or GPU memory. */
const WALL_WINDOW_STEP = 8;
const WALL_WINDOW_PADDING = 10;
const MAX_SUN_SHAFTS = 32;
/** Slab trim lines (iso px): gold top edge, groove at 45 % depth, ink bottom edge. */
const SLAB_TOP_LINE_PX = 2.5;
const SLAB_GROOVE_PX = 1.5;
const SLAB_BOTTOM_LINE_PX = 2;

interface PodVisual {
  projectId: ProjectId;
  bounds: GridBounds;
  group: Group;
  rugMat: MeshBasicMaterial;
  glow: MeshBasicMaterial;
  glowMesh: Mesh;
  trimMesh: Mesh;
}

export interface BuildRugHandleTarget {
  projectId: ProjectId;
  bounds: GridBounds;
  activeHandle: RugResizeHandleId | null;
}

interface RugHandleVisual {
  id: RugResizeHandleId;
  outer: Mesh;
  inner: Mesh;
  outerMat: MeshBasicMaterial;
  innerMat: MeshBasicMaterial;
}

interface SpatialChunk {
  group: Group;
}

function chunkKey(gx: number, gz: number): string {
  return cellKey(Math.floor(gx / FLOOR_CHUNK_SIZE), Math.floor(gz / FLOOR_CHUNK_SIZE));
}

function boundsOverlap(a: GridBounds, b: GridBounds): boolean {
  return a.maxGx >= b.minGx && a.minGx <= b.maxGx && a.maxGz >= b.minGz && a.minGz <= b.maxGz;
}

/** UVs for a 2:1 iso diamond in an image, ordered (min,min)=top, (max,min)=right, (max,max)=bottom, (min,max)=left. */
function diamondUvs(cx: number, cy: number, halfW: number, halfH: number, width: number, height: number, shrink: number): number[] {
  const corners = [
    [cx, cy - halfH * shrink],
    [cx + halfW * shrink, cy],
    [cx, cy + halfH * shrink],
    [cx - halfW * shrink, cy],
  ];
  return corners.flatMap(([x = 0, y = 0]) => [x / width, 1 - y / height]);
}

/** Two triangles per floor rectangle with diamond UVs (and per-quad vertex colour). */
function pushDiamondQuad(
  out: { positions: number[]; uvs: number[]; colors: number[] },
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  y: number,
  uv: readonly number[],
  color: Color,
): void {
  // Corner order: 0=(x0,z0) 1=(x1,z0) 2=(x1,z1) 3=(x0,z1); triangles 0-3-1, 1-3-2 face +Y.
  const corners: Array<[number, number]> = [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ];
  for (const index of [0, 3, 1, 1, 3, 2]) {
    const [x, z] = corners[index] ?? [0, 0];
    out.positions.push(x, y, z);
    out.uvs.push(uv[index * 2] ?? 0, uv[index * 2 + 1] ?? 0);
    out.colors.push(color.r, color.g, color.b);
  }
}

/** Convex polygon (fan) through 3D points. */
function fanGeometry(points: readonly Vec3[]): BufferGeometry {
  const positions: number[] = [];
  const first = points[0];
  for (let i = 1; first && i < points.length - 1; i += 1) {
    const b = points[i];
    const c = points[i + 1];
    if (!b || !c) continue;
    positions.push(first.x, first.y, first.z, b.x, b.y, b.z, c.x, c.y, c.z);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  return geometry;
}

export class TileMapLayer {
  /** Painter-ordered floor (backdrop pass). */
  readonly floorRoot = new Group();
  /** Back-wall art (wall pass). */
  readonly wallRoot = new Group();

  private readonly groundRoot = new Group();
  private readonly tilesRoot = new Group();
  private readonly shaftRoot = new Group();
  private readonly podRoot = new Group();
  private readonly cableRoot = new Group();
  private readonly gridRoot = new Group();
  private readonly rugHandleRoot = new Group();

  private readonly tilesByChunk = new Map<string, TownTile[]>();
  private previewTiles: ReadonlyMap<string, TownTile> | null = null;
  private bounds: GridBounds = { minGx: 0, minGz: 0, maxGx: 0, maxGz: 0 };
  private tilesSignature = "";
  private podsSignature = "";
  private pods: readonly PodLayout[] = [];
  private podVisuals: PodVisual[] = [];
  private readonly floorChunks = new Map<string, SpatialChunk>();
  private readonly gridChunks = new Map<string, SpatialChunk>();
  private visibleFloorChunks = new Set<string>();
  private visibleGridChunks = new Set<string>();
  private cables: DashedTube[] = [];
  private walls: Array<{ quad: SpriteQuad; side: WallSegmentRef["side"]; slot: number }> = [];
  private wallWindowKey = "";
  private wallStyles: ReadonlyMap<string, string> = new Map();
  private wallsSignature = "";
  private wallsRevision = 0;
  private hoveredWall: WallSegmentRef | null = null;
  private lastCullBounds: GridBounds | null = null;
  private shafts: Array<{ mesh: Mesh; bounds: GridBounds; material: MeshBasicMaterial; phase: number }> = [];
  private hoveredPodId: ProjectId | null = null;
  private movingPodId: ProjectId | null = null;
  private buildRugTarget: BuildRugHandleTarget | null = null;
  private rugHandleSignature = "";
  private rugHandles: RugHandleVisual[] = [];
  private mood: LightingMood = "morning";
  private reduceMotion = false;
  private time = 0;

  constructor(private readonly deps: TileMapLayerDeps) {
    this.floorRoot.name = "campus:floor";
    this.wallRoot.name = "campus:walls";
    this.tilesRoot.name = "campus:floor-chunks";
    this.gridRoot.name = "campus:grid-chunks";
    this.floorRoot.add(this.groundRoot, this.tilesRoot, this.podRoot, this.shaftRoot, this.cableRoot, this.gridRoot, this.rugHandleRoot);
    this.gridRoot.visible = false;
    this.rugHandleRoot.visible = false;
  }

  setTiles(tiles: readonly TownTile[], bounds: GridBounds): boolean {
    const signature = `${bounds.minGx},${bounds.minGz},${bounds.maxGx},${bounds.maxGz}#${tiles.map((t) => `${t.gx},${t.gz},${t.tileKind}`).join("|")}`;
    if (signature === this.tilesSignature) return false;
    this.tilesSignature = signature;
    this.tilesByChunk.clear();
    for (const tile of tiles) {
      const key = chunkKey(tile.gx, tile.gz);
      const bucket = this.tilesByChunk.get(key);
      if (bucket) bucket.push(tile);
      else this.tilesByChunk.set(key, [tile]);
    }
    this.bounds = bounds;
    this.rebuildGround();
    return true;
  }

  /** Apply an immediate local visual tile override map during an active floor-brush drag stroke. */
  setPreviewTiles(overrides: ReadonlyMap<string, TownTile> | null): boolean {
    const changed = new Set<string>();
    for (const [key, oldTile] of this.previewTiles ?? []) {
      if (overrides?.get(key)?.tileKind !== oldTile.tileKind) changed.add(chunkKey(oldTile.gx, oldTile.gz));
    }
    for (const [key, tile] of overrides ?? []) {
      if (this.previewTiles?.get(key)?.tileKind !== tile.tileKind) changed.add(chunkKey(tile.gx, tile.gz));
    }
    if (changed.size === 0) return false;
    // The engine edits the input map in place during a stroke.
    this.previewTiles = overrides?.size ? new Map(overrides) : null;
    for (const key of changed) {
      const previous = this.floorChunks.get(key);
      if (previous) disposeObject3D(previous.group);
      this.floorChunks.delete(key);
      this.visibleFloorChunks.delete(key);
      const tiles = this.tilesByChunk.get(key);
      if (tiles) this.buildFloorChunk(key, tiles);
    }
    return true;
  }

  /** Per-segment back-wall styles; returns whether anything visible changed. */
  setWalls(walls: readonly TownWall[] | undefined): boolean {
    const signature = (walls ?? []).map((w) => `${w.side}:${w.slot}:${w.style}`).sort().join("|");
    if (signature === this.wallsSignature) return false;
    this.wallsSignature = signature;
    this.wallsRevision += 1;
    this.wallStyles = wallStyleMap(walls);
    this.clearWalls();
    this.buildShafts();
    if (this.lastCullBounds) this.syncWallsForBounds(this.lastCullBounds);
    return true;
  }

  /** Back-wall segment under iso world px `(wx, wy)` (Build Mode wall brush). */
  hitTestWall(wx: number, wy: number): WallSegmentRef | null {
    const spec = wallArtFor(this.deps.furniture.tiles, "wall_window", "nw")?.spec;
    if (!spec) return null;
    return wallSegmentAt(wx, wy, this.bounds, this.deps.proj, wallHeightPx(spec, this.deps.proj));
  }

  /** Gold sheen on the wall segment the Build Mode wall brush would restyle. */
  setHoveredWall(target: WallSegmentRef | null): boolean {
    const prev = this.hoveredWall;
    if (prev?.side === target?.side && prev?.slot === target?.slot) return false;
    this.hoveredWall = target;
    this.applyWallHover();
    return true;
  }

  private applyWallHover(): void {
    const target = this.hoveredWall;
    for (const { quad, side, slot } of this.walls) {
      const hovered = target !== null && target.side === side && target.slot === slot;
      quad.setHighlight(hovered ? this.deps.palette.goldHi : null, 0.32);
    }
  }

  setPods(pods: readonly PodLayout[], deskPoint: (objectId: ObjectId) => GridPoint | null): boolean {
    const cablePaths = pods.flatMap((pod) => this.cablePathsFor(pod, deskPoint));
    const signature = [
      ...pods.map((p) => `${p.projectId}:${p.accentColor}:${p.shapeGlyph}:${p.rug.minGx},${p.rug.minGz},${p.rug.maxGx},${p.rug.maxGz}`),
      ...cablePaths.map((c) => c.points.map((p) => `${p.gx.toFixed(2)},${p.gz.toFixed(2)}`).join(";")),
    ].join("|");
    if (signature === this.podsSignature) return false;
    this.podsSignature = signature;
    this.pods = pods;
    this.rebuildPods(cablePaths);
    return true;
  }

  setLightingMood(mood: LightingMood): boolean {
    if (mood === this.mood) return false;
    this.mood = mood;
    this.buildShafts();
    return true;
  }

  setReduceMotion(reduce: boolean): void {
    this.reduceMotion = reduce;
  }

  setBuildMode(enabled: boolean): void {
    this.gridRoot.visible = enabled;
  }

  /** Topmost Project Carpet under a floor point (later pods draw on top). */
  hitTestPodRug(point: GridPoint): ProjectId | null {
    for (let i = this.pods.length - 1; i >= 0; i -= 1) {
      const pod = this.pods[i];
      if (pod && boundsContainTile(pod.rug, point.gx, point.gz)) return pod.projectId;
    }
    return null;
  }

  setHoveredPod(projectId: ProjectId | null): boolean {
    if (projectId === this.hoveredPodId) return false;
    this.hoveredPodId = projectId;
    return this.applyPodHover();
  }

  /** Dim the carpet currently being moved or resized (matches furniture moving opacity). */
  setMovingPod(projectId: ProjectId | null): boolean {
    if (projectId === this.movingPodId) return false;
    this.movingPodId = projectId;
    this.syncRugHandles();
    return this.applyPodHover();
  }

  /** Build Mode: show corner/edge resize grips and highlight trim on the targeted Project Carpet. */
  setBuildRugHandleTarget(target: BuildRugHandleTarget | null): boolean {
    const prev = this.buildRugTarget;
    const sameTarget =
      prev === null && target === null
        ? true
        : prev !== null &&
            target !== null &&
            prev.projectId === target.projectId &&
            prev.activeHandle === target.activeHandle &&
            prev.bounds.minGx === target.bounds.minGx &&
            prev.bounds.minGz === target.bounds.minGz &&
            prev.bounds.maxGx === target.bounds.maxGx &&
            prev.bounds.maxGz === target.bounds.maxGz;
    if (sameTarget) return false;
    this.buildRugTarget = target;
    this.syncRugHandles();
    this.applyPodHover();
    return true;
  }

  /**
   * Clip floor chunks, Build Mode grid chunks, sun shafts, Project Carpets, and back wall segments
   * strictly to `visibleBounds` so rendering effort stays O(viewport) at any room size.
   */
  cullToBounds(visibleBounds: GridBounds): boolean {
    this.lastCullBounds = visibleBounds;
    const minCx = Math.floor(Math.max(visibleBounds.minGx, this.bounds.minGx) / FLOOR_CHUNK_SIZE);
    const maxCx = Math.min(Math.floor(visibleBounds.maxGx / FLOOR_CHUNK_SIZE), Math.ceil(this.bounds.maxGx / FLOOR_CHUNK_SIZE) - 1);
    const minCz = Math.floor(Math.max(visibleBounds.minGz, this.bounds.minGz) / FLOOR_CHUNK_SIZE);
    const maxCz = Math.min(Math.floor(visibleBounds.maxGz / FLOOR_CHUNK_SIZE), Math.ceil(this.bounds.maxGz / FLOOR_CHUNK_SIZE) - 1);

    const floor = new Set<string>();
    const grid = new Set<string>();
    for (let cz = minCz; minCx <= maxCx && cz <= maxCz; cz += 1) {
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        const key = cellKey(cx, cz);
        if (this.floorChunks.has(key)) floor.add(key);
        if (this.gridChunks.has(key)) grid.add(key);
      }
    }
    const floorChanged = this.syncChunks(this.tilesRoot, this.floorChunks, this.visibleFloorChunks, floor);
    const gridChanged = this.syncChunks(this.gridRoot, this.gridChunks, this.visibleGridChunks, grid);
    this.visibleFloorChunks = floor;
    this.visibleGridChunks = grid;
    for (const shaft of this.shafts) {
      shaft.mesh.visible = boundsOverlap(shaft.bounds, visibleBounds);
    }
    for (const pod of this.podVisuals) {
      pod.group.visible = boundsOverlap(pod.bounds, visibleBounds);
    }
    const wallsChanged = this.syncWallsForBounds(visibleBounds);
    return floorChanged || gridChanged || wallsChanged;
  }

  private syncChunks(root: Group, chunks: ReadonlyMap<string, SpatialChunk>, previous: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
    let changed = false;
    for (const key of previous) {
      if (next.has(key)) continue;
      const chunk = chunks.get(key);
      if (!chunk) continue;
      root.remove(chunk.group);
      changed = true;
    }
    for (const key of next) {
      if (previous.has(key)) continue;
      const chunk = chunks.get(key);
      if (!chunk) continue;
      root.add(chunk.group);
      changed = true;
    }
    return changed;
  }

  private get activeTheme(): GuildTheme {
    return this.deps.theme ?? "modern";
  }

  update(dt: number): void {
    if (!this.reduceMotion) this.time += dt;
    const flow = -this.time * CABLE_FLOW_UNITS_PER_S;
    for (const cable of this.cables) cable.setFlow(flow);
    const sun = SUN_BY_THEME[this.activeTheme][this.mood];
    for (const shaft of this.shafts) {
      shaft.material.opacity = sun.opacity * (this.reduceMotion ? 1 : 0.86 + 0.14 * Math.sin(this.time * 0.55 + shaft.phase));
    }
    const hovered = this.podVisuals.find((pod) => pod.projectId === this.hoveredPodId);
    if (hovered) hovered.glow.opacity = 0.14 + (this.reduceMotion ? 0.06 : 0.06 * Math.sin(this.time * 3.2));
  }

  destroy(): void {
    for (const cable of this.cables) cable.dispose();
    this.cables = [];
    this.clearWalls();
    this.disposeChunks();
    disposeObject3D(this.floorRoot);
    disposeObject3D(this.wallRoot);
  }

  // ── Ground ────────────────────────────────────────────────────────────────

  private rebuildGround(): void {
    this.clearGroup(this.groundRoot);
    this.disposeChunks();
    this.clearWalls();
    this.buildSlab();
    this.buildGrid();
    for (const [key, tiles] of this.tilesByChunk) this.buildFloorChunk(key, tiles);
    this.buildShafts();
    if (this.lastCullBounds) this.cullToBounds(this.lastCullBounds);
  }

  private disposeChunks(): void {
    for (const chunks of [this.floorChunks, this.gridChunks]) {
      for (const { group } of chunks.values()) disposeObject3D(group);
      chunks.clear();
    }
    this.visibleFloorChunks.clear();
    this.visibleGridChunks.clear();
  }

  private clearGroup(group: Group): void {
    for (const child of [...group.children]) disposeObject3D(child);
  }

  private clearWalls(): void {
    for (const wall of this.walls) wall.quad.dispose();
    this.walls = [];
    this.wallWindowKey = "";
  }

  /** Iso world px → point on the vertical plane `x = edge` (`"nw"`) or `z = edge` (`"ne"`). */
  private onPlane(side: "nw" | "ne", edge: number): (p: Vec2) => Vec3 {
    return (p) => wallPointAt(side, edge, p.x, p.y, this.deps.proj);
  }

  /** Floating slab: two theme-tinted front faces, gold top edge, groove, ink bottom edge, drop shadow. */
  private buildSlab(): void {
    const { palette, proj } = this.deps;
    const b = this.bounds;
    const L = gridToWorld(b.minGx, b.maxGz, 0, proj);
    const B = gridToWorld(b.maxGx, b.maxGz, 0, proj);
    const R = gridToWorld(b.maxGx, b.minGz, 0, proj);
    const d = ROOM_HEIGHTS.slab * elevPxPerUnit(proj);
    const left = this.onPlane("ne", b.maxGz);
    const right = this.onPlane("nw", b.maxGx);
    const down = (p: Vec2, dy: number): Vec2 => ({ x: p.x, y: p.y + dy });
    const add = (geometry: BufferGeometry, material: MeshBasicMaterial, order: number): void => {
      const mesh = new Mesh(geometry, material);
      mesh.renderOrder = order;
      mesh.raycast = () => undefined;
      this.groundRoot.add(mesh);
    };
    // Soft drop shadow chevron under the floating slab (fan from its lowest point).
    const toShadow = (p: Vec2): Vec3 => levelPointAt(p.x, p.y, -ROOM_HEIGHTS.slab, proj);
    add(
      fanGeometry([down(B, d + 14), down({ x: R.x - 6, y: R.y }, d + 10), down(B, 4), down({ x: L.x + 6, y: L.y }, d + 10)].map(toShadow)),
      floorMaterial({ color: palette.ink, opacity: 0.12 }),
      FLOOR_ORDER.slabShadow,
    );
    // Reversed winding so front slab faces & trim bands face +Z (left) and +X (right) toward the camera.
    add(fanGeometry([L, down(L, d), down(B, d), B].map(left)), floorMaterial({ color: palette.oakDeep }), FLOOR_ORDER.slab);
    add(fanGeometry([B, down(B, d), down(R, d), R].map(right)), floorMaterial({ color: palette.oak }), FLOOR_ORDER.slab);
    const band = (y0: number, y1: number, color: number, opacity: number): void => {
      const material = floorMaterial({ color, opacity });
      add(fanGeometry([down(L, y0), down(L, y1), down(B, y1), down(B, y0)].map(left)), material, FLOOR_ORDER.slabTrim);
      add(fanGeometry([down(B, y0), down(B, y1), down(R, y1), down(R, y0)].map(right)), material.clone(), FLOOR_ORDER.slabTrim);
    };
    band(d * 0.45 - SLAB_GROOVE_PX / 2, d * 0.45 + SLAB_GROOVE_PX / 2, palette.goldDeep, 0.55);
    band(d - SLAB_BOTTOM_LINE_PX, d, palette.ink, 0.45);
    band(0, SLAB_TOP_LINE_PX, palette.goldHi, 0.9);
  }

  private floorSpecFor(tileKind: string): TileSpec | null {
    const tiles = this.deps.furniture.tiles;
    const direct = tiles[tileKind];
    if (direct?.kind === "floor") return direct;
    return tiles.tile_wood ?? Object.values(tiles).find((t) => t.kind === "floor") ?? null;
  }

  private buildFloorChunk(key: string, tiles: readonly TownTile[]): void {
    const { loader } = this.deps;
    const plain = new Color(0xffffff);
    const chunkGroup = new Group();
    chunkGroup.name = `floor-chunk:${key}`;
    const batches = new Map<string, { spec: TileSpec; positions: number[]; uvs: number[]; colors: number[] }>();
    for (const baseTile of tiles) {
      const tile = this.previewTiles?.get(cellKey(baseTile.gx, baseTile.gz)) ?? baseTile;
      const spec = this.floorSpecFor(tile.tileKind);
      if (!spec) continue;
      let batch = batches.get(spec.file);
      if (!batch) {
        batch = { spec, positions: [], uvs: [], colors: [] };
        batches.set(spec.file, batch);
      }
      const { width, height } = loader.textureSize(spec.file);
      const scale = width / Math.max(1, spec.size[0]);
      const cx = spec.anchor.px * spec.size[0] * scale;
      const cy = spec.anchor.py * spec.size[1] * scale;
      const uv = diamondUvs(cx, cy, width / 2, width / 4, width, height, FLOOR_TILE_UV_SHRINK);
      pushDiamondQuad(batch, tile.gx, tile.gz, tile.gx + 1, tile.gz + 1, 0, uv, plain);
    }
    if (batches.size === 0) return;
    for (const batch of batches.values()) {
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", new Float32BufferAttribute(batch.positions, 3));
      geometry.setAttribute("uv", new Float32BufferAttribute(batch.uvs, 2));
      geometry.setAttribute("color", new Float32BufferAttribute(batch.colors, 3));
      const material = artMaterial({
        map: loader.getTexture(batch.spec.file),
        vertexColors: true,
        transparent: true,
        depthTest: false,
        depthWrite: false,
      });
      const mesh = new Mesh(geometry, material);
      mesh.renderOrder = FLOOR_ORDER.tiles;
      mesh.name = `floor:${batch.spec.id}:${key}`;
      mesh.raycast = () => undefined;
      chunkGroup.add(mesh);
    }
    // A brush preview can replace a floor chunk while its corresponding grid chunk is attached.
    if (this.visibleGridChunks.has(key)) {
      this.tilesRoot.add(chunkGroup);
      this.visibleFloorChunks.add(key);
    }
    this.floorChunks.set(key, { group: chunkGroup });
  }

  /**
   * Viewport-windowed back-wall art on the real NW / NE wall planes (2-pass alpha sprites).
   * Quantized to `WALL_WINDOW_STEP` tiles so panning across arbitrarily large rooms never leaks
   * draw calls and never flickers.
   */
  private syncWallsForBounds(visibleBounds: GridBounds): boolean {
    const b = this.bounds;
    const hadWalls = this.walls.length > 0;
    if (b.maxGx <= b.minGx || b.maxGz <= b.minGz) {
      this.clearWalls();
      return hadWalls;
    }
    const quantizeStart = (value: number, min: number): number =>
      Math.max(min, Math.floor((value - WALL_WINDOW_PADDING) / WALL_WINDOW_STEP) * WALL_WINDOW_STEP);
    const quantizeEnd = (value: number, max: number): number =>
      Math.min(max, Math.ceil((value + WALL_WINDOW_PADDING) / WALL_WINDOW_STEP) * WALL_WINDOW_STEP);
    const neStart = quantizeStart(visibleBounds.minGx, b.minGx);
    const neEnd = quantizeEnd(visibleBounds.maxGx, b.maxGx);
    const nwStart = quantizeStart(visibleBounds.minGz, b.minGz);
    const nwEnd = quantizeEnd(visibleBounds.maxGz, b.maxGz);
    // Skip building walls along an edge completely outside the visible viewport margin.
    const neVisible = visibleBounds.minGz <= b.minGz + WALL_WINDOW_PADDING && neEnd > neStart;
    const nwVisible = visibleBounds.minGx <= b.minGx + WALL_WINDOW_PADDING && nwEnd > nwStart;
    const key = `${b.minGx},${b.minGz},${b.maxGx},${b.maxGz}|w${this.wallsRevision}|ne:${neVisible ? `${neStart}..${neEnd}` : "off"}|nw:${nwVisible ? `${nwStart}..${nwEnd}` : "off"}`;
    if (key === this.wallWindowKey) return false;
    this.clearWalls();
    this.wallWindowKey = key;
    const { furniture, loader, proj } = this.deps;
    const spans: ReadonlyArray<{ side: "nw" | "ne"; visible: boolean; start: number; end: number }> = [
      { side: "nw", visible: nwVisible, start: nwStart, end: nwEnd },
      { side: "ne", visible: neVisible, start: neStart, end: neEnd },
    ];
    for (const { side, visible, start, end } of spans) {
      if (!visible || end <= start) continue;
      const artForSlot = (slot: number) => wallArtFor(furniture.tiles, resolveWallStyle(this.wallStyles, side, slot), side);
      for (const sprite of wallSpritesInSpan(artForSlot, side, b, start, end, proj)) {
        const { rect } = sprite;
        const at = (x: number, y: number): Vec3 => wallPointAt(side, sprite.edge, x, y, proj);
        const geometry = quadGeometry(
          [at(rect.x, rect.y), at(rect.x + rect.width, rect.y), at(rect.x + rect.width, rect.y + rect.height), at(rect.x, rect.y + rect.height)],
          srcUv(sprite.src, sprite.artWidth, sprite.artHeight, sprite.mirror),
        );
        const quad = new SpriteQuad(geometry, sprite.file, loader.getTexture(sprite.file), { name: `wall:${side}:${sprite.slot}` });
        quad.cutout.raycast = () => undefined;
        this.wallRoot.add(quad.root);
        this.walls.push({ quad, side, slot: sprite.slot });
      }
    }
    this.applyWallHover();
    return hadWalls || this.walls.length > 0;
  }

  /** Mood sunlight shafts pouring from the NW windows across the floor (additive, viewport-culled). */
  private buildShafts(): void {
    this.clearGroup(this.shaftRoot);
    this.shafts = [];
    const b = this.bounds;
    const sun = SUN_BY_THEME[this.activeTheme][this.mood];
    const texture = this.deps.loader.utilityTexture("sunShaft");
    const maxLength = Math.max(1, b.maxGx - b.minGx - 0.5);
    const length = Math.min(sun.length, maxLength);
    const y = ROOM_HEIGHTS.decal * 0.8;
    let index = 0;
    for (let slot = wallSlotOf(b.minGz); slot * 2 < b.maxGz && index < MAX_SUN_SHAFTS; slot += 1) {
      // Sunlight only pours through window segments, aligned to the same absolute even slots as wallSpritesInSpan.
      if (resolveWallStyle(this.wallStyles, "nw", slot) !== "wall_window") continue;
      const seg = slot * 2;
      const gz0 = Math.max(b.minGz, seg + 0.45);
      const gz1 = Math.min(b.maxGz, seg + 1.55);
      if (gz1 - gz0 <= 0.05) continue;
      const drift = Math.min(sun.drift, b.maxGz - gz1);
      const p0 = { x: b.minGx, y, z: gz0 };
      const p1 = { x: b.minGx, y, z: gz1 };
      const p3 = { x: b.minGx + length, y, z: gz0 + drift };
      const p2 = { x: p3.x, y, z: p3.z + (gz1 - gz0) };
      const material = floorMaterial({ map: texture, color: sun.tint, opacity: sun.opacity, blending: AdditiveBlending });
      const mesh = new Mesh(quadGeometry([p0, p3, p2, p1], { u0: 0, v0: 1, u1: 1, v1: 0 }), material);
      mesh.renderOrder = FLOOR_ORDER.shafts;
      mesh.raycast = () => undefined;
      this.shaftRoot.add(mesh);
      this.shafts.push({
        mesh,
        bounds: { minGx: b.minGx, maxGx: p3.x, minGz: gz0, maxGz: p2.z },
        material,
        phase: index * 1.7,
      });
      index += 1;
    }
  }

  /** Spatial-chunked Build Mode grid lines: never truncates on expanded rooms and culls off-screen chunks. */
  private buildGrid(): void {
    const { palette } = this.deps;
    const occupied = new Set<string>();
    for (const tiles of this.tilesByChunk.values()) {
      for (const { gx, gz } of tiles) occupied.add(cellKey(gx, gz));
    }
    const y = ROOM_HEIGHTS.decal * 0.5;
    for (const [key, tiles] of this.tilesByChunk) {
      const positions: number[] = [];
      for (const { gx, gz } of tiles) {
        // North and west belong to this tile. An adjacent tile owns any shared south or east edge.
        positions.push(gx, y, gz, gx + 1, y, gz, gx, y, gz, gx, y, gz + 1);
        if (!occupied.has(cellKey(gx, gz + 1))) positions.push(gx, y, gz + 1, gx + 1, y, gz + 1);
        if (!occupied.has(cellKey(gx + 1, gz))) positions.push(gx + 1, y, gz, gx + 1, y, gz + 1);
      }
      const chunkGroup = new Group();
      chunkGroup.name = `grid-chunk:${key}`;
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
      const lines = new LineSegments(
        geometry,
        new LineBasicMaterial({ color: palette.goldHi, transparent: true, opacity: 0.5, depthTest: false, depthWrite: false, toneMapped: false }),
      );
      lines.renderOrder = FLOOR_ORDER.grid;
      lines.raycast = () => undefined;
      chunkGroup.add(lines);
      this.gridChunks.set(key, { group: chunkGroup });
    }
  }

  // ── Pods ──────────────────────────────────────────────────────────────────

  private cablePathsFor(pod: PodLayout, deskPoint: (objectId: ObjectId) => GridPoint | null): Array<{ points: GridPoint[]; color: number }> {
    const points = pod.deskChain.map(deskPoint).filter((p): p is GridPoint => p !== null);
    const paths: Array<{ points: GridPoint[]; color: number }> = [];
    for (let i = 0; i < points.length - 1; i += 1) {
      const a = points[i];
      const c = points[i + 1];
      if (!a || !c) continue;
      paths.push({ points: [a, { gx: c.gx, gz: a.gz }, c], color: pod.accentColor });
    }
    return paths;
  }

  private rebuildPods(cablePaths: ReadonlyArray<{ points: GridPoint[]; color: number }>): void {
    const { palette, loader, furniture } = this.deps;
    this.clearGroup(this.podRoot);
    this.clearGroup(this.cableRoot);
    for (const cable of this.cables) cable.dispose();
    this.cables = [];
    this.podVisuals = [];
    const rugSpec = rugTileSpec(furniture);
    const rugTexture = rugSpec ? loader.getTexture(rugSpec.file) : null;
    const rugNatural = draftRugFootprint(furniture);
    this.pods.forEach((pod, index) => {
      const group = new Group();
      group.name = `pod:${pod.projectId}`;
      // Later pods paint over earlier ones (matches `hitTestPodRug`).
      const order = (base: number): number => base + index * 0.001;
      // Carpet: the pack's diamond rug art draped onto the floor rectangle, border kept at its printed size.
      const rugGeometry = new BufferGeometry();
      const quad = rugSliceGeometry(pod.rug, RUG_Y, rugNatural);
      rugGeometry.setAttribute("position", new Float32BufferAttribute(quad.positions, 3));
      rugGeometry.setAttribute("uv", new Float32BufferAttribute(quad.uvs, 2));
      const rugMat = artMaterial({
        color: mixColor(0xffffff, pod.accentColor, 0.28),
        map: rugTexture,
        transparent: true,
        depthTest: false,
        depthWrite: false,
      });
      const rug = new Mesh(rugGeometry, rugMat);
      rug.renderOrder = order(FLOOR_ORDER.rug);
      group.add(rug);
      // Hover glow + high-contrast theme highlight trim.
      const glow = floorMaterial({ color: palette.highlight, opacity: 0 });
      const glowMesh = new Mesh(floorRectGeometry(pod.rug, RUG_Y), glow);
      glowMesh.visible = false;
      glowMesh.renderOrder = order(FLOOR_ORDER.rugGlow);
      const trimMesh = new Mesh(floorRectOutlineGeometry(pod.rug, 0.08, RUG_Y), floorMaterial({ color: palette.highlight, opacity: 0.95 }));
      trimMesh.visible = false;
      trimMesh.renderOrder = order(FLOOR_ORDER.rugTrim);
      group.add(glowMesh, trimMesh);
      group.add(this.buildMedallion(pod, RUG_Y, order(FLOOR_ORDER.medallion)));
      group.traverse((node) => {
        node.raycast = () => undefined;
      });
      this.podRoot.add(group);
      this.podVisuals.push({ projectId: pod.projectId, bounds: pod.rug, group, rugMat, glow, glowMesh, trimMesh });
    });
    for (const path of cablePaths) {
      const cable = new DashedTube({
        radius: 0.028,
        color: mixColor(path.color, palette.goldHi, 0.45),
        opacity: 0.95,
        dashTexture: loader.utilityTexture("dash"),
        dashLength: 0.16,
        core: { color: palette.oakDeep, opacity: 1, radiusScale: 0.8 },
        halo: { color: path.color, opacity: 0.18, radiusScale: 2.6 },
        renderOrder: FLOOR_ORDER.cable,
        depthTest: false,
      });
      cable.setPath(path.points.map((p) => ({ x: p.gx, y: RUG_Y + 0.03, z: p.gz })));
      this.cableRoot.add(cable.root);
      this.cables.push(cable);
      for (const end of [path.points[0], path.points[path.points.length - 1]]) {
        if (!end) continue;
        const stud = new Mesh(new CircleGeometry(0.06, 18), floorMaterial({ color: palette.goldHi }));
        stud.rotation.x = -Math.PI / 2;
        stud.position.set(end.gx, RUG_Y + 0.031, end.gz);
        stud.renderOrder = FLOOR_ORDER.cable + 0.5;
        stud.raycast = () => undefined;
        this.cableRoot.add(stud);
      }
    }
    this.applyPodHover();
  }

  /** Parchment disc with a gold rim and the Pod's raised shape glyph, at the carpet's front corner. */
  private buildMedallion(pod: PodLayout, y: number, order: number): Group {
    const { palette } = this.deps;
    const group = new Group();
    group.position.set(pod.rug.maxGx - 0.6, y, pod.rug.maxGz - 0.6);
    const disc = new Mesh(new CylinderGeometry(0.22, 0.24, 0.035, 28), floorMaterial({ color: palette.parchmentElevated }));
    disc.position.y = 0.0175;
    disc.renderOrder = order;
    const rim = new Mesh(new TorusGeometry(0.225, 0.018, 8, 32), floorMaterial({ color: palette.gold }));
    rim.rotation.x = Math.PI / 2;
    rim.position.y = 0.035;
    rim.renderOrder = order + 0.0001;
    group.add(disc, rim);
    const shape = parseShapeGlyph(pod.shapeGlyph) ?? "circle";
    const makeGlyph = (r: number, color: number, lift: number, renderOrder: number): Mesh => {
      const pts = shapeGlyphPolygon(shape, r);
      let geometry: BufferGeometry;
      if (pts) {
        const s = new Shape();
        pts.forEach((p, i) => (i === 0 ? s.moveTo(p.x, -p.y) : s.lineTo(p.x, -p.y)));
        s.closePath();
        geometry = new ShapeGeometry(s);
      } else {
        geometry = new CircleGeometry(r, 24);
      }
      const mesh = new Mesh(geometry, floorMaterial({ color }));
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.y = 0.036 + lift;
      mesh.renderOrder = renderOrder;
      return mesh;
    };
    group.add(makeGlyph(0.13, palette.ink, 0, order + 0.0002), makeGlyph(0.105, pod.accentColor, 0.002, order + 0.0003));
    return group;
  }

  private syncRugHandles(): void {
    const target = this.buildRugTarget;
    if (!target || target.projectId === this.movingPodId) {
      this.rugHandleRoot.visible = false;
      return;
    }
    const { palette } = this.deps;
    const sig = `${target.projectId}:${target.bounds.minGx},${target.bounds.minGz},${target.bounds.maxGx},${target.bounds.maxGz}`;
    if (sig !== this.rugHandleSignature) {
      this.rugHandleSignature = sig;
      this.clearGroup(this.rugHandleRoot);
      this.rugHandles = [];
      const handleY = RUG_Y + 0.015;
      for (const h of rugResizeHandles(target.bounds)) {
        const outerHalf = h.corner ? 0.16 : 0.12;
        const innerHalf = h.corner ? 0.1 : 0.07;
        const outerMat = floorMaterial({ color: palette.highlight, opacity: 0.95 });
        const innerMat = floorMaterial({ color: palette.parchmentElevated, opacity: 0.98 });
        const outer = new Mesh(
          floorRectGeometry({ minGx: -outerHalf, minGz: -outerHalf, maxGx: outerHalf, maxGz: outerHalf }, handleY),
          outerMat,
        );
        const inner = new Mesh(
          floorRectGeometry({ minGx: -innerHalf, minGz: -innerHalf, maxGx: innerHalf, maxGz: innerHalf }, handleY + 0.002),
          innerMat,
        );
        outer.position.set(h.gx, 0, h.gz);
        inner.position.set(h.gx, 0, h.gz);
        outer.renderOrder = FLOOR_ORDER.grid + 1;
        inner.renderOrder = FLOOR_ORDER.grid + 1.5;
        outer.raycast = () => undefined;
        inner.raycast = () => undefined;
        this.rugHandleRoot.add(outer, inner);
        this.rugHandles.push({ id: h.id, outer, inner, outerMat, innerMat });
      }
    }
    for (const visual of this.rugHandles) {
      const active = visual.id === target.activeHandle;
      const scale = active ? 1.32 : 1;
      visual.outer.scale.set(scale, 1, scale);
      visual.inner.scale.set(scale, 1, scale);
      visual.innerMat.color.setHex(active ? palette.highlight : palette.parchmentElevated);
      visual.outerMat.color.setHex(active ? palette.parchmentElevated : palette.highlight);
    }
    this.rugHandleRoot.visible = true;
  }

  private applyPodHover(): boolean {
    let changed = false;
    const buildHighlightPodId =
      this.buildRugTarget && this.buildRugTarget.projectId !== this.movingPodId
        ? this.buildRugTarget.projectId
        : null;
    for (const visual of this.podVisuals) {
      const moving = visual.projectId === this.movingPodId;
      const nextOpacity = moving ? 0.35 : 1;
      if (visual.rugMat.opacity !== nextOpacity) {
        visual.rugMat.opacity = nextOpacity;
        changed = true;
      }
      const hovered = !moving && (visual.projectId === this.hoveredPodId || visual.projectId === buildHighlightPodId);
      const nextY = hovered ? 0.012 : 0;
      if (visual.group.position.y !== nextY || visual.trimMesh.visible !== hovered) {
        changed = true;
      }
      visual.trimMesh.visible = hovered;
      visual.glowMesh.visible = hovered;
      visual.glow.opacity = hovered ? 0.14 : 0;
      visual.group.position.y = nextY;
    }
    return changed;
  }
}

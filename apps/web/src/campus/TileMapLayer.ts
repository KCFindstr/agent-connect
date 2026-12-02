/**
 * The PCR-style 2.5D Guildhouse room, composed in real 3D space:
 *
 * - `floorRoot` (painter-ordered backdrop pass on `y = 0`, no depth interaction): the beveled slab
 *   tinted from the active theme's `CampusPalette`, crisp floor tiles (the pack's 2:1 tile art
 *   un-projected onto the floor through its diamond UVs), Project Carpets (`rug_pod.webp`) with glyph
 *   medallions and a golden hover trim, mood sunlight shafts, flowing cable bridges and the Build Mode
 *   snap grid.
 * - `wallRoot` (wall pass): the active pack's hand-drawn back-wall art (`wall_window` along NW
 *   `gx = minGx`, `wall_wood` along NE `gz = minGz`) mapped with exact affine UVs onto the real wall
 *   planes and drawn with the 2-pass alpha pair. The wall pass renders before every interior sprite
 *   and its depth is cleared afterwards, so the walls sit strictly behind all furniture and
 *   characters: no clipping and no z-fighting near the back edges.
 */
import type { ObjectId, ProjectId, TownTile } from "@acr/shared-types";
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
import { rugTileSpec } from "./furnitureGeometry";
import { shapeGlyphPolygon } from "./graphicsUtils";
import { boundsContainTile, cellKey, gridToWorld, type IsoProjection } from "./IsoMath";
import type { CampusPalette } from "./palette";
import { mixColor } from "./palette";
import type { PodLayout } from "./sceneModel";
import { MAX_WALL_SPAN_TILES, srcUv, wallSpecFor, wallSprites } from "./spritePlanes";
import type { FurnitureManifest, GridBounds, GridPoint, GuildTheme, LightingMood, TileSpec, Vec2, Vec3 } from "./types";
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
/** Hard render budgets so sparse or distant room coordinates never stall the GPU (P1 #1 / P2 #1). */
const MAX_FLOOR_TILES = 4096;
const MAX_GRID_EDGES = 4096;
const MAX_SUN_SHAFTS = 32;
/** Slab trim lines (iso px): gold top edge, groove at 45 % depth, ink bottom edge. */
const SLAB_TOP_LINE_PX = 2.5;
const SLAB_GROOVE_PX = 1.5;
const SLAB_BOTTOM_LINE_PX = 2;

const FALLBACK_ACCENT_TILE_SPEC: TileSpec = Object.freeze({
  id: "tile_accent",
  name: "tile_accent",
  kind: "floor",
  side: null,
  file: "tiles/tile_accent.webp",
  size: [416, 222] as const,
  footprint: { w: 1, h: 1 },
  anchor: { px: 0.5, py: 0.48 },
  verticalStrips: [],
});

interface PodVisual {
  projectId: ProjectId;
  group: Group;
  glow: MeshBasicMaterial;
  glowMesh: Mesh;
  trimMesh: Mesh;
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

  private tiles: readonly TownTile[] = [];
  private previewTiles: ReadonlyMap<string, TownTile> | null = null;
  private previewSignature = "";
  private bounds: GridBounds = { minGx: 0, minGz: 0, maxGx: 0, maxGz: 0 };
  private tilesSignature = "";
  private podsSignature = "";
  private pods: readonly PodLayout[] = [];
  private podVisuals: PodVisual[] = [];
  private cables: DashedTube[] = [];
  private walls: SpriteQuad[] = [];
  private shafts: Array<{ material: MeshBasicMaterial; phase: number }> = [];
  private hoveredPodId: ProjectId | null = null;
  private mood: LightingMood = "morning";
  private reduceMotion = false;
  private time = 0;

  constructor(private readonly deps: TileMapLayerDeps) {
    this.floorRoot.name = "campus:floor";
    this.wallRoot.name = "campus:walls";
    this.floorRoot.add(this.groundRoot, this.tilesRoot, this.podRoot, this.shaftRoot, this.cableRoot, this.gridRoot);
    this.gridRoot.visible = false;
  }

  setTiles(tiles: readonly TownTile[], bounds: GridBounds): void {
    const signature = `${bounds.minGx},${bounds.minGz},${bounds.maxGx},${bounds.maxGz}#${tiles.map((t) => `${t.gx},${t.gz},${t.tileKind}`).join("|")}`;
    if (signature === this.tilesSignature) return;
    this.tilesSignature = signature;
    this.tiles = tiles;
    this.bounds = bounds;
    this.rebuildGround();
  }

  /** Apply an immediate local visual tile override map during an active floor-brush drag stroke. */
  setPreviewTiles(overrides: ReadonlyMap<string, TownTile> | null): void {
    const hasOverrides = overrides !== null && overrides.size > 0;
    const signature = hasOverrides
      ? Array.from(overrides.values())
          .map((t) => `${t.gx},${t.gz},${t.tileKind}`)
          .sort()
          .join("|")
      : "";
    if (signature === this.previewSignature) return;
    this.previewSignature = signature;
    this.previewTiles = hasOverrides ? new Map(overrides) : null;
    this.rebuildFloorTiles();
  }

  setPods(pods: readonly PodLayout[], deskPoint: (objectId: ObjectId) => GridPoint | null): void {
    const cablePaths = pods.flatMap((pod) => this.cablePathsFor(pod, deskPoint));
    const signature = [
      ...pods.map((p) => `${p.projectId}:${p.accentColor}:${p.shapeGlyph}:${p.rug.minGx},${p.rug.minGz},${p.rug.maxGx},${p.rug.maxGz}`),
      ...cablePaths.map((c) => c.points.map((p) => `${p.gx.toFixed(2)},${p.gz.toFixed(2)}`).join(";")),
    ].join("|");
    if (signature === this.podsSignature) return;
    this.podsSignature = signature;
    this.pods = pods;
    this.rebuildPods(cablePaths);
  }

  setLightingMood(mood: LightingMood): void {
    if (mood === this.mood) return;
    this.mood = mood;
    this.buildShafts();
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

  setHoveredPod(projectId: ProjectId | null): void {
    if (projectId === this.hoveredPodId) return;
    this.hoveredPodId = projectId;
    this.applyPodHover();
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
    disposeObject3D(this.floorRoot);
    disposeObject3D(this.wallRoot);
  }

  // ── Ground ────────────────────────────────────────────────────────────────

  private rebuildGround(): void {
    for (const group of [this.groundRoot, this.tilesRoot, this.gridRoot]) this.clearGroup(group);
    this.clearWalls();
    this.buildSlab();
    this.buildFloorTiles();
    const b = this.bounds;
    if (b.maxGx - b.minGx <= MAX_WALL_SPAN_TILES && b.maxGz - b.minGz <= MAX_WALL_SPAN_TILES) {
      this.buildWalls();
    }
    this.buildShafts();
    this.buildGrid();
  }

  private rebuildFloorTiles(): void {
    this.clearGroup(this.tilesRoot);
    this.buildFloorTiles();
  }

  private clearGroup(group: Group): void {
    for (const child of [...group.children]) disposeObject3D(child);
  }

  private clearWalls(): void {
    for (const wall of this.walls) wall.dispose();
    this.walls = [];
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
    if (tileKind === "tile_accent") {
      const accent = tiles.tile_accent;
      return accent?.kind === "floor" ? accent : FALLBACK_ACCENT_TILE_SPEC;
    }
    const direct = tiles[tileKind];
    if (direct?.kind === "floor") return direct;
    if (/accent/i.test(tileKind)) {
      const accent = tiles.tile_accent;
      return accent?.kind === "floor" ? accent : FALLBACK_ACCENT_TILE_SPEC;
    }
    const wanted = /stone|terrace|courtyard|court/i.test(tileKind) ? "tile_stone" : "tile_wood";
    return tiles[wanted] ?? tiles.tile_wood ?? Object.values(tiles).find((t) => t.kind === "floor") ?? null;
  }

  private buildFloorTiles(): void {
    const { loader } = this.deps;
    const batches = new Map<string, { spec: TileSpec; positions: number[]; uvs: number[]; colors: number[] }>();
    const plain = new Color(0xffffff);
    for (const baseTile of this.tiles.slice(0, MAX_FLOOR_TILES)) {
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
      mesh.name = `floor:${batch.spec.id}`;
      mesh.raycast = () => undefined;
      this.tilesRoot.add(mesh);
    }
  }

  /** The pack's 2D back-wall art on the real NW / NE wall planes (2-pass alpha sprites). */
  private buildWalls(): void {
    const { furniture, loader, proj } = this.deps;
    for (const side of ["nw", "ne"] as const) {
      const spec = wallSpecFor(furniture.tiles, side);
      if (!spec) continue;
      const texture = loader.getTexture(spec.file);
      for (const sprite of wallSprites(spec, side, this.bounds, proj)) {
        const { rect } = sprite;
        const at = (x: number, y: number): Vec3 => wallPointAt(side, sprite.edge, x, y, proj);
        const geometry = quadGeometry(
          [at(rect.x, rect.y), at(rect.x + rect.width, rect.y), at(rect.x + rect.width, rect.y + rect.height), at(rect.x, rect.y + rect.height)],
          srcUv(sprite.src, sprite.artWidth, sprite.artHeight, 1),
        );
        const quad = new SpriteQuad(geometry, spec.file, texture, { name: `wall:${side}` });
        quad.cutout.raycast = () => undefined;
        this.wallRoot.add(quad.root);
        this.walls.push(quad);
      }
    }
  }

  /** Mood sunlight shafts pouring from the NW windows across the floor (additive). */
  private buildShafts(): void {
    this.clearGroup(this.shaftRoot);
    this.shafts = [];
    const b = this.bounds;
    if (b.maxGx - b.minGx > MAX_WALL_SPAN_TILES || b.maxGz - b.minGz > MAX_WALL_SPAN_TILES) return;
    const sun = SUN_BY_THEME[this.activeTheme][this.mood];
    const texture = this.deps.loader.utilityTexture("sunShaft");
    const maxLength = Math.max(1, b.maxGx - b.minGx - 0.5);
    const length = Math.min(sun.length, maxLength);
    const y = ROOM_HEIGHTS.decal * 0.8;
    let index = 0;
    for (let seg = b.minGz; seg + 1 <= b.maxGz && index < MAX_SUN_SHAFTS; seg += 2) {
      const gz0 = seg + 0.45;
      const gz1 = Math.min(b.maxGz, seg + 1.55);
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
      this.shafts.push({ material, phase: index * 1.7 });
      index += 1;
    }
  }

  /** Deduplicated tile grid edges capped at `MAX_GRID_EDGES` so Build Mode stays light on large maps (P2 #1). */
  private buildGrid(): void {
    const { palette } = this.deps;
    const seen = new Set<string>();
    const positions: number[] = [];
    const y = ROOM_HEIGHTS.decal * 0.5;
    const emitEdge = (ax: number, az: number, bx: number, bz: number): boolean => {
      const key = ax < bx || (ax === bx && az < bz) ? `${ax},${az}|${bx},${bz}` : `${bx},${bz}|${ax},${az}`;
      if (seen.has(key)) return true;
      if (seen.size >= MAX_GRID_EDGES) return false;
      seen.add(key);
      positions.push(ax, y, az, bx, y, bz);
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
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
    const lines = new LineSegments(
      geometry,
      new LineBasicMaterial({ color: palette.goldHi, transparent: true, opacity: 0.5, depthTest: false, depthWrite: false, toneMapped: false }),
    );
    lines.renderOrder = FLOOR_ORDER.grid;
    lines.raycast = () => undefined;
    this.gridRoot.add(lines);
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
    this.pods.forEach((pod, index) => {
      const group = new Group();
      group.name = `pod:${pod.projectId}`;
      // Later pods paint over earlier ones (matches `hitTestPodRug`).
      const order = (base: number): number => base + index * 0.001;
      // Carpet: the pack's diamond rug art draped onto the floor rectangle.
      const rugGeometry = new BufferGeometry();
      const quad = { positions: [] as number[], uvs: [] as number[], colors: [] as number[] };
      const uv = diamondUvs(0.5, 0.5, 0.5, 0.5, 1, 1, 1);
      pushDiamondQuad(quad, pod.rug.minGx, pod.rug.minGz, pod.rug.maxGx, pod.rug.maxGz, RUG_Y, uv, new Color(0xffffff));
      rugGeometry.setAttribute("position", new Float32BufferAttribute(quad.positions, 3));
      rugGeometry.setAttribute("uv", new Float32BufferAttribute(quad.uvs, 2));
      const rug = new Mesh(
        rugGeometry,
        artMaterial({
          color: mixColor(0xffffff, pod.accentColor, 0.28),
          map: rugTexture,
          transparent: true,
          depthTest: false,
          depthWrite: false,
        }),
      );
      rug.renderOrder = order(FLOOR_ORDER.rug);
      group.add(rug);
      // Hover glow + antique-gold trim.
      const glow = floorMaterial({ color: palette.amberHi, opacity: 0 });
      const glowMesh = new Mesh(floorRectGeometry(pod.rug, RUG_Y), glow);
      glowMesh.visible = false;
      glowMesh.renderOrder = order(FLOOR_ORDER.rugGlow);
      const trimMesh = new Mesh(floorRectOutlineGeometry(pod.rug, 0.07, RUG_Y), floorMaterial({ color: palette.gold, opacity: 0.95 }));
      trimMesh.visible = false;
      trimMesh.renderOrder = order(FLOOR_ORDER.rugTrim);
      group.add(glowMesh, trimMesh);
      group.add(this.buildMedallion(pod, RUG_Y, order(FLOOR_ORDER.medallion)));
      group.traverse((node) => {
        node.raycast = () => undefined;
      });
      this.podRoot.add(group);
      this.podVisuals.push({ projectId: pod.projectId, group, glow, glowMesh, trimMesh });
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

  private applyPodHover(): void {
    for (const visual of this.podVisuals) {
      const hovered = visual.projectId === this.hoveredPodId;
      visual.trimMesh.visible = hovered;
      visual.glowMesh.visible = hovered;
      visual.glow.opacity = hovered ? 0.16 : 0;
      visual.group.position.y = hovered ? 0.012 : 0;
    }
  }
}

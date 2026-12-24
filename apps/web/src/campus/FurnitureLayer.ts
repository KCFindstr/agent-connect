/**
 * All `TownObject` stations + per-Pod Guild Tables as crisp hand-drawn 2D art composed in real 3D.
 *
 * Each station draws the grid-locked art of its axial direction (`furniture.json → rotations`,
 * `0=SE, 1=SW, 2=NW, 3=NE`, optional `flipX` for shared views): every `front` vertical strip and the separate
 * chair (`art.back`) is a 2-pass alpha sprite quad standing in the camera-facing vertical plane of its
 * true floor point (`spritePlanes.ts`), so the hardware depth buffer resolves desks, chairs, sitters
 * and passing walkers per pixel with no painter keys. Soft elliptical contact shadows, hover /
 * selection / drag-compatibility footprints live in the painter-ordered decal pass.
 */
import type { AxialRotation, GridCoord, ObjectId, StationKind, TownObject } from "@acr/shared-types";
import { Group, Mesh, type MeshBasicMaterial, type Object3D, type Raycaster } from "three";

import type { AssetPackLoader } from "./AssetPackLoader";
import type { ScreenPoint } from "./CameraController";
import { itemAnchorPoint, resolveItemSpec, type SeatPlacement } from "./furnitureGeometry";
import { boundsOfCells, cellKey, gridToWorld, type IsoProjection } from "./IsoMath";
import type { CampusPalette } from "./palette";
import {
  furnitureSpritePlanes,
  glowAnchorFor,
  layerImagePoint,
  srcUv,
  type GlowHue,
  type SpritePlane,
} from "./spritePlanes";
import type { CampusHitResult, FurnitureItemSpec, FurnitureLayerSpec, FurnitureManifest, GridBounds, GridPoint, Vec3 } from "./types";
import {
  alongCameraDepth,
  CUTOUT_ALPHA_TEST,
  disposeObject3D,
  floorMaterial,
  FLOOR_ORDER,
  floorRectGeometry,
  floorRectOutlineGeometry,
  levelPointAt,
  planePointAt,
  pxPerUnit,
  quadGeometry,
  ROOM_HEIGHTS,
  SpriteQuad,
  tieBreakGround,
  TRANSPARENT_BAND,
} from "./world3d";

export interface FurnitureLayerDeps {
  loader: AssetPackLoader;
  furniture: FurnitureManifest;
  proj: IsoProjection;
  /** Furniture art px → iso world px. */
  artScale: number;
  palette: CampusPalette;
  shadow: { color: number; alpha: number; enabled: boolean };
}

type FurnitureSource = { kind: "object"; objectId: ObjectId };

interface PlacedSprite {
  quad: SpriteQuad;
  plane: SpritePlane;
  /** World corners (top-left, bottom-right) for screen-space occlusion tests. */
  topLeft: Vec3;
  bottomRight: Vec3;
}

interface PlacedFurniture {
  key: string;
  source: FurnitureSource;
  stationKind: StationKind;
  item: FurnitureItemSpec;
  gx: number;
  gz: number;
  rot: number;
  cells: GridCoord[];
  bounds: GridBounds;
  seat: SeatPlacement | null;
  signature: string;
  /** Sprite quads (world pass). */
  group: Group;
  /** Contact shadows (decal pass). */
  decals: Group;
  sprites: PlacedSprite[];
  glows: GlowPoint[];
  highlight: { group: Group; fill: MeshBasicMaterial; edge: MeshBasicMaterial } | null;
  opacity: number;
  /** Front art layer and its mirror (art-anchored effects such as the Coin Mint's window). */
  front: FurnitureLayerSpec | null;
  mirror: 1 | -1;
}

/** Maps points of a placed piece's front art into the 3D room (art-anchored effects). */
export interface FurnitureArtFrame {
  /** Front art file (view-specific anchors). */
  file: string;
  /** Drawn size of the front art in iso world px. */
  widthPx: number;
  heightPx: number;
  /**
   * Scene point of art point `(u, v)` (fractions across and down the art) on a camera-facing plane
   * `aheadTiles` in front of the piece's front edge, so effects draw over its art but behind walkers
   * standing in front of it.
   */
  point: (u: number, v: number, aheadTiles?: number) => Vec3;
  /** Camera depth sum of that plane (sort key). */
  depth: number;
}

export interface GlowPoint {
  position: Vec3;
  /** Glow pool radius (scene units along screen-right). */
  radius: number;
  hue: GlowHue;
}

const HIGHLIGHT_Y = ROOM_HEIGHTS.decal * 2.2;
/** Minimum art alpha under the pointer for a sprite pixel to count as a hit. */
const HIT_ALPHA = 0.3;

export class FurnitureLayer {
  /** Raycast-able sprite quads (world pass). */
  readonly root = new Group();
  /** Floor-level contact shadows + footprints (decal pass), never raycast. */
  readonly decalRoot = new Group();
  private readonly placed = new Map<string, PlacedFurniture>();
  private readonly cellOwners = new Map<string, string>();
  private readonly pickOwners = new Map<Object3D, { key: string; file: string }>();
  private visiblePickables: Object3D[] = [];
  private visiblePickablesDirty = true;
  private matricesDirty = true;
  private hasActiveHighlights = false;
  private hoverKey: string | null = null;
  private selectedObjectId: ObjectId | null = null;
  private movingObjectId: ObjectId | null = null;
  private compatibility: ReadonlyMap<ObjectId, boolean> | null = null;
  private focusIds: ReadonlySet<ObjectId> = new Set();
  private reduceMotion = false;
  private time = 0;

  constructor(private readonly deps: FurnitureLayerDeps) {
    this.root.name = "campus:furniture";
    this.decalRoot.name = "campus:furniture-decals";
  }

  setObjects(objects: readonly TownObject[]): void {
    type Description = ReturnType<FurnitureLayer["describe"]>;
    const next = new Map<string, Description>();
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
    for (const [key, entry] of this.placed) {
      const desc = next.get(key);
      if (!desc || desc.signature !== entry.signature) this.removeEntry(key);
    }
    for (const [key, desc] of next) {
      if (this.placed.has(key)) continue;
      this.placed.set(key, this.build(desc));
    }
    this.cellOwners.clear();
    for (const entry of this.placed.values()) {
      for (const cell of entry.cells) this.cellOwners.set(cellKey(cell.gx, cell.gz), entry.key);
    }
    this.rebuildPickables();
    this.matricesDirty = true;
    this.applyOpacity();
    this.applyFocus();
  }

  /** These objects count as things you can click: the mood wash darkens them less. */
  setFocusObjects(ids: ReadonlySet<ObjectId>): void {
    this.focusIds = ids;
    this.applyFocus();
  }

  setHover(hit: CampusHitResult | null): void {
    const next = hit?.kind === "object" ? hit.objectId : null;
    if (next === this.hoverKey) return;
    this.hoverKey = next;
    this.applyFocus();
  }

  setSelectedObject(objectId: ObjectId | null): void {
    if (objectId === this.selectedObjectId) return;
    this.selectedObjectId = objectId;
    this.applyFocus();
  }

  setMovingObject(objectId: ObjectId | null): void {
    if (this.movingObjectId === objectId) return;
    this.movingObjectId = objectId;
    this.visiblePickablesDirty = true;
    this.applyOpacity();
  }

  /** Map of seatable objectId → compatible, while a character is being dragged (null = idle). */
  setDragCompatibility(map: ReadonlyMap<ObjectId, boolean> | null): void {
    this.compatibility = map;
    this.applyOpacity();
  }

  setReduceMotion(reduce: boolean): void {
    this.reduceMotion = reduce;
  }

  /** Exact seat anchor for a station (feet point, facing, sit lift, seated pose). */
  getSeatAnchor(objectId: ObjectId): SeatPlacement | null {
    return this.placed.get(objectId)?.seat ?? null;
  }

  /** Anchor-tile centre of a placed object (cable endpoints, overlays, airplanes). */
  getObjectCenter(objectId: ObjectId): GridPoint | null {
    const entry = this.placed.get(objectId);
    return entry ? itemAnchorPoint(entry.gx, entry.gz) : null;
  }

  /**
   * Visual top-centre of a placed object in screen space (horizontal centre of its rendered sprites,
   * just above the silhouette's top edge, falling back to the footprint centre for flat floor items).
   */
  getObjectScreenTop(
    objectId: ObjectId,
    project: (x: number, y: number, z: number) => { x: number; y: number; inFront: boolean },
  ): { x: number; y: number } | null {
    const entry = this.placed.get(objectId);
    if (!entry) return null;
    if (entry.sprites.length > 0) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const sprite of entry.sprites) {
        const a = project(sprite.topLeft.x, sprite.topLeft.y, sprite.topLeft.z);
        const b = project(sprite.bottomRight.x, sprite.bottomRight.y, sprite.bottomRight.z);
        if (!a.inFront || !b.inFront) continue;
        minX = Math.min(minX, a.x, b.x);
        maxX = Math.max(maxX, a.x, b.x);
        minY = Math.min(minY, a.y, b.y);
        maxY = Math.max(maxY, a.y, b.y);
      }
      if (Number.isFinite(minX) && Number.isFinite(minY)) {
        // Trim transparent PNG top padding (~6% of sprite height) so the bar hugs the art closely.
        const topY = minY + (maxY - minY) * 0.06;
        return { x: Math.round((minX + maxX) / 2), y: Math.round(topY) };
      }
    }
    const cx = (entry.bounds.minGx + entry.bounds.maxGx) / 2;
    const cz = (entry.bounds.minGz + entry.bounds.maxGz) / 2;
    const p = project(cx, 0, cz);
    return p.inFront ? { x: Math.round(p.x), y: Math.round(p.y) } : null;
  }

  /** Front-art frame of a placed piece (`null` when it is not placed or has no front art). */
  getArtFrame(objectId: ObjectId, defaultAheadTiles = 0.45): FurnitureArtFrame | null {
    const entry = this.placed.get(objectId);
    const front = entry?.front ?? null;
    if (!entry || !front) return null;
    const { proj, artScale } = this.deps;
    const anchor = itemAnchorPoint(entry.gx, entry.gz);
    const base = gridToWorld(anchor.gx, anchor.gz, 0, proj);
    let frontCell = entry.cells[0] ?? { gx: entry.gx, gz: entry.gz };
    for (const cell of entry.cells) if (cell.gx + cell.gz > frontCell.gx + frontCell.gz) frontCell = cell;
    const frontCenter = { gx: frontCell.gx + 0.5, gz: frontCell.gz + 0.5 };
    const mirror = entry.mirror;
    const groundAt = (ahead: number): GridPoint => alongCameraDepth(frontCenter, ahead);
    return {
      file: front.file,
      widthPx: front.width * artScale,
      heightPx: front.height * artScale,
      point: (u, v, aheadTiles = defaultAheadTiles) => {
        const p = layerImagePoint(front, u, v, base, mirror, artScale);
        return planePointAt(groundAt(aheadTiles), p.x, p.y, proj);
      },
      depth: frontCenter.gx + frontCenter.gz + defaultAheadTiles * Math.SQRT2,
    };
  }

  /** Placed object (not a Guild Table) whose footprint covers tile `(gx, gz)`. */
  objectAtCell(gx: number, gz: number): ObjectId | null {
    const key = this.cellOwners.get(cellKey(gx, gz));
    const entry = key ? this.placed.get(key) : undefined;
    return entry?.source.kind === "object" ? entry.source.objectId : null;
  }

  /** Station or Guild Table whose footprint covers the floor point (clicks between transparent art). */
  hitTestFootprint(point: GridPoint): CampusHitResult | null {
    const key = this.cellOwners.get(cellKey(Math.floor(point.gx), Math.floor(point.gz)));
    const entry = key ? this.placed.get(key) : undefined;
    if (!entry || this.isMoving(entry)) return null;
    return this.resultOf(entry);
  }

  /**
   * Seatable object whose seat anchor lies nearest to `point` within `radius` tiles, among `allowed`
   * ids (drop targeting: releasing a character beside a chair or easel still seats it). Pass
   * `compatibilityFilter` to restrict matching to only compatible (`true`) or incompatible (`false`)
   * stations.
   */
  nearestSeatWithin(
    point: GridPoint,
    radius: number,
    allowed: ReadonlyMap<ObjectId, boolean>,
    compatibilityFilter?: boolean,
  ): ObjectId | null {
    let best: ObjectId | null = null;
    let bestDist = radius;
    for (const entry of this.placed.values()) {
      if (entry.source.kind !== "object" || !entry.seat || !allowed.has(entry.source.objectId)) continue;
      if (compatibilityFilter !== undefined && allowed.get(entry.source.objectId) !== compatibilityFilter) continue;
      const d = Math.hypot(entry.seat.point.gx - point.gx, entry.seat.point.gz - point.gz);
      if (d <= bestDist) {
        bestDist = d;
        best = entry.source.objectId;
      }
    }
    return best;
  }

  /**
   * Nearest station sprite under the ray, pixel-accurate with exact 3D camera distance: the ray
   * meets the camera-facing sprite planes nearest-first and only opaque art counts.
   * When `opaqueOnly` is true (used for overlay occlusion checks), faded/translucent stations whose
   * cutout mesh is hidden are skipped and texels must clear `CUTOUT_ALPHA_TEST`.
   */
  hitTestRayWithDepth(
    raycaster: Raycaster,
    options?: { opaqueOnly?: boolean },
  ): { hit: CampusHitResult; distance: number } | null {
    const opaqueOnly = options?.opaqueOnly ?? false;
    const minAlpha = opaqueOnly ? CUTOUT_ALPHA_TEST : HIT_ALPHA;
    if (this.matricesDirty) {
      this.root.updateMatrixWorld(true);
      this.matricesDirty = false;
    }
    if (this.visiblePickablesDirty) {
      this.rebuildVisiblePickables();
    }
    if (this.visiblePickables.length === 0) return null;
    const hits = raycaster.intersectObjects(this.visiblePickables, false);
    for (const hit of hits) {
      if (opaqueOnly && !hit.object.visible) continue;
      const owner = this.pickOwners.get(hit.object);
      const entry = owner ? this.placed.get(owner.key) : undefined;
      if (!owner || !entry || !entry.group.visible || this.isMoving(entry)) continue;
      if (opaqueOnly && entry.opacity < 0.999) continue;
      if (hit.uv && this.deps.loader.alphaAt(owner.file, hit.uv.x, hit.uv.y) < minAlpha) continue;
      return { hit: this.resultOf(entry), distance: hit.distance };
    }
    return null;
  }

  /** Nearest opaque station sprite under the ray (pixel-accurate). */
  hitTestRay(raycaster: Raycaster): CampusHitResult | null {
    return this.hitTestRayWithDepth(raycaster)?.hit ?? null;
  }

  glowPoints(): GlowPoint[] {
    const points: GlowPoint[] = [];
    for (const entry of this.placed.values()) points.push(...entry.glows);
    return points;
  }

  /** True when the canvas-local rect overlaps any station sprite's projected silhouette core. */
  intersectsScreenRect(x0: number, y0: number, x1: number, y1: number, project: (x: number, y: number, z: number) => ScreenPoint): boolean {
    for (const entry of this.placed.values()) {
      if (!entry.group.visible) continue;
      for (const sprite of entry.sprites) {
        const a = project(sprite.topLeft.x, sprite.topLeft.y, sprite.topLeft.z);
        const b = project(sprite.bottomRight.x, sprite.bottomRight.y, sprite.bottomRight.z);
        const sx0 = Math.min(a.x, b.x);
        const sx1 = Math.max(a.x, b.x);
        const sy0 = Math.min(a.y, b.y);
        const sy1 = Math.max(a.y, b.y);
        // Shrink to the art's silhouette core (quads include transparent margins).
        const insetX = (sx1 - sx0) * 0.08;
        const insetY = (sy1 - sy0) * 0.06;
        if (x1 >= sx0 + insetX && x0 <= sx1 - insetX && y1 >= sy0 + insetY && y0 <= sy1) return true;
      }
    }
    return false;
  }

  /** Hide off-screen furniture sprites & decals outside `visibleBounds` (padded for tall art). */
  cullToBounds(visibleBounds: GridBounds): { visible: number; total: number } {
    let visible = 0;
    for (const entry of this.placed.values()) {
      const b = entry.bounds;
      const onScreen =
        b.maxGx >= visibleBounds.minGx &&
        b.minGx <= visibleBounds.maxGx &&
        b.maxGz >= visibleBounds.minGz &&
        b.minGz <= visibleBounds.maxGz;
      if (entry.group.visible !== onScreen) {
        entry.group.visible = onScreen;
        this.visiblePickablesDirty = true;
      }
      entry.decals.visible = onScreen;
      if (onScreen) visible += 1;
    }
    return { visible, total: this.placed.size };
  }

  update(dt: number): void {
    if (!this.reduceMotion) this.time += dt;
    this.drawHighlights();
  }

  destroy(): void {
    for (const key of [...this.placed.keys()]) this.removeEntry(key);
    this.visiblePickables = [];
    this.visiblePickablesDirty = true;
    this.matricesDirty = true;
    this.hasActiveHighlights = false;
    this.pickOwners.clear();
    this.root.removeFromParent();
    this.decalRoot.removeFromParent();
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
  ): { key: string; source: FurnitureSource; stationKind: StationKind; item: FurnitureItemSpec; gx: number; gz: number; rot: number; signature: string } {
    return { key, source, stationKind, item, gx, gz, rot, signature: `${item.id}:${gx}:${gz}:${rot}:${stationKind}` };
  }

  private build(desc: ReturnType<FurnitureLayer["describe"]>): PlacedFurniture {
    const { loader, proj, artScale } = this.deps;
    const layout = furnitureSpritePlanes(desc.item, { gx: desc.gx, gz: desc.gz, rot: desc.rot, kind: desc.stationKind }, artScale, proj);
    const group = new Group();
    group.name = `furniture:${desc.key}`;
    const decals = new Group();
    const sprites: PlacedSprite[] = [];
    layout.planes.forEach((plane, index) => {
      const { rect } = plane;
      const tieKey = `${desc.key}:${plane.role}:${index}`;
      const resolvedGround = tieBreakGround(plane.ground, tieKey);
      const tl = planePointAt(resolvedGround, rect.x, rect.y, proj);
      const tr = planePointAt(resolvedGround, rect.x + rect.width, rect.y, proj);
      const br = planePointAt(resolvedGround, rect.x + rect.width, rect.y + rect.height, proj);
      const bl = planePointAt(resolvedGround, rect.x, rect.y + rect.height, proj);
      const quad = new SpriteQuad(quadGeometry([tl, tr, br, bl], srcUv(plane.src, plane.artWidth, plane.artHeight, plane.mirror)), plane.file, loader.getTexture(plane.file), {
        name: `${plane.role}:${desc.key}`,
        sortKey: { band: TRANSPARENT_BAND.worldSprites, depth: resolvedGround.gx + resolvedGround.gz, tie: index },
      });
      group.add(quad.root);
      sprites.push({ quad, plane: { ...plane, ground: resolvedGround }, topLeft: tl, bottomRight: br });
    });
    const footprintBounds = boundsOfCells(layout.cells) ?? { minGx: desc.gx, maxGx: desc.gx + 1, minGz: desc.gz, maxGz: desc.gz + 1 };
    const entry: PlacedFurniture = {
      ...desc,
      cells: layout.cells,
      bounds: footprintBounds,
      seat: layout.seat,
      group,
      decals,
      sprites,
      glows: [],
      highlight: null,
      opacity: 1,
      front: layout.art.front,
      mirror: layout.art.mirror,
    };
    entry.glows = this.glowsFor(entry, layout.art.front, layout.art.mirror);
    this.addContactShadows(entry);
    this.root.add(group);
    this.decalRoot.add(decals);
    return entry;
  }

  /** Lamps / lanterns / screens baked into the art (`GLOW_ANCHORS`), on the anchor's depth plane. */
  private glowsFor(entry: PlacedFurniture, front: FurnitureLayerSpec | null, mirror: 1 | -1): GlowPoint[] {
    const { proj, artScale, furniture } = this.deps;
    if (!front) return [];
    const glow = glowAnchorFor(furniture.packId, front.file);
    if (!glow) return [];
    const anchor = itemAnchorPoint(entry.gx, entry.gz);
    const base = gridToWorld(anchor.gx, anchor.gz, 0, proj);
    const p = layerImagePoint(front, glow.u, glow.v, base, mirror, artScale);
    return [{ position: planePointAt(anchor, p.x, p.y, proj), radius: glow.radiusPx / pxPerUnit(proj), hue: glow.hue }];
  }

  /** Soft elliptical contact shadows on the floor (station body + chair), exactly the 2D ellipses. */
  private addContactShadows(entry: PlacedFurniture): void {
    const { shadow, loader, proj } = this.deps;
    if (!shadow.enabled) return;
    const anchor =
      !entry.seat && entry.cells.length > 1
        ? {
            gx: entry.cells.reduce((sum, cell) => sum + cell.gx + 0.5, 0) / entry.cells.length,
            gz: entry.cells.reduce((sum, cell) => sum + cell.gz + 0.5, 0) / entry.cells.length,
          }
        : itemAnchorPoint(entry.gx, entry.gz);
    const base = gridToWorld(anchor.gx, anchor.gz, 0, proj);
    const { rx, ry, offsetY } = entry.item.shadow;
    const blob = (cx: number, cy: number, ex: number, ey: number, alpha: number): void => {
      const y = ROOM_HEIGHTS.decal * 0.6;
      const geometry = quadGeometry(
        [levelPointAt(cx - ex, cy - ey, y, proj), levelPointAt(cx + ex, cy - ey, y, proj), levelPointAt(cx + ex, cy + ey, y, proj), levelPointAt(cx - ex, cy + ey, y, proj)],
        { u0: 0, v0: 1, u1: 1, v1: 0 },
      );
      const mesh = new Mesh(geometry, floorMaterial({ color: shadow.color, map: loader.utilityTexture("blobShadow"), opacity: Math.min(0.6, alpha) }));
      mesh.renderOrder = FLOOR_ORDER.furnitureShadow;
      mesh.raycast = () => undefined;
      entry.decals.add(mesh);
    };
    // The radial blob texture fades to zero at its rim: scale up so the visible core matches rx/ry.
    blob(base.x, base.y + offsetY, rx * 1.25, ry * 1.25, shadow.alpha * 1.6);
    const seat = entry.seat;
    if (seat?.seatedPose) {
      const s = gridToWorld(seat.point.gx, seat.point.gz, 0, proj);
      blob(s.x, s.y + 4, rx * 0.5 * 1.25, ry * 0.55 * 1.25, shadow.alpha * 1.4);
    }
  }

  private resultOf(entry: PlacedFurniture): CampusHitResult {
    return { kind: "object", objectId: entry.source.objectId };
  }

  private isMoving(entry: PlacedFurniture): boolean {
    return entry.source.objectId === this.movingObjectId;
  }

  private rebuildPickables(): void {
    this.pickOwners.clear();
    for (const entry of this.placed.values()) {
      for (const sprite of entry.sprites) {
        this.pickOwners.set(sprite.quad.cutout, { key: entry.key, file: sprite.plane.file });
      }
    }
    this.visiblePickablesDirty = true;
  }

  private rebuildVisiblePickables(): void {
    this.visiblePickables = [];
    for (const entry of this.placed.values()) {
      if (!entry.group.visible || this.isMoving(entry)) continue;
      for (const sprite of entry.sprites) {
        this.visiblePickables.push(sprite.quad.cutout);
      }
    }
    this.visiblePickablesDirty = false;
  }

  private applyOpacity(): void {
    for (const entry of this.placed.values()) {
      const objectId = entry.source.objectId;
      let opacity = 1;
      if (objectId === this.movingObjectId) opacity = 0.3;
      else if (this.compatibility && this.compatibility.get(objectId) === false) opacity = 0.5;
      else if (this.compatibility && entry.seat === null) opacity = 0.72;
      if (opacity === entry.opacity) continue;
      entry.opacity = opacity;
      for (const sprite of entry.sprites) sprite.quad.setOpacity(opacity);
    }
  }

  private applyFocus(): void {
    for (const entry of this.placed.values()) {
      const focus =
        this.focusIds.has(entry.source.objectId) ||
        entry.key === this.hoverKey ||
        entry.source.objectId === this.selectedObjectId;
      for (const sprite of entry.sprites) sprite.quad.setFocus(focus);
    }
  }

  private ensureHighlight(entry: PlacedFurniture): NonNullable<PlacedFurniture["highlight"]> {
    if (entry.highlight) return entry.highlight;
    const bounds = boundsOfCells(entry.cells) ?? { minGx: entry.gx, minGz: entry.gz, maxGx: entry.gx + 1, maxGz: entry.gz + 1 };
    const group = new Group();
    const fill = floorMaterial();
    const edge = floorMaterial();
    const fillMesh = new Mesh(floorRectGeometry(bounds, HIGHLIGHT_Y), fill);
    const edgeMesh = new Mesh(floorRectOutlineGeometry(bounds, 0.068, HIGHLIGHT_Y), edge);
    fillMesh.renderOrder = FLOOR_ORDER.highlight;
    edgeMesh.renderOrder = FLOOR_ORDER.highlight + 0.5;
    group.add(fillMesh, edgeMesh);
    group.visible = false;
    group.traverse((node) => {
      node.raycast = () => undefined;
    });
    this.decalRoot.add(group);
    entry.highlight = { group, fill, edge };
    return entry.highlight;
  }

  private drawHighlights(): void {
    const anyActive = this.compatibility !== null || this.selectedObjectId !== null || this.hoverKey !== null;
    if (!anyActive) {
      if (!this.hasActiveHighlights) return;
      for (const entry of this.placed.values()) {
        if (entry.highlight) entry.highlight.group.visible = false;
        for (const sprite of entry.sprites) sprite.quad.setHighlight(null, 0);
      }
      this.hasActiveHighlights = false;
      return;
    }
    const { palette } = this.deps;
    const pulse = this.reduceMotion ? 0.75 : 0.6 + 0.4 * Math.sin(this.time * 4.2);
    let anyVisible = false;
    for (const entry of this.placed.values()) {
      const objectId = entry.source.kind === "object" ? entry.source.objectId : null;
      const compatible = this.compatibility && objectId !== null ? this.compatibility.get(objectId) === true : false;
      const selected = objectId !== null && objectId === this.selectedObjectId;
      const hovered = entry.key === this.hoverKey && !selected;
      if (!compatible && !selected && !hovered) {
        if (entry.highlight) entry.highlight.group.visible = false;
        for (const sprite of entry.sprites) sprite.quad.setHighlight(null, 0);
        continue;
      }
      const h = this.ensureHighlight(entry);
      h.group.visible = true;
      anyVisible = true;
      if (compatible) {
        h.fill.color.setHex(palette.mint);
        h.fill.opacity = 0.18 + 0.12 * pulse;
        h.edge.color.setHex(palette.mint);
        h.edge.opacity = 0.9;
        for (const sprite of entry.sprites) sprite.quad.setHighlight(palette.mint, 0.08 + 0.04 * pulse);
      } else if (selected) {
        h.fill.color.setHex(palette.highlight);
        h.fill.opacity = 0.16 + 0.08 * pulse;
        h.edge.color.setHex(palette.highlight);
        h.edge.opacity = 0.8 + 0.2 * pulse;
        for (const sprite of entry.sprites) sprite.quad.setHighlight(palette.highlight, 0.06 + 0.03 * pulse);
      } else {
        h.fill.color.setHex(palette.highlight);
        h.fill.opacity = 0.18;
        h.edge.color.setHex(palette.highlight);
        h.edge.opacity = 0.94;
        for (const sprite of entry.sprites) sprite.quad.setHighlight(palette.highlight, 0.09);
      }
    }
    this.hasActiveHighlights = anyVisible;
  }

  private removeEntry(key: string): void {
    const entry = this.placed.get(key);
    if (!entry) return;
    for (const sprite of entry.sprites) {
      this.pickOwners.delete(sprite.quad.cutout);
      sprite.quad.dispose();
    }
    disposeObject3D(entry.group);
    disposeObject3D(entry.decals);
    if (entry.highlight) disposeObject3D(entry.highlight.group);
    this.placed.delete(key);
  }
}

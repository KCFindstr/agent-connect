/**
 * Build Mode placement ghost in 2.5D: the active pack's actual 2D anime art for the draft (front
 * strips + separate chair at its exact rotation, or a draped Project Carpet), translucent and tinted
 * rose when invalid, composed on exactly the 3D sprite planes a placed station would use. Like the 2D
 * campus, the whole preview (art, mint / rose footprint ring, snap-to-Pod rug outline + cable preview
 * toward the Pod's nearest desk) draws as an overlay above the room, so existing furniture never hides
 * what is being placed; the ghost art keeps its own chair / desk stacking.
 */
import { BufferGeometry, Float32BufferAttribute, Group, Mesh } from "three";

import type { AssetPackLoader } from "./AssetPackLoader";
import { rugTileSpec } from "./furnitureGeometry";
import { boundsOfCells, type IsoProjection } from "./IsoMath";
import type { CampusPalette } from "./palette";
import { furnitureSpritePlanes, srcUv } from "./spritePlanes";
import type { BuildPlacementPreview, FurnitureItemSpec, FurnitureManifest, GridBounds, GridPoint } from "./types";
import {
  artMaterial,
  DashedTube,
  disposeObject3D,
  floorMaterial,
  FLOOR_ORDER,
  floorRectGeometry,
  floorRectOutlineGeometry,
  planePointAt,
  quadGeometry,
  ROOM_HEIGHTS,
  setTransparentSortKey,
  SpriteQuad,
  TRANSPARENT_BAND,
} from "./world3d";

export interface BuildGhostDeps {
  loader: AssetPackLoader;
  furniture: FurnitureManifest;
  palette: CampusPalette;
  proj: IsoProjection;
  artScale: number;
}

export interface GhostPodSnap {
  rug: GridBounds;
  accentColor: number;
  nearestDesk: GridPoint | null;
}

const GHOST_OPACITY = 0.66;
/** Intra-band draw order of the ghost art inside `TRANSPARENT_BAND.buildGhost`. */
const GHOST_ART_ORDER = { chairBehind: 50, front: 51, chairInFront: 52 } as const;
const CARPET_GHOST_OPACITY = 0.58;
const INVALID_TINT = 0xffb3c8;
const CELL_Y = ROOM_HEIGHTS.decal * 3;

export class BuildGhost {
  /** Translucent art sprites (world pass overlay). */
  readonly root = new Group();
  /** Carpet preview, footprint ring and Pod snap (world pass overlay, painter-ordered below the art). */
  readonly groundRoot = new Group();
  private readonly carpet = new Group();
  private readonly cells = new Group();
  private readonly cellMaterial = floorMaterial();
  private readonly cellEdgeMaterial = floorMaterial();
  private sprites: SpriteQuad[] = [];
  private rugOutline: DashedTube | null = null;
  private deskLink: DashedTube | null = null;
  private signature = "";
  private podSignature = "";
  private preview: BuildPlacementPreview | null = null;
  private time = 0;

  constructor(private readonly deps: BuildGhostDeps) {
    this.root.name = "campus:build-ghost";
    this.groundRoot.name = "campus:build-ghost-floor";
    this.groundRoot.add(this.carpet, this.cells);
    this.root.visible = false;
    this.groundRoot.visible = false;
  }

  show(preview: BuildPlacementPreview, item: FurnitureItemSpec | null, pod: GhostPodSnap | null): void {
    this.preview = preview;
    this.root.visible = true;
    this.groundRoot.visible = true;
    const signature = `${preview.assetId}:${preview.gx}:${preview.gz}:${preview.rot}:${preview.valid}:${preview.cells.length}`;
    if (signature !== this.signature) {
      this.signature = signature;
      this.rebuildArt(preview, item);
      this.rebuildCells(preview);
    }
    this.updatePod(preview, pod);
    this.draw();
  }

  hide(): void {
    this.root.visible = false;
    this.groundRoot.visible = false;
    this.preview = null;
    this.signature = "";
    this.podSignature = "";
    this.clearArt();
    this.clearCells();
    this.clearPod();
  }

  update(dt: number, reduceMotion: boolean): void {
    if (!this.root.visible) return;
    if (!reduceMotion) this.time += dt;
    this.draw();
  }

  destroy(): void {
    this.clearArt();
    this.clearCells();
    this.clearPod();
    this.cellMaterial.dispose();
    this.cellEdgeMaterial.dispose();
    disposeObject3D(this.root);
    disposeObject3D(this.groundRoot);
  }

  private clearArt(): void {
    for (const sprite of this.sprites) sprite.dispose();
    this.sprites = [];
    for (const child of [...this.carpet.children]) disposeObject3D(child);
  }

  private clearCells(): void {
    for (const child of [...this.cells.children]) {
      (child as Mesh).geometry.dispose();
      child.removeFromParent();
    }
  }

  private clearPod(): void {
    this.rugOutline?.dispose();
    this.deskLink?.dispose();
    this.rugOutline = null;
    this.deskLink = null;
  }

  private rebuildArt(preview: BuildPlacementPreview, item: FurnitureItemSpec | null): void {
    this.clearArt();
    if (preview.stationKind === "rug_pod") {
      this.addCarpet(preview);
      return;
    }
    if (!item) return;
    const { loader, proj, artScale } = this.deps;
    const layout = furnitureSpritePlanes(item, { gx: preview.gx, gz: preview.gz, rot: preview.rot, kind: preview.stationKind }, artScale, proj);
    for (const plane of layout.planes) {
      const { rect, ground } = plane;
      const geometry = quadGeometry(
        [
          planePointAt(ground, rect.x, rect.y, proj),
          planePointAt(ground, rect.x + rect.width, rect.y, proj),
          planePointAt(ground, rect.x + rect.width, rect.y + rect.height, proj),
          planePointAt(ground, rect.x, rect.y + rect.height, proj),
        ],
        srcUv(plane.src, plane.artWidth, plane.artHeight, plane.mirror),
      );
      const renderOrder =
        plane.role === "front"
          ? GHOST_ART_ORDER.front
          : layout.chairDrawOrder === "in_front_of_character"
            ? GHOST_ART_ORDER.chairInFront
            : GHOST_ART_ORDER.chairBehind;
      const quad = new SpriteQuad(geometry, plane.file, loader.getTexture(plane.file), {
        color: preview.valid ? 0xffffff : INVALID_TINT,
        name: `ghost:${plane.role}`,
        sortKey: { band: TRANSPARENT_BAND.buildGhost, depth: renderOrder, tie: 0 },
      });
      quad.setOpacity(GHOST_OPACITY);
      quad.edge.material.depthTest = false;
      quad.cutout.raycast = () => undefined;
      this.root.add(quad.root);
      this.sprites.push(quad);
    }
  }

  private addCarpet(preview: BuildPlacementPreview): void {
    const spec = rugTileSpec(this.deps.furniture);
    const bounds = boundsOfCells(preview.cells);
    if (!spec || !bounds) return;
    const { minGx: x0, minGz: z0, maxGx: x1, maxGz: z1 } = bounds;
    const y = ROOM_HEIGHTS.decal * 2;
    // Diamond rug art: image top = (min,min), right = (max,min), bottom = (max,max), left = (min,max).
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute([x0, y, z0, x0, y, z1, x1, y, z0, x1, y, z0, x0, y, z1, x1, y, z1], 3));
    geometry.setAttribute("uv", new Float32BufferAttribute([0.5, 1, 0, 0.5, 1, 0.5, 1, 0.5, 0, 0.5, 0.5, 0], 2));
    const material = artMaterial({
      map: this.deps.loader.getTexture(spec.file),
      transparent: true,
      opacity: CARPET_GHOST_OPACITY,
      depthTest: false,
      depthWrite: false,
      color: preview.valid ? 0xffffff : INVALID_TINT,
    });
    const mesh = new Mesh(geometry, material);
    mesh.renderOrder = FLOOR_ORDER.ghostCarpet;
    setTransparentSortKey(mesh, TRANSPARENT_BAND.buildGhost, FLOOR_ORDER.ghostCarpet, 0);
    mesh.raycast = () => undefined;
    this.carpet.add(mesh);
  }

  private rebuildCells(preview: BuildPlacementPreview): void {
    this.clearCells();
    for (const cell of preview.cells) {
      const edge = new Mesh(
        floorRectOutlineGeometry({ minGx: cell.gx + 0.05, minGz: cell.gz + 0.05, maxGx: cell.gx + 0.95, maxGz: cell.gz + 0.95 }, 0.05, CELL_Y),
        this.cellEdgeMaterial,
      );
      edge.renderOrder = FLOOR_ORDER.ghostCells;
      setTransparentSortKey(edge, TRANSPARENT_BAND.buildGhost, FLOOR_ORDER.ghostCells, 0);
      edge.raycast = () => undefined;
      this.cells.add(edge);
      const inset = 0.08;
      const fill = new Mesh(floorRectGeometry({ minGx: cell.gx + inset, minGz: cell.gz + inset, maxGx: cell.gx + 1 - inset, maxGz: cell.gz + 1 - inset }, CELL_Y), this.cellMaterial);
      fill.renderOrder = FLOOR_ORDER.ghostCells + 0.5;
      setTransparentSortKey(fill, TRANSPARENT_BAND.buildGhost, FLOOR_ORDER.ghostCells + 0.5, 0);
      fill.raycast = () => undefined;
      this.cells.add(fill);
    }
  }

  private updatePod(preview: BuildPlacementPreview, pod: GhostPodSnap | null): void {
    const desk = pod?.nearestDesk ?? null;
    const signature =
      pod && preview.valid
        ? `${pod.rug.minGx},${pod.rug.minGz},${pod.rug.maxGx},${pod.rug.maxGz}:${pod.accentColor}:${preview.gx},${preview.gz}:${desk ? `${desk.gx},${desk.gz}` : "-"}`
        : "";
    if (signature === this.podSignature) return;
    this.podSignature = signature;
    this.clearPod();
    if (!pod || !preview.valid) return;
    const { palette, loader } = this.deps;
    const y = ROOM_HEIGHTS.decal * 4;
    const r = pod.rug;
    this.rugOutline = new DashedTube({
      radius: 0.022,
      color: pod.accentColor,
      opacity: 0.95,
      dashTexture: loader.utilityTexture("dash"),
      dashLength: 0.3,
      halo: { color: pod.accentColor, opacity: 0.16, radiusScale: 2.4 },
      renderOrder: FLOOR_ORDER.ghostLinks,
      sortBand: TRANSPARENT_BAND.buildGhost,
      depthTest: false,
    });
    this.rugOutline.setPath([
      { x: r.minGx, y, z: r.minGz },
      { x: r.maxGx, y, z: r.minGz },
      { x: r.maxGx, y, z: r.maxGz },
      { x: r.minGx, y, z: r.maxGz },
      { x: r.minGx, y, z: r.minGz },
    ]);
    this.groundRoot.add(this.rugOutline.root);
    if (desk) {
      this.deskLink = new DashedTube({
        radius: 0.024,
        color: palette.goldHi,
        opacity: 0.95,
        dashTexture: loader.utilityTexture("dash"),
        dashLength: 0.26,
        renderOrder: FLOOR_ORDER.ghostLinks + 0.5,
        sortBand: TRANSPARENT_BAND.buildGhost,
        depthTest: false,
      });
      this.deskLink.setPath([
        { x: preview.gx + 0.5, y: y + 0.01, z: preview.gz + 0.5 },
        { x: desk.gx, y: y + 0.01, z: desk.gz },
      ]);
      this.groundRoot.add(this.deskLink.root);
    }
  }

  private draw(): void {
    const preview = this.preview;
    if (!preview) return;
    const { palette } = this.deps;
    const pulse = 0.65 + 0.35 * Math.sin(this.time * 5);
    const color = preview.valid ? palette.mint : palette.rose;
    this.cellMaterial.color.setHex(color);
    this.cellMaterial.opacity = 0.22 + 0.14 * pulse;
    this.cellEdgeMaterial.color.setHex(color);
    this.cellEdgeMaterial.opacity = 0.95;
    this.rugOutline?.setFlow(-this.time * 0.5);
    this.deskLink?.setFlow(-this.time * 0.7);
  }
}

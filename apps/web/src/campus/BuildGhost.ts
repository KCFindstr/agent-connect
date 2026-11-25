/**
 * Build Mode placement ghost: translucent mint (valid) / rose (invalid) footprint, rotated preview
 * art, and the snap-to-Pod rug outline + cable preview toward the Pod's nearest desk.
 */
import { Container, Graphics, Sprite } from "pixi.js";

import type { AssetPackLoader } from "./AssetPackLoader";
import { isArtMirrored, itemAnchorPoint, seatPlacementFor } from "./furnitureGeometry";
import { dashPolyline, floorRectPolygon, tileDiamond } from "./graphicsUtils";
import { gridToWorld, type IsoProjection } from "./IsoMath";
import type { CampusPalette } from "./palette";
import type { BuildPlacementPreview, FurnitureItemSpec, FurnitureLayerSpec, GridBounds, GridPoint, Vec2 } from "./types";

export interface BuildGhostDeps {
  loader: AssetPackLoader;
  proj: IsoProjection;
  artScale: number;
  palette: CampusPalette;
}

export interface GhostPodSnap {
  rug: GridBounds;
  accentColor: number;
  nearestDesk: GridPoint | null;
}

export class BuildGhost {
  readonly root = new Container({ label: "build-ghost" });
  private readonly cells = new Graphics();
  private readonly podPreview = new Graphics();
  private readonly art = new Container();
  private signature = "";
  private preview: BuildPlacementPreview | null = null;
  private pod: GhostPodSnap | null = null;
  private time = 0;

  constructor(private readonly deps: BuildGhostDeps) {
    this.root.addChild(this.podPreview, this.cells, this.art);
    this.root.visible = false;
  }

  show(preview: BuildPlacementPreview, item: FurnitureItemSpec | null, pod: GhostPodSnap | null): void {
    this.preview = preview;
    this.pod = pod;
    this.root.visible = true;
    const signature = `${preview.assetId}:${preview.gx}:${preview.gz}:${preview.rot}:${preview.valid}`;
    if (signature !== this.signature) {
      this.signature = signature;
      this.rebuildArt(preview, item);
    }
    this.draw();
  }

  hide(): void {
    this.root.visible = false;
    this.preview = null;
    this.signature = "";
    for (const child of this.art.removeChildren()) child.destroy();
  }

  update(dt: number, reduceMotion: boolean): void {
    if (!this.root.visible) return;
    if (!reduceMotion) this.time += dt;
    this.draw();
  }

  destroy(): void {
    this.root.destroy({ children: true });
  }

  private rebuildArt(preview: BuildPlacementPreview, item: FurnitureItemSpec | null): void {
    for (const child of this.art.removeChildren()) child.destroy();
    if (!item) return;
    const mirror = isArtMirrored(preview.rot) ? -1 : 1;
    const anchor = itemAnchorPoint(preview.gx, preview.gz);
    const seat = seatPlacementFor(item, { gx: preview.gx, gz: preview.gz, rot: preview.rot, kind: preview.stationKind });
    const add = (layer: FurnitureLayerSpec, at: GridPoint): void => {
      const texture = this.deps.loader.getTexture(layer.file);
      const sprite = new Sprite(texture);
      const s = this.deps.artScale * (layer.width / Math.max(1, texture.width));
      sprite.anchor.set(layer.pivot.px, layer.pivot.py);
      sprite.scale.set(mirror * s, s);
      const p = gridToWorld(at.gx, at.gz, 0, this.deps.proj);
      sprite.position.set(p.x + mirror * layer.offset.dx, p.y + layer.offset.dy);
      sprite.alpha = 0.66;
      if (!preview.valid) sprite.tint = 0xffb3c8;
      this.art.addChild(sprite);
    };
    if (item.layers.back && seat) add(item.layers.back, seat.point);
    if (item.layers.front) add(item.layers.front, anchor);
  }

  private draw(): void {
    const preview = this.preview;
    if (!preview) return;
    const { palette, proj } = this.deps;
    const pulse = 0.65 + 0.35 * Math.sin(this.time * 5);
    const color = preview.valid ? palette.mint : palette.rose;
    this.cells.clear();
    for (const cell of preview.cells) {
      this.cells
        .poly(tileDiamond(cell.gx, cell.gz, proj, 0.04), true)
        .fill({ color, alpha: 0.22 + 0.14 * pulse })
        .stroke({ width: 2, color, alpha: 0.95 });
    }
    this.podPreview.clear();
    const pod = this.pod;
    if (!pod || !preview.valid) return;
    const rugPoly = floorRectPolygon(pod.rug, proj);
    const corners: Vec2[] = [];
    for (let i = 0; i < rugPoly.length; i += 2) corners.push({ x: rugPoly[i] ?? 0, y: rugPoly[i + 1] ?? 0 });
    const first = corners[0];
    if (first) corners.push(first);
    dashPolyline(this.podPreview, corners, 9, 7, -this.time * 18).stroke({ width: 2.5, color: pod.accentColor, alpha: 0.9 });
    if (pod.nearestDesk) {
      const from = gridToWorld(preview.gx + 0.5, preview.gz + 0.5, 0, proj);
      const to = gridToWorld(pod.nearestDesk.gx, pod.nearestDesk.gz, 0, proj);
      dashPolyline(this.podPreview, [from, to], 8, 6, -this.time * 26).stroke({ width: 2.5, color: palette.goldHi, alpha: 0.95 });
    }
  }
}

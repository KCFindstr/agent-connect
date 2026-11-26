/** Small shared Pixi helpers (dashed polylines, iso diamonds, draped carpets, Pod glyphs). */
import type { Graphics, Sprite } from "pixi.js";

import type { ShapeKind } from "../ui";
import { affineFromTriangles, toPixiMatrix } from "./Affine";
import { gridToWorld, type IsoProjection } from "./IsoMath";
import type { GridBounds, Vec2 } from "./types";

/**
 * Append a dashed polyline to `g` (stroke afterwards). `offset` scrolls the dash pattern,
 * which animates "flowing" cables and tethers.
 */
export function dashPolyline(g: Graphics, points: readonly Vec2[], dash: number, gap: number, offset = 0): Graphics {
  const period = Math.max(0.001, dash + gap);
  let phase = ((offset % period) + period) % period;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    if (!a || !b) continue;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1e-3) continue;
    const ux = (b.x - a.x) / len;
    const uy = (b.y - a.y) / len;
    let t = -phase;
    while (t < len) {
      const start = Math.max(0, t);
      const end = Math.min(len, t + dash);
      if (end > start) {
        g.moveTo(a.x + ux * start, a.y + uy * start);
        g.lineTo(a.x + ux * end, a.y + uy * end);
      }
      t += period;
    }
    phase = (phase + len) % period;
  }
  return g;
}

/** Append a solid polyline (stroke afterwards). */
export function polyline(g: Graphics, points: readonly Vec2[]): Graphics {
  const first = points[0];
  if (!first) return g;
  g.moveTo(first.x, first.y);
  for (const p of points.slice(1)) g.lineTo(p.x, p.y);
  return g;
}

/** Sample a quadratic Bézier (for arcs that also need dashing / tangents). */
export function sampleQuadratic(p0: Vec2, c: Vec2, p1: Vec2, segments: number): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const t = i / segments;
    const mt = 1 - t;
    pts.push({
      x: mt * mt * p0.x + 2 * mt * t * c.x + t * t * p1.x,
      y: mt * mt * p0.y + 2 * mt * t * c.y + t * t * p1.y,
    });
  }
  return pts;
}

/** Flat `[x, y, …]` corners of a continuous floor rectangle (top, right, bottom, left). */
export function floorRectPolygon(bounds: GridBounds, proj: IsoProjection): number[] {
  const corners = [
    gridToWorld(bounds.minGx, bounds.minGz, 0, proj),
    gridToWorld(bounds.maxGx, bounds.minGz, 0, proj),
    gridToWorld(bounds.maxGx, bounds.maxGz, 0, proj),
    gridToWorld(bounds.minGx, bounds.maxGz, 0, proj),
  ];
  return corners.flatMap((p) => [p.x, p.y]);
}

/** Drape the diamond `rug_pod` art (top, right and left texture corners) over a floor rectangle. */
export function drapeRugSprite(sprite: Sprite, bounds: GridBounds, proj: IsoProjection): void {
  const { width, height } = sprite.texture;
  const matrix = affineFromTriangles(
    [
      { x: width / 2, y: 0 },
      { x: width, y: height / 2 },
      { x: 0, y: height / 2 },
    ],
    [
      gridToWorld(bounds.minGx, bounds.minGz, 0, proj),
      gridToWorld(bounds.maxGx, bounds.minGz, 0, proj),
      gridToWorld(bounds.minGx, bounds.maxGz, 0, proj),
    ],
  );
  sprite.setFromMatrix(toPixiMatrix(matrix));
}

export function tileDiamond(gx: number, gz: number, proj: IsoProjection, inset = 0): number[] {
  return floorRectPolygon({ minGx: gx + inset, minGz: gz + inset, maxGx: gx + 1 - inset, maxGz: gz + 1 - inset }, proj);
}

function regular(sides: number, r: number, rotation: number): Vec2[] {
  return Array.from({ length: sides }, (_, i) => {
    const a = rotation + (i * Math.PI * 2) / sides;
    return { x: Math.cos(a) * r, y: Math.sin(a) * r };
  });
}

/** Polygon for a Pod shape glyph centred on the origin (`null` → draw a circle). */
export function shapeGlyphPolygon(shape: ShapeKind, r: number): Vec2[] | null {
  const up = -Math.PI / 2;
  switch (shape) {
    case "circle":
      return null;
    case "diamond":
      return regular(4, r, up);
    case "triangle":
      return regular(3, r * 1.1, up).map((p) => ({ x: p.x, y: p.y + r * 0.18 }));
    case "square":
      return regular(4, r * 1.05, Math.PI / 4);
    case "hexagon":
      return regular(6, r, up);
    case "pentagon":
      return regular(5, r, up);
    case "star":
      return Array.from({ length: 10 }, (_, i) => {
        const a = up + (i * Math.PI) / 5;
        const rr = i % 2 === 0 ? r * 1.1 : r * 0.48;
        return { x: Math.cos(a) * rr, y: Math.sin(a) * rr };
      });
    case "shield":
      return [
        { x: 0, y: -r },
        { x: r * 0.85, y: -r * 0.7 },
        { x: r * 0.8, y: r * 0.05 },
        { x: r * 0.45, y: r * 0.65 },
        { x: 0, y: r * 1.0 },
        { x: -r * 0.45, y: r * 0.65 },
        { x: -r * 0.8, y: r * 0.05 },
        { x: -r * 0.85, y: -r * 0.7 },
      ];
  }
}

/** Append a glyph (optionally squashed onto the floor plane with `yScale`) — fill/stroke after. */
export function glyphPath(g: Graphics, shape: ShapeKind, cx: number, cy: number, r: number, yScale = 1): Graphics {
  const pts = shapeGlyphPolygon(shape, r);
  if (!pts) return g.ellipse(cx, cy, r, r * yScale);
  return g.poly(pts.flatMap((p) => [cx + p.x, cy + p.y * yScale]), true);
}

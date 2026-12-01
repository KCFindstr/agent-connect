/** Small pure geometry helpers shared by the 3D campus (Bézier sampling, Pod shape glyphs). */
import type { ShapeKind } from "../ui";
import type { Vec2, Vec3 } from "./types";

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

/** Point on a 3D quadratic Bézier at `t ∈ [0, 1]`. */
export function quadraticPoint3(p0: Vec3, c: Vec3, p1: Vec3, t: number): Vec3 {
  const mt = 1 - t;
  return {
    x: mt * mt * p0.x + 2 * mt * t * c.x + t * t * p1.x,
    y: mt * mt * p0.y + 2 * mt * t * c.y + t * t * p1.y,
    z: mt * mt * p0.z + 2 * mt * t * c.z + t * t * p1.z,
  };
}

/** Sample a 3D quadratic Bézier into `segments + 1` points. */
export function sampleQuadratic3(p0: Vec3, c: Vec3, p1: Vec3, segments: number): Vec3[] {
  const pts: Vec3[] = [];
  for (let i = 0; i <= segments; i += 1) pts.push(quadraticPoint3(p0, c, p1, i / segments));
  return pts;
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

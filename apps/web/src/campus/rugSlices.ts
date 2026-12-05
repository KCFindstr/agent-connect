/**
 * Project Carpet art at any size. The pack draws one diamond rug for its natural footprint (2 x 2 tiles);
 * stretching that over a 12 x 3 carpet would smear its border. Instead the border keeps its printed
 * width and the middle band repeats, mirrored every other time, so a long carpet gets more of the same
 * pattern (a nine-slice with a tiled centre).
 */
import type { GridBounds } from "./types";

/** Share of the art (per side, along each axis) that is border and corner ornament. */
const RUG_BORDER = 0.3;

export interface RugSegment {
  /** World offset from the carpet's low edge. */
  from: number;
  to: number;
  /** Matching span of the art, 0..1 along this axis. */
  artFrom: number;
  artTo: number;
}

/** How one axis of a carpet `length` tiles long maps onto the art drawn for `natural` tiles. */
export function rugAxisSegments(length: number, natural: number): RugSegment[] {
  if (!(length > natural) || natural <= 0) return [{ from: 0, to: length, artFrom: 0, artTo: 1 }];
  const border = RUG_BORDER * natural;
  const middle = length - 2 * border;
  const period = (1 - 2 * RUG_BORDER) * natural;
  // Every other copy is mirrored so the art never jumps at a seam (a jump shows as a thin line once
  // the GPU picks a blurrier mip level there). An odd count lets the last copy meet the far border.
  const ideal = middle / period;
  const below = Math.max(1, Math.floor((ideal - 1) / 2) * 2 + 1);
  const above = below + 2;
  const repeats = Math.abs(Math.log(ideal / below)) <= Math.abs(Math.log(above / ideal)) ? below : above;
  const piece = middle / repeats;
  const segments: RugSegment[] = [{ from: 0, to: border, artFrom: 0, artTo: RUG_BORDER }];
  for (let index = 0; index < repeats; index += 1) {
    const from = border + index * piece;
    const mirrored = index % 2 === 1;
    segments.push({
      from,
      to: index === repeats - 1 ? length - border : from + piece,
      artFrom: mirrored ? 1 - RUG_BORDER : RUG_BORDER,
      artTo: mirrored ? RUG_BORDER : 1 - RUG_BORDER,
    });
  }
  segments.push({ from: length - border, to: length, artFrom: 1 - RUG_BORDER, artTo: 1 });
  return segments;
}

/** Texture UV of a point of the diamond art: `s` runs along +x (top to right corner), `t` along +z (top to left corner). */
function rugUv(s: number, t: number): [number, number] {
  return [0.5 + 0.5 * (s - t), 1 - 0.5 * (s + t)];
}

/** Floor triangles (facing +Y) and UVs that drape the rug art over `bounds` at height `y`. */
export function rugSliceGeometry(
  bounds: GridBounds,
  y: number,
  natural: Readonly<{ w: number; h: number }>,
): { positions: number[]; uvs: number[] } {
  const positions: number[] = [];
  const uvs: number[] = [];
  const xs = rugAxisSegments(bounds.maxGx - bounds.minGx, natural.w);
  const zs = rugAxisSegments(bounds.maxGz - bounds.minGz, natural.h);
  for (const sx of xs) {
    for (const sz of zs) {
      const x0 = bounds.minGx + sx.from;
      const x1 = bounds.minGx + sx.to;
      const z0 = bounds.minGz + sz.from;
      const z1 = bounds.minGz + sz.to;
      // Corner order 0=(x0,z0) 1=(x1,z0) 2=(x1,z1) 3=(x0,z1); triangles 0-3-1, 1-3-2 face +Y.
      const corners: Array<[number, number, number, number]> = [
        [x0, z0, sx.artFrom, sz.artFrom],
        [x1, z0, sx.artTo, sz.artFrom],
        [x1, z1, sx.artTo, sz.artTo],
        [x0, z1, sx.artFrom, sz.artTo],
      ];
      for (const index of [0, 3, 1, 1, 3, 2]) {
        const [x, z, s, t] = corners[index] ?? [0, 0, 0, 0];
        positions.push(x, y, z);
        uvs.push(...rugUv(s, t));
      }
    }
  }
  return { positions, uvs };
}

/**
 * Allocation-free 2D affine matrix with canvas-2D post-multiply semantics, so the PoC's
 * `ctx.translate/rotate/scale` bone chains port verbatim. Layout matches Pixi's `Matrix`:
 *   x' = a·x + c·y + tx,  y' = b·x + d·y + ty
 */
import { Matrix } from "pixi.js";

import type { Vec2 } from "./types";

export interface AffineParams {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

export class Affine2D implements AffineParams {
  a = 1;
  b = 0;
  c = 0;
  d = 1;
  tx = 0;
  ty = 0;

  identity(): this {
    this.a = 1;
    this.b = 0;
    this.c = 0;
    this.d = 1;
    this.tx = 0;
    this.ty = 0;
    return this;
  }

  copyFrom(m: AffineParams): this {
    this.a = m.a;
    this.b = m.b;
    this.c = m.c;
    this.d = m.d;
    this.tx = m.tx;
    this.ty = m.ty;
    return this;
  }

  /** `this = this × T(x, y)` (canvas `translate`). */
  translate(x: number, y: number): this {
    this.tx += this.a * x + this.c * y;
    this.ty += this.b * x + this.d * y;
    return this;
  }

  /** `this = this × R(θ)` (canvas `rotate`, clockwise on y-down screens). */
  rotate(theta: number): this {
    if (theta === 0) return this;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    const { a, b, c, d } = this;
    this.a = a * cos + c * sin;
    this.b = b * cos + d * sin;
    this.c = c * cos - a * sin;
    this.d = d * cos - b * sin;
    return this;
  }

  /** `this = this × S(sx, sy)` (canvas `scale`). */
  scale(sx: number, sy: number): this {
    this.a *= sx;
    this.b *= sx;
    this.c *= sy;
    this.d *= sy;
    return this;
  }

  transformPoint(x: number, y: number): Vec2 {
    return { x: this.a * x + this.c * y + this.tx, y: this.b * x + this.d * y + this.ty };
  }

  /** Write into a reusable Pixi `Matrix` (for `Container.setFromMatrix`). */
  writeTo(target: Matrix): Matrix {
    return target.set(this.a, this.b, this.c, this.d, this.tx, this.ty);
  }
}

/**
 * Affine map sending three source points onto three destination points
 * (used to drape rug / sunlight textures onto arbitrary iso floor rectangles).
 */
export function affineFromTriangles(
  src: readonly [Vec2, Vec2, Vec2],
  dst: readonly [Vec2, Vec2, Vec2],
): AffineParams {
  const [s0, s1, s2] = src;
  const [d0, d1, d2] = dst;
  const sx1 = s1.x - s0.x;
  const sy1 = s1.y - s0.y;
  const sx2 = s2.x - s0.x;
  const sy2 = s2.y - s0.y;
  const det = sx1 * sy2 - sx2 * sy1;
  if (Math.abs(det) < 1e-9) return { a: 1, b: 0, c: 0, d: 1, tx: d0.x - s0.x, ty: d0.y - s0.y };
  const i00 = sy2 / det;
  const i01 = -sx2 / det;
  const i10 = -sy1 / det;
  const i11 = sx1 / det;
  const dx1 = d1.x - d0.x;
  const dy1 = d1.y - d0.y;
  const dx2 = d2.x - d0.x;
  const dy2 = d2.y - d0.y;
  const a = dx1 * i00 + dx2 * i10;
  const c = dx1 * i01 + dx2 * i11;
  const b = dy1 * i00 + dy2 * i10;
  const d = dy1 * i01 + dy2 * i11;
  return { a, b, c, d, tx: d0.x - (a * s0.x + c * s0.y), ty: d0.y - (b * s0.x + d * s0.y) };
}

export function toPixiMatrix(m: AffineParams, target: Matrix = new Matrix()): Matrix {
  return target.set(m.a, m.b, m.c, m.d, m.tx, m.ty);
}

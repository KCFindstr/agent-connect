/**
 * Live2D-lite CPU mesh deformers for rig parts (Phase 2).
 *
 * A deformable part owns its own subdivided `PlaneGeometry` (shared by its cutout + edge passes).
 * Every frame `PartDeformer.apply` rewrites the vertex positions in place from the rest grid, with
 * zero heap allocation (preallocated typed arrays), then refreshes the geometry's bounding box and
 * sphere, so the hardware depth buffer, `Raycaster` triangle hits (with exact barycentric UVs for the
 * `alphaAt` pixel test) and the rig's AABB all see the deformed silhouette.
 *
 * Geometry space: the unit quad `[-0.5, 0.5]^2` (y-up) that the part matrix maps onto its pivot-anchored
 * `width x height` rect. Deformers work in texture px (y-down, origin top-left) and convert back.
 *
 * Families:
 * - chain (`hair`, `tail`, `wing`): the axis from `root` is bent into a curve whose tangent angle is
 *   `phi(s) = (bend + wave * sin(phase - TAU * waveK * s)) * s^p + flex * s^2`, integrated along the
 *   axis, so lengths are preserved (travelling hair wave, S-curve tail, wing flex),
 * - joint (`knee`, `elbow`): everything past the joint rotates about it by `angle`, blended across a
 *   smooth crease of `blend` x axis length (2-bone knee fold, elbow flex),
 * - cloth (`cloth`): the hem band below `root.y` flutters sideways with a `v^p` weight and the chest
 *   `band` expands horizontally with the breath.
 */
import { BufferAttribute, PlaneGeometry } from "three";

import type { RigDeformSpec } from "./types";

const TAU = Math.PI * 2;
/** Centerline samples per chain (zero-alloc lookup table rebuilt every frame). */
const CHAIN_SAMPLES = 24;

/** Per-frame driver values (all angles in radians, distances in texture px). */
export interface DeformDrive {
  /** Chain: static bend at the tip (weighted by `s^p`); joint: fold angle. */
  bend: number;
  /** Chain: travelling wave amplitude (rad, weighted by `s^p`). */
  wave: number;
  /** Chain / cloth: wave phase (rad). */
  phase: number;
  /** Chain: waves along the chain length (S-curve when > ~0.7). */
  waveK: number;
  /** Chain: extra lag flex at the tip (rad, weighted by `s^2`), e.g. wing tips trailing a flap. */
  flex: number;
  /** Cloth: hem sideways sway (texture px at the hem). */
  sway: number;
  /** Cloth: hem flutter amplitude (texture px at the hem). */
  flutter: number;
  /** Cloth: chest breathing expansion (fraction of width, e.g. 0.012). */
  breath: number;
}

export function createDeformDrive(): DeformDrive {
  return { bend: 0, wave: 0, phase: 0, waveK: 1, flex: 0, sway: 0, flutter: 0, breath: 0 };
}

export function resetDeformDrive(d: DeformDrive): DeformDrive {
  d.bend = 0;
  d.wave = 0;
  d.phase = 0;
  d.waveK = 1;
  d.flex = 0;
  d.sway = 0;
  d.flutter = 0;
  d.breath = 0;
  return d;
}

/** Deformed location of one texture point plus the local rotation of the surface there. */
export interface DeformedPoint {
  /** Texture px (y-down). */
  x: number;
  y: number;
  /** Local rotation (rad, clockwise on y-down screens) the deformation applies at that point. */
  angle: number;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

export class PartDeformer {
  readonly geometry: PlaneGeometry;
  readonly spec: RigDeformSpec;
  /** Live position attribute array (x, y, z per vertex, unit-quad space). */
  private readonly positions: Float32Array;
  private readonly attribute: BufferAttribute;
  /** Rest vertex in texture px (x, y per vertex). */
  private readonly restTex: Float32Array;
  /** Rest axial (`a`) and normal (`b`) coordinates relative to the root, in texture px. */
  private readonly restAB: Float32Array;
  /** Chain centerline lookup: x, y, phi per sample. */
  private readonly line = new Float32Array((CHAIN_SAMPLES + 1) * 3);
  private readonly width: number;
  private readonly height: number;
  private readonly rootX: number;
  private readonly rootY: number;
  private readonly ax: number;
  private readonly ay: number;
  private readonly nx: number;
  private readonly ny: number;
  /** Farthest rest vertex along the axis (texture px). */
  private readonly length: number;
  private readonly vertexCount: number;
  /** Last drive applied (kept for `mapPoint`). */
  private readonly last = createDeformDrive();
  private readonly scratch: DeformedPoint = { x: 0, y: 0, angle: 0 };
  private amplitude = 1;
  private deformed = false;

  constructor(spec: RigDeformSpec, width: number, height: number) {
    this.spec = spec;
    this.width = width;
    this.height = height;
    this.geometry = new PlaneGeometry(1, 1, spec.segments.x, spec.segments.y);
    const attr = this.geometry.getAttribute("position");
    if (!(attr instanceof BufferAttribute) || !(attr.array instanceof Float32Array)) {
      throw new Error("PartDeformer expects a Float32 position attribute");
    }
    this.attribute = attr;
    this.positions = attr.array;
    this.vertexCount = attr.count;
    this.rootX = spec.root.x * width;
    this.rootY = spec.root.y * height;
    this.ax = spec.axis.x;
    this.ay = spec.axis.y;
    // Normal: the axis turned +90 deg on the y-down page (clockwise), matching `Affine2D.rotate`.
    this.nx = -spec.axis.y;
    this.ny = spec.axis.x;
    this.restTex = new Float32Array(this.vertexCount * 2);
    this.restAB = new Float32Array(this.vertexCount * 2);
    let maxA = 1;
    for (let i = 0; i < this.vertexCount; i += 1) {
      const tx = (this.positions[i * 3]! + 0.5) * width;
      const ty = (0.5 - this.positions[i * 3 + 1]!) * height;
      this.restTex[i * 2] = tx;
      this.restTex[i * 2 + 1] = ty;
      const dx = tx - this.rootX;
      const dy = ty - this.rootY;
      const a = dx * this.ax + dy * this.ay;
      this.restAB[i * 2] = a;
      this.restAB[i * 2 + 1] = dx * this.nx + dy * this.ny;
      if (a > maxA) maxA = a;
    }
    this.length = maxA;
    this.amplitude = 1 - spec.stiffness;
    this.refreshBounds();
  }

  get vertices(): number {
    return this.vertexCount;
  }

  /** True when the last `apply` moved at least one vertex off the rest grid. */
  get isDeformed(): boolean {
    return this.deformed;
  }

  /** Read-only view of the live unit-quad positions (x, y, z per vertex). */
  get livePositions(): Float32Array {
    return this.positions;
  }

  /** Rewrite every vertex from the rest grid for `drive` (zero allocation). */
  apply(drive: DeformDrive): void {
    const d = this.last;
    const k = this.amplitude;
    d.bend = drive.bend * k;
    d.wave = drive.wave * k;
    d.phase = drive.phase;
    d.waveK = drive.waveK;
    d.flex = drive.flex * k;
    d.sway = drive.sway * k;
    d.flutter = drive.flutter * k;
    d.breath = drive.breath * k;
    switch (this.spec.kind) {
      case "hair":
      case "tail":
      case "wing":
        this.buildChain(d);
        this.applyChain();
        break;
      case "knee":
      case "elbow":
        this.applyJoint(d.bend);
        break;
      case "cloth":
        this.applyCloth(d);
        break;
    }
    this.attribute.needsUpdate = true;
    this.refreshBounds();
  }

  /** Restore every vertex to its undeformed unit-quad rest position (zero allocation). */
  reset(): void {
    resetDeformDrive(this.last);
    if (!this.deformed) return;
    const pos = this.positions;
    const rest = this.restTex;
    for (let i = 0; i < this.vertexCount; i += 1) {
      pos[i * 3] = rest[i * 2]! / this.width - 0.5;
      pos[i * 3 + 1] = 0.5 - rest[i * 2 + 1]! / this.height;
    }
    this.deformed = false;
    this.attribute.needsUpdate = true;
    this.refreshBounds();
  }

  /**
   * Deformed location of texture point `(tx, ty)` under the last applied drive (hand sockets ride
   * the elbow flex). Writes into `out` and returns it.
   */
  mapPoint(tx: number, ty: number, out: DeformedPoint): DeformedPoint {
    const dx = tx - this.rootX;
    const dy = ty - this.rootY;
    const a = dx * this.ax + dy * this.ay;
    const b = dx * this.nx + dy * this.ny;
    switch (this.spec.kind) {
      case "hair":
      case "tail":
      case "wing":
        return this.chainPoint(a, b, out);
      case "knee":
      case "elbow": {
        const w = this.jointWeight(a);
        const theta = this.last.bend * w;
        const cos = Math.cos(theta);
        const sin = Math.sin(theta);
        out.x = this.rootX + dx * cos - dy * sin;
        out.y = this.rootY + dx * sin + dy * cos;
        out.angle = theta;
        return out;
      }
      case "cloth": {
        this.clothPoint(tx, ty, out);
        out.angle = 0;
        return out;
      }
    }
  }

  dispose(): void {
    this.geometry.dispose();
  }

  // ── chain ────────────────────────────────────────────────────────────────

  private phi(s: number, d: DeformDrive): number {
    const p = this.spec.weightPower;
    const w = Math.pow(s, p);
    return (d.bend + d.wave * Math.sin(d.phase - TAU * d.waveK * s)) * w + d.flex * s * s;
  }

  private buildChain(d: DeformDrive): void {
    const line = this.line;
    const step = this.length / CHAIN_SAMPLES;
    let x = this.rootX;
    let y = this.rootY;
    line[0] = x;
    line[1] = y;
    line[2] = 0;
    for (let k = 1; k <= CHAIN_SAMPLES; k += 1) {
      const sMid = (k - 0.5) / CHAIN_SAMPLES;
      const phiMid = this.phi(sMid, d);
      const cos = Math.cos(phiMid);
      const sin = Math.sin(phiMid);
      // Tangent = axis rotated by phi (A cos + N sin).
      x += (this.ax * cos + this.nx * sin) * step;
      y += (this.ay * cos + this.ny * sin) * step;
      line[k * 3] = x;
      line[k * 3 + 1] = y;
      line[k * 3 + 2] = this.phi(k / CHAIN_SAMPLES, d);
    }
  }

  private chainPoint(a: number, b: number, out: DeformedPoint): DeformedPoint {
    if (a <= 0) {
      out.x = this.rootX + a * this.ax + b * this.nx;
      out.y = this.rootY + a * this.ay + b * this.ny;
      out.angle = 0;
      return out;
    }
    const line = this.line;
    const s = Math.min(1, a / this.length);
    const f = s * CHAIN_SAMPLES;
    const k = Math.min(CHAIN_SAMPLES - 1, Math.floor(f));
    const t = f - k;
    const i0 = k * 3;
    const i1 = (k + 1) * 3;
    // Beyond the last sample (a > length cannot happen for rest vertices) the tangent extrapolates.
    const extra = a > this.length ? a - this.length : 0;
    const phi = line[i0 + 2]! + (line[i1 + 2]! - line[i0 + 2]!) * t;
    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    const tx = this.ax * cos + this.nx * sin;
    const ty = this.ay * cos + this.ny * sin;
    // Normal rotated by phi: N cos - A sin.
    const nx = this.nx * cos - this.ax * sin;
    const ny = this.ny * cos - this.ay * sin;
    out.x = line[i0]! + (line[i1]! - line[i0]!) * t + tx * extra + nx * b;
    out.y = line[i0 + 1]! + (line[i1 + 1]! - line[i0 + 1]!) * t + ty * extra + ny * b;
    out.angle = phi;
    return out;
  }

  private applyChain(): void {
    const pos = this.positions;
    const ab = this.restAB;
    const out = this.scratch;
    for (let i = 0; i < this.vertexCount; i += 1) {
      this.chainPoint(ab[i * 2]!, ab[i * 2 + 1]!, out);
      pos[i * 3] = out.x / this.width - 0.5;
      pos[i * 3 + 1] = 0.5 - out.y / this.height;
    }
    const d = this.last;
    this.deformed = Math.abs(d.bend) + Math.abs(d.wave) + Math.abs(d.flex) > 1e-7;
  }

  // ── joint ────────────────────────────────────────────────────────────────

  private jointWeight(a: number): number {
    const half = this.spec.blend * this.length;
    return smoothstep(-half, half, a);
  }

  private applyJoint(angle: number): void {
    const pos = this.positions;
    const rest = this.restTex;
    const ab = this.restAB;
    const rx = this.rootX;
    const ry = this.rootY;
    for (let i = 0; i < this.vertexCount; i += 1) {
      const theta = angle * this.jointWeight(ab[i * 2]!);
      const dx = rest[i * 2]! - rx;
      const dy = rest[i * 2 + 1]! - ry;
      const cos = Math.cos(theta);
      const sin = Math.sin(theta);
      pos[i * 3] = (rx + dx * cos - dy * sin) / this.width - 0.5;
      pos[i * 3 + 1] = 0.5 - (ry + dx * sin + dy * cos) / this.height;
    }
    this.deformed = Math.abs(angle) > 1e-6;
  }

  // ── cloth ────────────────────────────────────────────────────────────────

  private clothPoint(tx: number, ty: number, out: DeformedPoint): void {
    const d = this.last;
    const spec = this.spec;
    const u = tx / this.width;
    const v = ty / this.height;
    let x = tx;
    let y = ty;
    const hemStart = spec.root.y;
    if (v > hemStart) {
      const w = Math.pow(Math.min(1, (v - hemStart) / Math.max(1e-3, 1 - hemStart)), spec.weightPower);
      const flutter = d.flutter * Math.sin(d.phase + u * TAU * 0.85);
      x += (d.sway + flutter) * w;
      y -= Math.abs(flutter) * 0.25 * w;
    }
    const band = spec.band;
    if (band && v > band.from && v < band.to && d.breath !== 0) {
      const bell = Math.sin((Math.PI * (v - band.from)) / (band.to - band.from));
      const cx = this.rootX;
      x = cx + (x - cx) * (1 + d.breath * bell);
      y -= d.breath * bell * this.height * 0.25;
    }
    out.x = x;
    out.y = y;
  }

  private applyCloth(d: DeformDrive): void {
    const pos = this.positions;
    const rest = this.restTex;
    const out = this.scratch;
    for (let i = 0; i < this.vertexCount; i += 1) {
      this.clothPoint(rest[i * 2]!, rest[i * 2 + 1]!, out);
      pos[i * 3] = out.x / this.width - 0.5;
      pos[i * 3 + 1] = 0.5 - out.y / this.height;
    }
    this.deformed = d.flutter !== 0 || d.sway !== 0 || d.breath !== 0;
  }

  // ── bounds ───────────────────────────────────────────────────────────────

  /** Exact box + enclosing sphere of the live vertices (allocation-free after construction). */
  private refreshBounds(): void {
    const pos = this.positions;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < this.vertexCount; i += 1) {
      const x = pos[i * 3]!;
      const y = pos[i * 3 + 1]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const geometry = this.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    const box = geometry.boundingBox;
    const sphere = geometry.boundingSphere;
    if (box) {
      box.min.set(minX, minY, 0);
      box.max.set(maxX, maxY, 0);
    }
    if (sphere) {
      sphere.center.set((minX + maxX) / 2, (minY + maxY) / 2, 0);
      sphere.radius = Math.hypot(maxX - minX, maxY - minY) / 2;
    }
  }
}

/**
 * Kinematics helpers ported from `rigging-poc-v3.html`:
 * 120 Hz fixed-timestep second-order springs, periodic keyframe curves (PoC `curve()`),
 * PriConne gait leg/arm evaluators, and the drag pendulum.
 */
import type { DerivedAnimationState } from "@acr/shared-types";

import { MAX_FRAME_DT_S } from "./constants";
import type { CurveKeyframes } from "./types";

export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;
export const FIXED_DT = 1 / 120;
export const MAX_FRAME_DT = MAX_FRAME_DT_S;

export function frac(x: number): number {
  return x - Math.floor(x);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Frame delta clamp: `0 ≤ dt ≤ 0.05 s` (tab-hide / debugger stalls never explode springs). */
export function clampFrameDt(dtSeconds: number): number {
  return Number.isFinite(dtSeconds) ? clamp(dtSeconds, 0, MAX_FRAME_DT) : 0;
}

/** Frame-rate independent exponential approach (`rate` in 1/s). */
export function expSmooth(current: number, target: number, rate: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-rate * dt));
}

/** PoC walk curves (identical to `rigs.json → kinematics.walkCurves`). */
export const PY_CURVE: CurveKeyframes = [[0, 0.018], [0.15, 0.048], [0.5, -0.02], [0.65, -0.038], [1, 0.018]];
export const SQ_CURVE: CurveKeyframes = [[0, 1], [0.15, 0.962], [0.4, 1], [0.65, 1.028], [1, 1]];
export const LEG_CURVE: CurveKeyframes = [[0, 24], [0.3, 2], [0.6, -21], [0.8, 3], [1, 24]];

/**
 * Periodic keyframe evaluation, byte-for-byte equivalent to the PoC's `curve(t, K)`:
 * locate the bracketing segment on `frac(t)`, then interpolate with a wrap-around
 * Catmull-Rom so the cycle is C¹-continuous across `t = 1 → 0`.
 */
export function evalCurve(t: number, pts: CurveKeyframes): number {
  const n = pts.length - 1;
  if (n < 1) return pts[0]?.[1] ?? 0;
  const tt = frac(t);
  let i = 0;
  while (i < n - 1 && tt > (pts[i + 1]?.[0] ?? 1)) i += 1;
  const p = (j: number): number => pts[((j % n) + n) % n]?.[1] ?? 0;
  const t0 = pts[i]?.[0] ?? 0;
  const t1 = pts[i + 1]?.[0] ?? 1;
  const u = (tt - t0) / Math.max(1e-6, t1 - t0);
  const a = p(i - 1);
  const b = p(i);
  const c = p(i + 1);
  const d = p(i + 2);
  return 0.5 * (2 * b + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u * u + (-a + 3 * b - 3 * c + d) * u * u * u);
}

export interface LegPose {
  rot: number;
  sy: number;
  liftY: number;
}

/** Stance/swing leg pose (PoC `evalLeg`): stance legs stretch to stay planted, swing legs tuck. */
export function evalLeg(tl: number, legLen: number, py: number, walkW: number, legCurve: CurveKeyframes = LEG_CURVE): LegPose {
  const f = frac(tl);
  const phi = evalCurve(f, legCurve) * DEG * walkW;
  const swing = f > 0.6 ? Math.sin((Math.PI * (f - 0.6)) / 0.4) : 0;
  let sy = 1 - 0.16 * swing * walkW;
  if (f <= 0.6) {
    // In rig space, positive y moves the hip down and shortens the stance leg.
    const targetSy = (legLen - py) / Math.max(1, legLen * Math.cos(phi));
    sy = 1 + (clamp(targetSy, 0.89, 1.08) - 1) * walkW;
  }
  return { rot: -phi, sy, liftY: -swing * 5.5 * walkW };
}

/** Counter-swinging arm (PoC `evalArm`) with an 8% phase lag. */
export function evalArm(ta: number, amp: number, walkW: number): { rot: number } {
  const lag = 0.08;
  const phi = (-28 * DEG * amp * Math.cos(TAU * (ta - lag)) - 4 * DEG) * walkW;
  return { rot: -phi };
}

/**
 * Second-order spring on a 120 Hz fixed-timestep accumulator.
 * `k = (2πf)²`, `c = 2ζ(2πf)`, semi-implicit Euler (identical integrator to the PoC).
 */
export class SecondOrderSpring {
  value = 0;
  velocity = 0;
  private readonly k: number;
  private readonly c: number;
  private accumulator = 0;

  constructor(freqHz: number, zeta: number) {
    const omega = TAU * freqHz;
    this.k = omega * omega;
    this.c = 2 * zeta * omega;
  }

  /** Advance toward `target`; a frozen spring keeps its pose and drops accumulated time. */
  step(dt: number, target: number, frozen = false): number {
    if (frozen) {
      this.accumulator = 0;
      return this.value;
    }
    this.accumulator += clampFrameDt(dt);
    while (this.accumulator >= FIXED_DT) {
      this.velocity += (this.k * (target - this.value) - this.c * this.velocity) * FIXED_DT;
      this.value += this.velocity * FIXED_DT;
      this.accumulator -= FIXED_DT;
    }
    return this.value;
  }

  reset(value = 0): void {
    this.value = value;
    this.velocity = 0;
    this.accumulator = 0;
  }
}

/** Damped pendulum for the picked-up drag sprite (PoC: `acc = −28θ − 5.5ω`, clamped ±0.55 rad). */
export class DragPendulum {
  angle = 0;
  velocity = 0;
  private accumulator = 0;

  /** Inject swing from horizontal pointer velocity (px/s). */
  impulse(pointerVx: number): void {
    this.velocity += clamp(-pointerVx * 0.0009, -0.6, 0.6);
  }

  step(dt: number, frozen = false): number {
    if (frozen) {
      this.accumulator = 0;
      this.angle = expSmooth(this.angle, 0, 10, clampFrameDt(dt));
      this.velocity = 0;
      return this.angle;
    }
    this.accumulator += clampFrameDt(dt);
    while (this.accumulator >= FIXED_DT) {
      const acc = -28 * this.angle - 5.5 * this.velocity;
      this.velocity += acc * FIXED_DT;
      this.angle = clamp(this.angle + this.velocity * FIXED_DT, -0.55, 0.55);
      this.accumulator -= FIXED_DT;
    }
    return this.angle;
  }

  reset(): void {
    this.angle = 0;
    this.velocity = 0;
    this.accumulator = 0;
  }
}

/** Springs freeze entirely under reduced motion, or for sleeping characters scrolled off-screen. */
export function shouldFreezeSprings(input: {
  reduceMotion: boolean;
  offscreen: boolean;
  state: DerivedAnimationState;
}): boolean {
  return input.reduceMotion || (input.offscreen && input.state === "idle_sleeping");
}

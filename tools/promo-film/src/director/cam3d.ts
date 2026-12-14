// The campus camera, driven frame-exactly: writes the engine CameraController's centre and zoom
// directly (no follow smoothing, no zoom clamp), so close-ups stay crisp WebGL renders instead of
// an upscaled body transform.
import { Film, ease, lerp } from "./core";
import { app } from "./app";
import { lead } from "./puppet";
import type { SeatId } from "@acr/shared-types";

export interface Shot {
  /** Floor point at the centre of the canvas. */
  gx: number;
  gz: number;
  zoom: number;
}

interface CameraInternals {
  tx: number;
  tz: number;
  goalX: number;
  goalZ: number;
  zoom: number;
  targetZoom: number;
  zoomAnchor: unknown;
  velocity: { x: number; z: number };
  poseDirty: boolean;
}

interface EngineCamera {
  camera: CameraInternals;
  markRenderDirty(force: boolean): void;
}

function internals(): EngineCamera {
  return app.engine as unknown as EngineCamera;
}

export const cam3d = {
  get(): Shot {
    const c = internals().camera;
    return { gx: c.tx, gz: c.tz, zoom: c.zoom };
  },
  set(shot: Partial<Shot>): void {
    const engine = internals();
    const c = engine.camera;
    const gx = shot.gx ?? c.tx;
    const gz = shot.gz ?? c.tz;
    const zoom = shot.zoom ?? c.zoom;
    c.tx = c.goalX = gx;
    c.tz = c.goalZ = gz;
    c.zoom = c.targetZoom = zoom;
    c.zoomAnchor = null;
    c.velocity = { x: 0, z: 0 };
    c.poseDirty = true;
    engine.markRenderDirty(true);
  },
  /** Tween to `to` (or a shot computed when the move starts). Zoom eases in log space. */
  move(film: Film, t0: number, t1: number, to: Shot | (() => Shot), easing = ease.inOut): void {
    let from: Shot | null = null;
    let target: Shot | null = null;
    film.track(t0, t1, (p) => {
      if (!from) from = cam3d.get();
      if (!target) target = typeof to === "function" ? to() : to;
      cam3d.set({
        gx: lerp(from.gx, target.gx, p),
        gz: lerp(from.gz, target.gz, p),
        zoom: Math.exp(lerp(Math.log(from.zoom), Math.log(target.zoom), p)),
      });
    }, easing);
  },
  /**
   * Keep the camera on the centroid of `seats` (feet held at canvas px `screen`) between t0 and
   * t1, easing in from wherever it was over `blend` seconds while the zoom tweens to `zoom`.
   */
  follow(film: Film, t0: number, t1: number, seats: SeatId[], zoom: number, opts: { screen?: { x: number; y: number }; blend?: number } = {}): void {
    let from: Shot | null = null;
    const blend = opts.blend ?? 0.8;
    film.track(t0, t1, (_p, t) => {
      if (!from) from = cam3d.get();
      let sx = 0;
      let sz = 0;
      for (const id of seats) {
        const e = lead(id);
        sx += e.pos.gx;
        sz += e.pos.gz;
      }
      const k = blend <= 0 ? 1 : ease.inOut(Math.min(1, (t - t0) / blend));
      const z = Math.exp(lerp(Math.log(from.zoom), Math.log(zoom), k));
      const goal = cam3d.aim({ gx: sx / seats.length, gz: sz / seats.length }, opts.screen ?? { x: 720, y: 560 }, z);
      cam3d.set({ gx: lerp(from.gx, goal.gx, k), gz: lerp(from.gz, goal.gz, k), zoom: z });
    }, ease.linear);
  },
  /**
   * The shot that puts floor point `p` (e.g. a character's feet) at canvas px `screen` at `zoom`:
   * the inverse of the 2:1 projection the CameraController uses.
   */
  aim(p: { gx: number; gz: number }, screen: { x: number; y: number }, zoom: number): Shot {
    const c = internals().camera as unknown as CameraInternals & { proj: { tileWidthPx: number; tileHeightPx: number }; viewportW: number; viewportH: number };
    const u = (screen.x - c.viewportW / 2) / zoom / (c.proj.tileWidthPx / 2);
    const v = (screen.y - c.viewportH / 2) / zoom / (c.proj.tileHeightPx / 2);
    return { gx: p.gx - (u + v) / 2, gz: p.gz - (v - u) / 2, zoom };
  },
  /** `aim` at a character's current position. */
  aimAt(seat: SeatId, screen: { x: number; y: number }, zoom: number): Shot {
    return cam3d.aim(lead(seat).pos, screen, zoom);
  },
  /** Keep the renderer awake every frame (idle frames are otherwise throttled). */
  keepAwake(): void {
    internals().markRenderDirty(true);
  },
};

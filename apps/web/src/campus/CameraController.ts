/**
 * Fixed 2:1 isometric `OrthographicCamera` for the PCR-style 2.5D Guildhouse: the room is composed in
 * real 3D space and viewed from azimuth 45° / elevation `asin(0.5)` (30°) with zero perspective, so
 * every scene point `(gx, elevY / elevPxPerUnit, gz)` lands pixel-for-pixel on
 * `IsoMath.gridToWorld(gx, gz, elevY)` and the 2:1 anime art locks onto the grid.
 *
 * Screen mapping at zoom `z` (canvas-local CSS px):
 *   `screen = viewport / 2 + z × (gridToWorld(point) − center)`
 * where `center` is the iso world px of the floor target at the viewport centre.
 *
 * Smooth drag/fling pan, cursor-anchored quantized wheel zoom, pinch zoom, WASD/Arrow panning gated
 * by `isCanvasHotkeyAllowed`, Inspector-aware focus, bookmarks and minimap viewport export. There is
 * no free orbit: the 2D art is authored for this exact view.
 */
import { OrthographicCamera, Plane, Raycaster, Vector2, Vector3 } from "three";

import { isCanvasHotkeyAllowed } from "../hooks";
import { CAMERA_FOLLOW_RATE, DEFAULT_ZOOM, KEYBOARD_PAN_SPEED_PX, ZOOM_STEPS } from "./constants";
import { DEFAULT_ISO, gridToWorld, worldToGrid, type IsoProjection } from "./IsoMath";
import { clamp, expSmooth } from "./SpringPhysics";
import type { CameraBookmark, CameraViewState, GridBounds, GridPoint, Vec2 } from "./types";
import { ISO_AZIMUTH, isoElevation, pxPerUnit } from "./world3d";

const MIN_ZOOM = ZOOM_STEPS[0] ?? 0.4;
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1] ?? 2;
/** Fixed camera azimuth (south-east 3/4 view, back walls NW/NE). */
export const DEFAULT_YAW = ISO_AZIMUTH;
/** Fixed camera elevation for 2:1 art. */
export const DEFAULT_PITCH = Math.asin(0.5);
/** Camera distance from its floor target along the view ray (orthographic: only depth range). */
const CAMERA_DISTANCE = 64;
/** Depth range margin (scene units) beyond the room's extent along the view ray. */
const DEPTH_MARGIN = 12;
/** Ground margin (tiles) the camera target may roam beyond the room bounds. */
const TARGET_MARGIN = 1.5;
/** Back-wall art height above the floor line used when framing the room (iso world px at zoom 1). */
const FRAME_WALL_PX = 140;
/** Slab + drop-shadow depth below the front floor corner used when framing the room (iso world px). */
const FRAME_SLAB_PX = 30;
const PAN_KEYS: Readonly<Record<string, readonly [number, number]>> = {
  KeyW: [0, -1],
  ArrowUp: [0, -1],
  KeyS: [0, 1],
  ArrowDown: [0, 1],
  KeyA: [-1, 0],
  ArrowLeft: [-1, 0],
  KeyD: [1, 0],
  ArrowRight: [1, 0],
};

function nearestStepIndex(zoom: number): number {
  let best = 0;
  ZOOM_STEPS.forEach((step, i) => {
    if (Math.abs(step - zoom) < Math.abs((ZOOM_STEPS[best] ?? 1) - zoom)) best = i;
  });
  return best;
}

export interface ScreenPoint {
  x: number;
  y: number;
  /** Inside the camera's depth range (always true for points within the room). */
  inFront: boolean;
  /** View-space distance from the camera plane (smaller = nearer; for nearest-first hit ordering). */
  depth: number;
}

export class CameraController {
  readonly camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, CAMERA_DISTANCE * 2);

  private tx = 0;
  private tz = 0;
  private goalX = 0;
  private goalZ = 0;
  private zoom = DEFAULT_ZOOM;
  private targetZoom = DEFAULT_ZOOM;
  private zoomAnchor: { ground: GridPoint; screen: Vec2 } | null = null;
  private velocity = { x: 0, z: 0 };
  private viewportW = 1;
  private viewportH = 1;
  private proj: IsoProjection = DEFAULT_ISO;
  private bounds: GridBounds = { minGx: 0, minGz: 0, maxGx: 14, maxGz: 12 };
  /** Last pose reported by `update()`: detects any pan/zoom/resize without firing on no-ops. */
  private reported = { x: NaN, z: NaN, zoom: NaN, w: NaN, h: NaN };
  private readonly bookmarks = new Map<string, CameraBookmark>();
  private readonly heldKeys = new Set<string>();
  private spaceHeld = false;
  private poseDirty = true;

  private readonly raycaster = new Raycaster();
  private readonly ndc = new Vector2();
  private readonly scratch = new Vector3();
  private readonly viewScratch = new Vector3();
  private readonly hit = new Vector3();
  private readonly ground = new Plane(new Vector3(0, 1, 0), 0);

  setProjection(proj: IsoProjection): void {
    this.proj = proj;
    this.poseDirty = true;
  }

  get viewState(): CameraViewState {
    const center = gridToWorld(this.tx, this.tz, 0, this.proj);
    return {
      centerX: center.x,
      centerY: center.y,
      zoom: this.zoom,
      viewportWidth: this.viewportW,
      viewportHeight: this.viewportH,
      yawRad: DEFAULT_YAW,
      pitchRad: isoElevation(this.proj),
    };
  }

  get viewportWidth(): number {
    return this.viewportW;
  }

  get viewportHeight(): number {
    return this.viewportH;
  }

  get isSpaceHeld(): boolean {
    return this.spaceHeld;
  }

  get currentZoom(): number {
    return this.zoom;
  }

  /** Fixed camera azimuth (characters resolve their 4-dir views against it). */
  get yawRad(): number {
    return DEFAULT_YAW;
  }

  /** Fixed camera elevation. */
  get pitchRad(): number {
    return isoElevation(this.proj);
  }

  /** Floor point at the viewport centre. */
  get targetPoint(): GridPoint {
    return { gx: this.tx, gz: this.tz };
  }

  setViewport(width: number, height: number): void {
    this.viewportW = Math.max(1, width);
    this.viewportH = Math.max(1, height);
    this.poseDirty = true;
  }

  setGridBounds(bounds: GridBounds): void {
    this.bounds = bounds;
    this.goalX = this.clampX(this.goalX);
    this.goalZ = this.clampZ(this.goalZ);
    this.poseDirty = true;
  }

  // ── projection queries ────────────────────────────────────────────────────

  /** Push the pose into the Three.js camera (cheap; idempotent while nothing changed). */
  sync(): OrthographicCamera {
    if (!this.poseDirty) return this.camera;
    this.poseDirty = false;
    const cam = this.camera;
    const elevation = isoElevation(this.proj);
    // One scene unit along screen-right spans `zoom × pxPerUnit` CSS px, along the camera's up axis too.
    const halfW = this.viewportW / (2 * this.zoom * pxPerUnit(this.proj));
    const halfH = this.viewportH / (2 * this.zoom * pxPerUnit(this.proj));
    const b = this.bounds;
    const roomReach =
      Math.hypot(b.maxGx - b.minGx, b.maxGz - b.minGz) +
      Math.hypot(this.tx - (b.minGx + b.maxGx) / 2, this.tz - (b.minGz + b.maxGz) / 2);
    // Keep normal rooms tightly framed, and cap depth reach to the visible frustum on huge expanded maps
    // so the camera never clips near tiles or loses 24-bit depth precision.
    const visibleReach = Math.hypot(halfW * 2, halfH * 2) * 2.2;
    const reach = Math.min(roomReach, Math.max(48, visibleReach));
    const camDistance = Math.max(CAMERA_DISTANCE, reach + DEPTH_MARGIN + 8);
    const horizontal = camDistance * Math.cos(elevation);
    cam.position.set(
      this.tx + horizontal * Math.sin(ISO_AZIMUTH),
      camDistance * Math.sin(elevation),
      this.tz + horizontal * Math.cos(ISO_AZIMUTH),
    );
    cam.up.set(0, 1, 0);
    cam.lookAt(this.tx, 0, this.tz);
    cam.left = -halfW;
    cam.right = halfW;
    cam.top = halfH;
    cam.bottom = -halfH;
    cam.near = Math.max(0.1, camDistance - reach - DEPTH_MARGIN);
    cam.far = camDistance + reach + DEPTH_MARGIN;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    return cam;
  }

  /** Canvas-local CSS px of a scene point (through the real orthographic camera matrices). */
  project(x: number, y: number, z: number): ScreenPoint {
    const cam = this.sync();
    const depth = -this.viewScratch.set(x, y, z).applyMatrix4(cam.matrixWorldInverse).z;
    const v = this.scratch.set(x, y, z).project(cam);
    return {
      x: ((v.x + 1) / 2) * this.viewportW,
      y: ((1 - v.y) / 2) * this.viewportH,
      inFront: v.z >= -1 && v.z <= 1,
      depth,
    };
  }

  /** Iso world px → canvas-local CSS px (the exact 2D campus mapping). */
  worldToScreen(wx: number, wy: number): Vec2 {
    const center = gridToWorld(this.tx, this.tz, 0, this.proj);
    return {
      x: this.viewportW / 2 + (wx - center.x) * this.zoom,
      y: this.viewportH / 2 + (wy - center.y) * this.zoom,
    };
  }

  /** World ray through a canvas-local CSS px (parallel rays along the fixed view direction). */
  rayAt(sx: number, sy: number): Raycaster {
    const cam = this.sync();
    this.ndc.set((sx / this.viewportW) * 2 - 1, -((sy / this.viewportH) * 2 - 1));
    this.raycaster.setFromCamera(this.ndc, cam);
    return this.raycaster;
  }

  /** Floor point (at height `planeY`) under a canvas-local CSS px. */
  screenToGround(sx: number, sy: number, planeY = 0): GridPoint {
    const ray = this.rayAt(sx, sy).ray;
    this.ground.constant = -planeY;
    const hit = ray.intersectPlane(this.ground, this.hit);
    if (hit) return { gx: hit.x, gz: hit.z };
    // Unreachable for the fixed downward view; fall back to the exact 2D inverse.
    const [wx, wy] = this.screenToWorldTuple(sx, sy);
    return worldToGrid(wx, wy, this.proj);
  }

  /** Iso world px under a canvas-local CSS px (exact inverse of the 2D campus mapping). */
  screenToWorld(sx: number, sy: number): Vec2 {
    const [x, y] = this.screenToWorldTuple(sx, sy);
    return { x, y };
  }

  /** Scene units per CSS px along screen-right. */
  unitsPerPixel(zoom = this.zoom): number {
    return 1 / (Math.max(1e-3, zoom) * pxPerUnit(this.proj));
  }

  /** Viewport corners projected onto the floor (TL, TR, BR, BL) for the Minimap. */
  viewportGridCorners(): [GridPoint, GridPoint, GridPoint, GridPoint] {
    const w = this.viewportW;
    const h = this.viewportH;
    return [this.screenToGround(0, 0), this.screenToGround(w, 0), this.screenToGround(w, h), this.screenToGround(0, h)];
  }

  /** Axis-aligned grid bounds visible inside the current viewport, padded by `marginTiles` for tall art. */
  visibleGridBounds(marginTiles = 3): GridBounds {
    const corners = this.viewportGridCorners();
    let minGx = Infinity;
    let maxGx = -Infinity;
    let minGz = Infinity;
    let maxGz = -Infinity;
    for (const corner of corners) {
      if (corner.gx < minGx) minGx = corner.gx;
      if (corner.gx > maxGx) maxGx = corner.gx;
      if (corner.gz < minGz) minGz = corner.gz;
      if (corner.gz > maxGz) maxGz = corner.gz;
    }
    return {
      minGx: minGx - marginTiles,
      maxGx: maxGx + marginTiles,
      minGz: minGz - marginTiles,
      maxGz: maxGz + marginTiles,
    };
  }

  // ── pan ───────────────────────────────────────────────────────────────────

  /** Drag-pan by a screen delta (applied immediately, no lag under the finger). */
  panBy(dxScreen: number, dyScreen: number): void {
    this.zoomAnchor = null;
    this.velocity = { x: 0, z: 0 };
    const d = this.screenDeltaToGround(dxScreen, dyScreen);
    this.tx = this.goalX = this.clampX(this.tx - d.x);
    this.tz = this.goalZ = this.clampZ(this.tz - d.z);
    this.poseDirty = true;
  }

  /** Release momentum (screen px/s). */
  fling(vxScreen: number, vyScreen: number, reduceMotion: boolean): void {
    if (reduceMotion) return;
    const d = this.screenDeltaToGround(vxScreen, vyScreen);
    this.velocity = { x: -d.x, z: -d.z };
  }

  /**
   * The 2.5D view is fixed (the anime art is authored for it): rotation requests are accepted and
   * ignored so existing callers and commands stay valid.
   */
  rotateBy(_steps: number): void {
    // Intentionally a no-op.
  }

  // ── zoom ──────────────────────────────────────────────────────────────────

  /** Step through the quantized zoom levels, keeping the floor point under the cursor fixed. */
  zoomBy(steps: number, screenX = this.viewportW / 2, screenY = this.viewportH / 2): void {
    if (steps === 0) return;
    const index = clamp(nearestStepIndex(this.targetZoom) + Math.sign(steps) * Math.max(1, Math.round(Math.abs(steps))), 0, ZOOM_STEPS.length - 1);
    this.zoomTo(ZOOM_STEPS[index] ?? DEFAULT_ZOOM, screenX, screenY);
  }

  /** Continuous zoom (pinch); call `snapZoom()` on release. */
  setZoomContinuous(zoom: number, screenX: number, screenY: number): void {
    const anchor = this.screenToGround(screenX, screenY);
    this.zoom = this.targetZoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    this.zoomAnchor = null;
    this.poseDirty = true;
    this.pinGround(anchor, screenX, screenY);
  }

  /** Combined two-finger pinch+pan: aligns the floor point under `prevMid` onto `currMid` at the new zoom with a single final clamp. */
  pinchZoom(zoom: number, prevMidX: number, prevMidY: number, currMidX: number, currMidY: number): void {
    const anchor = this.screenToGround(prevMidX, prevMidY);
    this.zoom = this.targetZoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    this.zoomAnchor = null;
    this.velocity = { x: 0, z: 0 };
    this.poseDirty = true;
    this.pinGround(anchor, currMidX, currMidY);
  }

  snapZoom(screenX = this.viewportW / 2, screenY = this.viewportH / 2): void {
    this.zoomTo(ZOOM_STEPS[nearestStepIndex(this.zoom)] ?? DEFAULT_ZOOM, screenX, screenY);
  }

  private zoomTo(zoom: number, screenX: number, screenY: number): void {
    this.targetZoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    this.zoomAnchor = { ground: this.screenToGround(screenX, screenY), screen: { x: screenX, y: screenY } };
  }

  // ── focus & bookmarks ─────────────────────────────────────────────────────

  /**
   * Centre the floor point `(gx, gz)` inside the visible canvas area left of an open Inspector drawer
   * (`rightInsetPx` wide).
   */
  focusGridPoint(gx: number, gz: number, rightInsetPx = 0, zoom?: number): void {
    if (!Number.isFinite(gx) || !Number.isFinite(gz) || !Number.isFinite(rightInsetPx)) return;
    if (zoom !== undefined && !Number.isFinite(zoom)) return;
    if (zoom !== undefined) this.targetZoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    this.zoomAnchor = null;
    this.velocity = { x: 0, z: 0 };
    const shift = this.screenDeltaToGround(rightInsetPx / 2, 0, this.targetZoom);
    this.goalX = this.clampX(gx + shift.x);
    this.goalZ = this.clampZ(gz + shift.z);
  }

  /** Iso world px variant (`gridToWorld` space, e.g. the HUD minimap). */
  focusWorldPoint(wx: number, wy: number, rightInsetPx = 0, zoom?: number): void {
    if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(rightInsetPx)) return;
    if (zoom !== undefined && !Number.isFinite(zoom)) return;
    const g = worldToGrid(wx, wy, this.proj);
    this.focusGridPoint(g.gx, g.gz, rightInsetPx, zoom);
  }

  saveBookmark(id: string, label: string | null = null): CameraBookmark {
    const center = gridToWorld(this.goalX, this.goalZ, 0, this.proj);
    const bookmark: CameraBookmark = {
      id,
      label,
      centerX: center.x,
      centerY: center.y,
      zoom: this.targetZoom,
      yawRad: DEFAULT_YAW,
      pitchRad: isoElevation(this.proj),
    };
    this.bookmarks.set(id, bookmark);
    return bookmark;
  }

  goToBookmark(id: string): boolean {
    const bookmark = this.bookmarks.get(id);
    if (!bookmark) return false;
    this.focusWorldPoint(bookmark.centerX, bookmark.centerY, 0, bookmark.zoom);
    return true;
  }

  listBookmarks(): CameraBookmark[] {
    return [...this.bookmarks.values()];
  }

  /**
   * Frame the whole Guildhouse: the largest quantized zoom whose screen box (floor diamond, back-wall
   * art and slab) fits 94 % of the viewport, centred on that box.
   */
  resetView(immediate = false): void {
    const b = this.bounds;
    const top = gridToWorld(b.minGx, b.minGz, 0, this.proj);
    const left = gridToWorld(b.minGx, b.maxGz, 0, this.proj);
    const right = gridToWorld(b.maxGx, b.minGz, 0, this.proj);
    const bottom = gridToWorld(b.maxGx, b.maxGz, 0, this.proj);
    const box = {
      x0: left.x,
      x1: right.x,
      y0: Math.min(top.y, left.y, right.y) - FRAME_WALL_PX,
      y1: bottom.y + FRAME_SLAB_PX,
    };
    let fit = MIN_ZOOM;
    for (const step of [...ZOOM_STEPS].reverse()) {
      if ((box.x1 - box.x0) * step <= this.viewportW * 0.94 && (box.y1 - box.y0) * step <= this.viewportH * 0.94) {
        fit = step;
        break;
      }
    }
    const center = worldToGrid((box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2, this.proj);
    this.focusGridPoint(center.gx, center.gz, 0, fit);
    if (immediate) {
      this.tx = this.goalX;
      this.tz = this.goalZ;
      this.zoom = this.targetZoom;
      this.poseDirty = true;
    }
  }

  // ── keyboard ──────────────────────────────────────────────────────────────

  /** Release all held movement keys & Space-drag state (e.g. on blur or WebGL context loss). */
  clearHeldKeys(): void {
    this.heldKeys.clear();
    this.spaceHeld = false;
  }

  hasActiveInput(): boolean {
    return this.heldKeys.size > 0 || this.velocity.x !== 0 || this.velocity.z !== 0 ||
      this.tx !== this.goalX || this.tz !== this.goalZ || this.zoom !== this.targetZoom;
  }

  /** WASD / Arrow panning, `+`/`-` zoom and Space-drag, only while interactive & canvas hotkeys are allowed. */
  attachKeyboard(target: Window, isInteractive?: () => boolean, onInput?: () => void): () => void {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((isInteractive && !isInteractive()) || !isCanvasHotkeyAllowed(event)) {
        this.clearHeldKeys();
        return;
      }
      if (event.code === "Space") {
        this.spaceHeld = true;
        event.preventDefault();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (PAN_KEYS[event.code]) {
        this.heldKeys.add(event.code);
        event.preventDefault();
        onInput?.();
      } else if (event.key === "+" || event.key === "=") {
        this.zoomBy(1);
        event.preventDefault();
        onInput?.();
      } else if (event.key === "-" || event.key === "_") {
        this.zoomBy(-1);
        event.preventDefault();
        onInput?.();
      }
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.code === "Space") this.spaceHeld = false;
      this.heldKeys.delete(event.code);
    };
    const onBlur = (): void => {
      this.heldKeys.clear();
      this.spaceHeld = false;
    };
    target.addEventListener("keydown", onKeyDown);
    target.addEventListener("keyup", onKeyUp);
    target.addEventListener("blur", onBlur);
    return () => {
      target.removeEventListener("keydown", onKeyDown);
      target.removeEventListener("keyup", onKeyUp);
      target.removeEventListener("blur", onBlur);
    };
  }

  // ── frame ─────────────────────────────────────────────────────────────────

  /** Advance smoothing; returns true ONLY when the camera pose (target/zoom/viewport) changed. */
  update(dt: number, reduceMotion: boolean): boolean {
    if (this.heldKeys.size > 0) {
      let kx = 0;
      let ky = 0;
      for (const code of this.heldKeys) {
        const dir = PAN_KEYS[code];
        if (dir) {
          kx += dir[0];
          ky += dir[1];
        }
      }
      const speed = KEYBOARD_PAN_SPEED_PX * dt;
      const d = this.screenDeltaToGround(kx * speed, ky * speed);
      this.goalX = this.clampX(this.goalX + d.x);
      this.goalZ = this.clampZ(this.goalZ + d.z);
      if (reduceMotion) {
        this.tx = this.goalX;
        this.tz = this.goalZ;
      }
    }

    if (Math.hypot(this.velocity.x, this.velocity.z) > 0.05) {
      this.goalX = this.clampX(this.goalX + this.velocity.x * dt);
      this.goalZ = this.clampZ(this.goalZ + this.velocity.z * dt);
      const decay = Math.exp(-5 * dt);
      this.velocity = { x: this.velocity.x * decay, z: this.velocity.z * decay };
    } else if (this.velocity.x !== 0 || this.velocity.z !== 0) {
      this.velocity = { x: 0, z: 0 };
    }

    const instant = reduceMotion;
    const smooth = (current: number, goal: number, epsilon: number): number => {
      if (instant) return goal;
      const next = expSmooth(current, goal, CAMERA_FOLLOW_RATE, dt);
      return Math.abs(next - goal) < epsilon ? goal : next;
    };
    this.zoom = smooth(this.zoom, this.targetZoom, 1e-4);
    this.poseDirty = true;

    if (this.zoomAnchor) {
      const { ground, screen } = this.zoomAnchor;
      this.tx = this.goalX;
      this.tz = this.goalZ;
      this.pinGround(ground, screen.x, screen.y);
      if (this.zoom === this.targetZoom) this.zoomAnchor = null;
    } else {
      this.tx = smooth(this.tx, this.goalX, 1e-3);
      this.tz = smooth(this.tz, this.goalZ, 1e-3);
    }
    this.poseDirty = true;
    this.sync();

    const r = this.reported;
    const moved =
      !Number.isFinite(r.x) ||
      Math.abs(this.tx - r.x) > 1e-4 ||
      Math.abs(this.tz - r.z) > 1e-4 ||
      Math.abs(this.zoom - r.zoom) > 1e-4 ||
      this.viewportW !== r.w ||
      this.viewportH !== r.h;
    if (moved) {
      this.reported = { x: this.tx, z: this.tz, zoom: this.zoom, w: this.viewportW, h: this.viewportH };
    }
    return moved;
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private screenToWorldTuple(sx: number, sy: number): [number, number] {
    const center = gridToWorld(this.tx, this.tz, 0, this.proj);
    return [center.x + (sx - this.viewportW / 2) / this.zoom, center.y + (sy - this.viewportH / 2) / this.zoom];
  }

  /** Exact floor delta (scene units) for a screen delta: the inverse of the 2:1 projection. */
  private screenDeltaToGround(dxScreen: number, dyScreen: number, zoom = this.zoom): { x: number; z: number } {
    const z = Math.max(1e-3, zoom);
    const u = dxScreen / z / (this.proj.tileWidthPx / 2);
    const v = dyScreen / z / (this.proj.tileHeightPx / 2);
    return { x: (u + v) / 2, z: (v - u) / 2 };
  }

  /** Translate the target so the floor point `ground` sits under screen `(sx, sy)`. */
  private pinGround(ground: GridPoint, sx: number, sy: number): void {
    this.poseDirty = true;
    const now = this.screenToGround(sx, sy);
    this.tx = this.goalX = this.clampX(this.tx + (ground.gx - now.gx));
    this.tz = this.goalZ = this.clampZ(this.tz + (ground.gz - now.gz));
    this.poseDirty = true;
  }

  private clampX(x: number): number {
    return clamp(x, this.bounds.minGx - TARGET_MARGIN, this.bounds.maxGx + TARGET_MARGIN);
  }

  private clampZ(z: number): number {
    return clamp(z, this.bounds.minGz - TARGET_MARGIN, this.bounds.maxGz + TARGET_MARGIN);
  }
}

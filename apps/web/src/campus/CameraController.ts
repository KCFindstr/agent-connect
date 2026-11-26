/**
 * Smooth camera: drag/fling pan, quantized wheel zoom anchored at the cursor, pinch zoom,
 * WASD/Arrow panning gated by `isCanvasHotkeyAllowed`, Inspector-aware focus, bookmarks and
 * minimap viewport export.
 */
import type { Container } from "pixi.js";

import { isCanvasHotkeyAllowed } from "../hooks";
import { CAMERA_FOLLOW_RATE, DEFAULT_ZOOM, KEYBOARD_PAN_SPEED_PX, ZOOM_STEPS } from "./constants";
import { cameraOrigin, screenToWorld, worldToGrid, type CameraTransform, type IsoProjection } from "./IsoMath";
import { clamp, expSmooth } from "./SpringPhysics";
import type { CameraBookmark, CameraViewState, GridPoint, Vec2, WorldRect } from "./types";

const MIN_ZOOM = ZOOM_STEPS[0] ?? 0.55;
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1] ?? 2;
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

export class CameraController {
  private centerX = 0;
  private centerY = 0;
  private zoom = DEFAULT_ZOOM;
  private targetX = 0;
  private targetY = 0;
  private targetZoom = DEFAULT_ZOOM;
  private zoomAnchor: { world: Vec2; screen: Vec2 } | null = null;
  private velocity: Vec2 = { x: 0, y: 0 };
  private viewportW = 1;
  private viewportH = 1;
  /** Last transform reported by `update()`: detects immediate pans & resizes without firing on no-op refreshes (P2 #4). */
  private reportedX = NaN;
  private reportedY = NaN;
  private reportedZoom = NaN;
  private reportedVw = NaN;
  private reportedVh = NaN;
  private bounds: WorldRect = { x: -800, y: -200, width: 1600, height: 1000 };
  private readonly bookmarks = new Map<string, CameraBookmark>();
  private readonly heldKeys = new Set<string>();
  private spaceHeld = false;

  get transform(): CameraTransform {
    return {
      centerX: this.centerX,
      centerY: this.centerY,
      zoom: this.zoom,
      viewportWidth: this.viewportW,
      viewportHeight: this.viewportH,
    };
  }

  get viewState(): CameraViewState {
    return { centerX: this.centerX, centerY: this.centerY, zoom: this.zoom, viewportWidth: this.viewportW, viewportHeight: this.viewportH };
  }

  get isSpaceHeld(): boolean {
    return this.spaceHeld;
  }

  setViewport(width: number, height: number): void {
    this.viewportW = Math.max(1, width);
    this.viewportH = Math.max(1, height);
  }

  setWorldBounds(bounds: WorldRect): void {
    this.bounds = bounds;
    this.targetX = this.clampX(this.targetX);
    this.targetY = this.clampY(this.targetY);
  }

  screenToWorld(sx: number, sy: number): Vec2 {
    return screenToWorld(sx, sy, this.transform);
  }

  /** Visible world rectangle (for culling / off-screen freezing). */
  viewWorldRect(): WorldRect {
    const w = this.viewportW / this.zoom;
    const h = this.viewportH / this.zoom;
    return { x: this.centerX - w / 2, y: this.centerY - h / 2, width: w, height: h };
  }

  /** Viewport corners projected onto the floor (TL, TR, BR, BL) for the Minimap. */
  viewportGridCorners(proj: IsoProjection): [GridPoint, GridPoint, GridPoint, GridPoint] {
    const corner = (sx: number, sy: number): GridPoint => {
      const w = this.screenToWorld(sx, sy);
      return worldToGrid(w.x, w.y, proj);
    };
    return [corner(0, 0), corner(this.viewportW, 0), corner(this.viewportW, this.viewportH), corner(0, this.viewportH)];
  }

  // ── pan ───────────────────────────────────────────────────────────────────

  /** Drag-pan by a screen delta (applied immediately, no lag under the finger). */
  panBy(dxScreen: number, dyScreen: number): void {
    this.zoomAnchor = null;
    this.velocity = { x: 0, y: 0 };
    this.centerX = this.targetX = this.clampX(this.centerX - dxScreen / this.zoom);
    this.centerY = this.targetY = this.clampY(this.centerY - dyScreen / this.zoom);
  }

  /** Release momentum (screen px/s). */
  fling(vxScreen: number, vyScreen: number, reduceMotion: boolean): void {
    if (reduceMotion) return;
    this.velocity = { x: -vxScreen / this.zoom, y: -vyScreen / this.zoom };
  }

  // ── zoom ──────────────────────────────────────────────────────────────────

  /** Step through the quantized zoom levels, keeping the point under the cursor fixed. */
  zoomBy(steps: number, screenX = this.viewportW / 2, screenY = this.viewportH / 2): void {
    if (steps === 0) return;
    const index = clamp(nearestStepIndex(this.targetZoom) + Math.sign(steps) * Math.max(1, Math.round(Math.abs(steps))), 0, ZOOM_STEPS.length - 1);
    this.zoomTo(ZOOM_STEPS[index] ?? DEFAULT_ZOOM, screenX, screenY);
  }

  /** Continuous zoom (pinch); call `snapZoom()` on release. */
  setZoomContinuous(zoom: number, screenX: number, screenY: number): void {
    const world = this.screenToWorld(screenX, screenY);
    this.zoom = this.targetZoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    this.zoomAnchor = null;
    this.centerX = this.targetX = this.clampX(world.x - (screenX - this.viewportW / 2) / this.zoom);
    this.centerY = this.targetY = this.clampY(world.y - (screenY - this.viewportH / 2) / this.zoom);
  }

  get currentZoom(): number {
    return this.zoom;
  }

  snapZoom(screenX = this.viewportW / 2, screenY = this.viewportH / 2): void {
    this.zoomTo(ZOOM_STEPS[nearestStepIndex(this.zoom)] ?? DEFAULT_ZOOM, screenX, screenY);
  }

  private zoomTo(zoom: number, screenX: number, screenY: number): void {
    this.targetZoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    this.zoomAnchor = { world: this.screenToWorld(screenX, screenY), screen: { x: screenX, y: screenY } };
  }

  // ── focus & bookmarks ─────────────────────────────────────────────────────

  /**
   * Centre `(wx, wy)` inside the visible canvas area left of an open Inspector drawer
   * (`rightInsetPx` wide).
   */
  focusWorldPoint(wx: number, wy: number, rightInsetPx = 0, zoom?: number): void {
    if (zoom !== undefined) this.targetZoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    this.zoomAnchor = null;
    this.velocity = { x: 0, y: 0 };
    this.targetX = this.clampX(wx + rightInsetPx / (2 * this.targetZoom));
    this.targetY = this.clampY(wy);
  }

  saveBookmark(id: string, label: string | null = null): CameraBookmark {
    const bookmark: CameraBookmark = { id, label, centerX: this.targetX, centerY: this.targetY, zoom: this.targetZoom };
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

  /** Fit the whole Guildhouse (largest quantized zoom that fits). */
  resetView(immediate = false): void {
    const fit = Math.min(this.viewportW / Math.max(1, this.bounds.width), this.viewportH / Math.max(1, this.bounds.height)) * 0.94;
    const zoom = [...ZOOM_STEPS].reverse().find((step) => step <= fit) ?? MIN_ZOOM;
    this.focusWorldPoint(this.bounds.x + this.bounds.width / 2, this.bounds.y + this.bounds.height / 2, 0, zoom);
    if (immediate) {
      this.centerX = this.targetX;
      this.centerY = this.targetY;
      this.zoom = this.targetZoom;
    }
  }

  // ── keyboard ──────────────────────────────────────────────────────────────

  /** WASD / Arrow panning, `+`/`-` zoom and Space-drag, only while canvas hotkeys are allowed. */
  attachKeyboard(target: Window): () => void {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isCanvasHotkeyAllowed(event)) {
        this.heldKeys.clear();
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
      } else if (event.key === "+" || event.key === "=") {
        this.zoomBy(1);
      } else if (event.key === "-" || event.key === "_") {
        this.zoomBy(-1);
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

  /** Advance smoothing; returns true ONLY when the camera transform (`centerX`/`centerY`/`zoom`/`viewport`) changed. */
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
      const speed = (KEYBOARD_PAN_SPEED_PX / this.zoom) * dt;
      this.targetX = this.clampX(this.targetX + kx * speed);
      this.targetY = this.clampY(this.targetY + ky * speed);
      if (reduceMotion) {
        this.centerX = this.targetX;
        this.centerY = this.targetY;
      }
    }

    if (Math.hypot(this.velocity.x, this.velocity.y) > 4) {
      this.targetX = this.clampX(this.targetX + this.velocity.x * dt);
      this.targetY = this.clampY(this.targetY + this.velocity.y * dt);
      const decay = Math.exp(-5 * dt);
      this.velocity = { x: this.velocity.x * decay, y: this.velocity.y * decay };
    }

    const rate = reduceMotion ? Infinity : CAMERA_FOLLOW_RATE;
    const nextZoom = rate === Infinity ? this.targetZoom : expSmooth(this.zoom, this.targetZoom, rate, dt);
    if (Math.abs(nextZoom - this.targetZoom) < 1e-4) this.zoom = this.targetZoom;
    else this.zoom = nextZoom;

    if (this.zoomAnchor) {
      const { world, screen } = this.zoomAnchor;
      this.centerX = this.clampX(world.x - (screen.x - this.viewportW / 2) / this.zoom);
      this.centerY = this.clampY(world.y - (screen.y - this.viewportH / 2) / this.zoom);
      this.targetX = this.clampX(world.x - (screen.x - this.viewportW / 2) / this.targetZoom);
      this.targetY = this.clampY(world.y - (screen.y - this.viewportH / 2) / this.targetZoom);
      if (this.zoom === this.targetZoom) this.zoomAnchor = null;
    } else {
      const nx = rate === Infinity ? this.targetX : expSmooth(this.centerX, this.targetX, rate, dt);
      const ny = rate === Infinity ? this.targetY : expSmooth(this.centerY, this.targetY, rate, dt);
      this.centerX = Math.abs(nx - this.targetX) < 0.05 ? this.targetX : nx;
      this.centerY = Math.abs(ny - this.targetY) < 0.05 ? this.targetY : ny;
    }
    const moved =
      !Number.isFinite(this.reportedX) ||
      Math.abs(this.centerX - this.reportedX) > 1e-3 ||
      Math.abs(this.centerY - this.reportedY) > 1e-3 ||
      Math.abs(this.zoom - this.reportedZoom) > 1e-4 ||
      this.viewportW !== this.reportedVw ||
      this.viewportH !== this.reportedVh;
    if (moved) {
      this.reportedX = this.centerX;
      this.reportedY = this.centerY;
      this.reportedZoom = this.zoom;
      this.reportedVw = this.viewportW;
      this.reportedVh = this.viewportH;
    }
    return moved;
  }

  /** Apply to the world container with integer-snapped translation (crisp at fractional DPR). */
  apply(world: Container): void {
    const origin = cameraOrigin(this.transform);
    world.position.set(origin.x, origin.y);
    world.scale.set(this.zoom);
  }

  private clampX(x: number): number {
    return clamp(x, this.bounds.x, this.bounds.x + this.bounds.width);
  }

  private clampY(y: number): number {
    return clamp(y, this.bounds.y, this.bounds.y + this.bounds.height);
  }
}

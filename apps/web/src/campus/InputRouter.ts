/**
 * Pointer gesture state machine for the campus canvas.
 *
 * - middle / right drag, Space + drag, or a drag that starts on empty floor → camera pan (+ fling)
 * - primary press on a character (or an object in Build Mode) past the threshold → entity drag
 * - primary click → select / build commit
 * - two touch pointers → pinch zoom; wheel → quantized zoom at the cursor
 */
import type { CameraController } from "./CameraController";
import { DRAG_THRESHOLD_PX } from "./constants";
import type { CampusHitResult, Vec2 } from "./types";

export interface InputRouterHandlers {
  hitTest(sx: number, sy: number): CampusHitResult | null;
  /** Build Mode with an active placement draft (clicks commit, moves preview). */
  isBuildPlacing(): boolean;
  reduceMotion(): boolean;
  onPointerDown?(): void;
  onHover(sx: number, sy: number, hit: CampusHitResult | null): void;
  onClick(hit: CampusHitResult | null, sx: number, sy: number): void;
  /** Return true to take over the gesture as an entity drag. */
  onDragStart(hit: CampusHitResult, sx: number, sy: number): boolean;
  onDragMove(sx: number, sy: number, vx: number): void;
  onDragEnd(sx: number, sy: number, cancelled: boolean): void;
  onBuildMove(sx: number, sy: number): void;
  onBuildCommit(sx: number, sy: number): void;
}

type Gesture =
  | { kind: "idle" }
  | { kind: "pressing"; pointerId: number; start: Vec2; hit: CampusHitResult | null }
  | { kind: "panning"; pointerId: number }
  | { kind: "entity"; pointerId: number }
  | { kind: "pinching"; startDist: number; startZoom: number };

const WHEEL_NOTCH_PX = 40;

export class InputRouter {
  private gesture: Gesture = { kind: "idle" };
  private readonly pointers = new Map<number, Vec2>();
  private last: Vec2 = { x: 0, y: 0 };
  private velocity: Vec2 = { x: 0, y: 0 };
  private lastMoveAt = 0;
  private wheelAccumulator = 0;
  private wheelSnapTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly detach: () => void;

  constructor(
    private readonly element: HTMLElement,
    private readonly camera: CameraController,
    private readonly handlers: InputRouterHandlers,
  ) {
    const opts: AddEventListenerOptions = { passive: false };
    const down = (e: PointerEvent): void => this.onPointerDown(e);
    const move = (e: PointerEvent): void => this.onPointerMove(e);
    const up = (e: PointerEvent): void => this.onPointerUp(e, false);
    const cancel = (e: PointerEvent): void => this.onPointerUp(e, true);
    const leave = (): void => {
      if (this.gesture.kind === "idle") this.handlers.onHover(-1, -1, null);
    };
    const wheel = (e: WheelEvent): void => this.onWheel(e);
    const menu = (e: Event): void => e.preventDefault();
    element.addEventListener("pointerdown", down, opts);
    element.addEventListener("pointermove", move, opts);
    element.addEventListener("pointerup", up, opts);
    element.addEventListener("pointercancel", cancel, opts);
    element.addEventListener("pointerleave", leave);
    element.addEventListener("wheel", wheel, opts);
    element.addEventListener("contextmenu", menu);
    this.detach = () => {
      element.removeEventListener("pointerdown", down);
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", up);
      element.removeEventListener("pointercancel", cancel);
      element.removeEventListener("pointerleave", leave);
      element.removeEventListener("wheel", wheel);
      element.removeEventListener("contextmenu", menu);
    };
  }

  /** Abort any in-flight gesture (e.g. on Escape or context loss). */
  cancel(): void {
    if (this.gesture.kind === "entity") this.handlers.onDragEnd(this.last.x, this.last.y, true);
    this.gesture = { kind: "idle" };
    this.pointers.clear();
  }

  destroy(): void {
    this.cancel();
    if (this.wheelSnapTimer !== null) clearTimeout(this.wheelSnapTimer);
    this.detach();
  }

  private local(e: { clientX: number; clientY: number }): Vec2 {
    const rect = this.element.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  private onPointerDown(e: PointerEvent): void {
    const p = this.local(e);
    this.pointers.set(e.pointerId, p);
    this.element.setPointerCapture?.(e.pointerId);
    this.last = p;
    this.velocity = { x: 0, y: 0 };
    this.lastMoveAt = performance.now();

    this.handlers.onPointerDown?.();
    this.handlers.onHover(-1, -1, null);
    if (e.pointerType === "touch" && this.pointers.size === 2) {
      if (this.gesture.kind === "entity") this.handlers.onDragEnd(p.x, p.y, true);
      const [a, b] = [...this.pointers.values()];
      if (a && b) {
        this.gesture = { kind: "pinching", startDist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), startZoom: this.camera.currentZoom };
      }
      return;
    }
    if (this.pointers.size > 1) return;
    if (e.button === 1 || e.button === 2 || this.camera.isSpaceHeld) {
      e.preventDefault();
      this.gesture = { kind: "panning", pointerId: e.pointerId };
      return;
    }
    if (e.button !== 0) return;
    this.gesture = { kind: "pressing", pointerId: e.pointerId, start: p, hit: this.handlers.hitTest(p.x, p.y) };
  }

  private onPointerMove(e: PointerEvent): void {
    const p = this.local(e);
    const now = performance.now();
    const dtMs = Math.max(1, now - this.lastMoveAt);
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, p);
    const dx = p.x - this.last.x;
    const dy = p.y - this.last.y;
    const g = this.gesture;

    switch (g.kind) {
      case "idle":
        if (this.handlers.isBuildPlacing()) this.handlers.onBuildMove(p.x, p.y);
        if (e.pointerType !== "touch" && e.buttons === 0) {
          this.handlers.onHover(p.x, p.y, this.handlers.hitTest(p.x, p.y));
        } else {
          this.handlers.onHover(-1, -1, null);
        }
        break;
      case "pinching": {
        const [a, b] = [...this.pointers.values()];
        if (!a || !b) break;
        const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        this.camera.setZoomContinuous(g.startZoom * (dist / g.startDist), mid.x, mid.y);
        break;
      }
      case "panning":
        if (e.pointerId !== g.pointerId) break;
        this.camera.panBy(dx, dy);
        this.velocity = { x: (dx / dtMs) * 1000, y: (dy / dtMs) * 1000 };
        break;
      case "pressing": {
        if (e.pointerId !== g.pointerId) break;
        if (Math.hypot(p.x - g.start.x, p.y - g.start.y) < DRAG_THRESHOLD_PX) break;
        if (g.hit && g.hit.kind !== "tile" && this.handlers.onDragStart(g.hit, p.x, p.y)) {
          this.gesture = { kind: "entity", pointerId: g.pointerId };
          this.handlers.onDragMove(p.x, p.y, 0);
        } else if (this.handlers.isBuildPlacing()) {
          this.gesture = { kind: "idle" };
        } else {
          this.gesture = { kind: "panning", pointerId: g.pointerId };
          this.camera.panBy(p.x - g.start.x, p.y - g.start.y);
        }
        break;
      }
      case "entity":
        if (e.pointerId !== g.pointerId) break;
        this.handlers.onDragMove(p.x, p.y, (dx / dtMs) * 1000);
        break;
    }
    if (this.handlers.isBuildPlacing() && g.kind !== "idle") this.handlers.onBuildMove(p.x, p.y);
    this.last = p;
    this.lastMoveAt = now;
  }

  private onPointerUp(e: PointerEvent, cancelled: boolean): void {
    const p = this.local(e);
    this.pointers.delete(e.pointerId);
    this.element.releasePointerCapture?.(e.pointerId);
    const g = this.gesture;
    switch (g.kind) {
      case "pinching":
        if (this.pointers.size < 2) {
          this.camera.snapZoom(p.x, p.y);
          this.gesture = { kind: "idle" };
        }
        return;
      case "pressing":
        if (e.pointerId !== g.pointerId) return;
        this.gesture = { kind: "idle" };
        if (cancelled) return;
        if (this.handlers.isBuildPlacing()) this.handlers.onBuildCommit(p.x, p.y);
        else this.handlers.onClick(g.hit, p.x, p.y);
        return;
      case "panning":
        if (e.pointerId !== g.pointerId) return;
        this.gesture = { kind: "idle" };
        if (!cancelled && performance.now() - this.lastMoveAt < 80) {
          this.camera.fling(this.velocity.x, this.velocity.y, this.handlers.reduceMotion());
        }
        return;
      case "entity":
        if (e.pointerId !== g.pointerId) return;
        this.gesture = { kind: "idle" };
        this.handlers.onDragEnd(p.x, p.y, cancelled);
        return;
      case "idle":
        return;
    }
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    const p = this.local(e);
    if (e.ctrlKey) {
      // Trackpad pinch arrives as ctrl+wheel with small deltas: zoom continuously, snap later.
      this.camera.setZoomContinuous(this.camera.currentZoom * Math.exp(-e.deltaY * 0.01), p.x, p.y);
      if (this.wheelSnapTimer !== null) clearTimeout(this.wheelSnapTimer);
      this.wheelSnapTimer = setTimeout(() => {
        this.wheelSnapTimer = null;
        this.camera.snapZoom(p.x, p.y);
      }, 180);
      return;
    }
    const delta = e.deltaMode === 1 ? e.deltaY * WHEEL_NOTCH_PX : e.deltaY;
    this.wheelAccumulator += delta;
    if (Math.abs(this.wheelAccumulator) < WHEEL_NOTCH_PX) return;
    const steps = -Math.sign(this.wheelAccumulator);
    this.wheelAccumulator = 0;
    this.camera.zoomBy(steps, p.x, p.y);
  }
}

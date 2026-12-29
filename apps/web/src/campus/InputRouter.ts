/**
 * Pointer gesture state machine for the 2.5D campus canvas (fixed isometric camera, no orbit).
 *
 * - middle drag, right drag, Space + drag, or a drag that starts on empty floor → camera pan (+ fling)
 * - primary press on a character (furniture or a carpet in Build Mode) past the threshold → entity drag
 * - primary click → select / build commit
 * - two touch pointers → pinch zoom; wheel → quantized zoom at the cursor, Shift + wheel → sideways pan
 */
import type { ProjectId, SeatId } from "@acr/shared-types";

import { isTouchMenuRequest } from "../hooks/touchMenu";
import type { CameraController } from "./CameraController";
import { DRAG_THRESHOLD_PX } from "./constants";
import type { CampusHitResult, Vec2 } from "./types";

export interface InputRouterHandlers {
  /** False while the renderer is booting, context-lost, restoring, or failed (suspends all input). */
  isInteractive?(): boolean;
  /** `touch`: a finger is pressing, so thin targets such as carpet edges reach further. */
  hitTest(sx: number, sy: number, touch?: boolean): CampusHitResult | null;
  onSeatContextMenu?(seatId: SeatId, clientX: number, clientY: number): void;
  /** Return false when no menu opens here (Build Mode moves carpets instead). */
  onProjectContextMenu?(projectId: ProjectId, clientX: number, clientY: number): boolean | void;
  /** Build Mode with an active placement draft (clicks commit, moves preview). */
  isBuildPlacing(): boolean;
  /** Build Mode with an active floor-brush draft (primary press/drag paints one atomic stroke). */
  isTileBrushing?(): boolean;
  reduceMotion(): boolean;
  onPointerDown?(): void;
  onCameraGestureMove?(): void;
  onHover(sx: number, sy: number, hit: CampusHitResult | null): void;
  onClick(hit: CampusHitResult | null, sx: number, sy: number): void;
  /** Return true to take over the gesture as an entity drag (`start` is the original pointer-down position). */
  onDragStart(hit: CampusHitResult, sx: number, sy: number, start?: Vec2): boolean;
  onDragMove(sx: number, sy: number, vx: number): void;
  onDragEnd(sx: number, sy: number, cancelled: boolean): void;
  /** Return true to take over the gesture as an exclusive floor-brush stroke. */
  onTileBrushStart?(sx: number, sy: number): boolean;
  onTileBrushMove?(sx: number, sy: number): void;
  onTileBrushEnd?(sx: number, sy: number, cancelled: boolean): void;
  onBuildMove(sx: number, sy: number): void;
  onBuildCommit(sx: number, sy: number): void;
}

type Gesture =
  | { kind: "idle" }
  | { kind: "pressing"; pointerId: number; start: Vec2; hit: CampusHitResult | null }
  | { kind: "panning"; pointerId: number }
  | { kind: "entity"; pointerId: number }
  | { kind: "tile_brush"; pointerId: number }
  | { kind: "pinching"; startDist: number; startZoom: number; lastMid: Vec2 };

const WHEEL_NOTCH_PX = 40;

export class InputRouter {
  private gesture: Gesture = { kind: "idle" };
  private rightPress: { pointerId: number; start: Vec2; openMenu?: () => void } | null = null;
  private rightDrag = false;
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
    const lostCapture = (e: PointerEvent): void => this.onLostPointerCapture(e);
    const leave = (): void => {
      if (this.gesture.kind === "idle") this.handlers.onHover(-1, -1, null);
    };
    const wheel = (e: WheelEvent): void => this.onWheel(e);
    const menu = (e: MouseEvent): void => this.onContextMenu(e);
    element.addEventListener("pointerdown", down, opts);
    element.addEventListener("pointermove", move, opts);
    element.addEventListener("pointerup", up, opts);
    element.addEventListener("pointercancel", cancel, opts);
    element.addEventListener("lostpointercapture", lostCapture);
    element.addEventListener("pointerleave", leave);
    element.addEventListener("wheel", wheel, opts);
    element.addEventListener("contextmenu", menu);
    this.detach = () => {
      element.removeEventListener("pointerdown", down);
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", up);
      element.removeEventListener("pointercancel", cancel);
      element.removeEventListener("lostpointercapture", lostCapture);
      element.removeEventListener("pointerleave", leave);
      element.removeEventListener("wheel", wheel);
      element.removeEventListener("contextmenu", menu);
    };
  }

  /** Abort any in-flight gesture, release tracked pointer captures, and clear queued wheel snap timers. */
  cancel(): void {
    this.rightPress = null;
    this.rightDrag = false;
    const prev = this.gesture;
    const trackedPointers = [...this.pointers.keys()];
    this.gesture = { kind: "idle" };
    this.pointers.clear();
    if (this.wheelSnapTimer !== null) {
      clearTimeout(this.wheelSnapTimer);
      this.wheelSnapTimer = null;
    }
    this.wheelAccumulator = 0;
    for (const pointerId of trackedPointers) {
      try {
        this.element.releasePointerCapture?.(pointerId);
      } catch {
        // Ignore if capture was already released or unavailable.
      }
    }
    if (prev.kind === "entity") this.handlers.onDragEnd(this.last.x, this.last.y, true);
    if (prev.kind === "tile_brush") this.handlers.onTileBrushEnd?.(this.last.x, this.last.y, true);
  }

  destroy(): void {
    this.cancel();
    if (this.wheelSnapTimer !== null) clearTimeout(this.wheelSnapTimer);
    this.detach();
  }

  hasActiveGesture(): boolean {
    return this.gesture.kind === "panning" || this.gesture.kind === "pinching";
  }

  private local(e: { clientX: number; clientY: number }): Vec2 {
    const rect = this.element.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  private onContextMenu(e: MouseEvent): void {
    const longPress = isTouchMenuRequest(e);
    // A long press that opens nothing stays an ordinary touch, so a slow tap still selects or places.
    if (!longPress) e.preventDefault();
    if (this.rightDrag || (this.handlers.isInteractive && !this.handlers.isInteractive())) return;
    if (longPress ? this.gesture.kind !== "pressing" || this.handlers.isBuildPlacing() : (e as Partial<PointerEvent>).pointerType === "touch") return;
    const point = this.local(e);
    const hit = this.handlers.hitTest(point.x, point.y);
    let open: (() => boolean | void) | null = null;
    if (hit?.kind === "seat") {
      open = () => this.handlers.onSeatContextMenu?.(hit.seatId, e.clientX, e.clientY);
    } else if (hit?.kind === "pod_rug") {
      open = () => this.handlers.onProjectContextMenu?.(hit.projectId, e.clientX, e.clientY);
    }
    if (!open) return;
    // Some platforms emit contextmenu on press. Wait for release so a right drag can still pan.
    if (this.rightPress) this.rightPress.openMenu = open;
    else if (open() !== false) e.preventDefault();
  }

  private onPointerDown(e: PointerEvent): void {
    if (this.gesture.kind === "pinching") return;
    if (this.gesture.kind === "tile_brush" && e.pointerId !== this.gesture.pointerId) return;
    if (this.handlers.isInteractive && !this.handlers.isInteractive()) return;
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
        this.gesture = {
          kind: "pinching",
          startDist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
          startZoom: this.camera.currentZoom,
          lastMid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        };
      }
      return;
    }
    if (this.pointers.size > 1) return;
    this.rightDrag = false;
    if (e.button === 2) this.rightPress = { pointerId: e.pointerId, start: p };
    if (e.button === 1 || e.button === 2 || this.camera.isSpaceHeld) {
      e.preventDefault();
      this.gesture = { kind: "panning", pointerId: e.pointerId };
      return;
    }
    if (e.button !== 0) return;
    if (this.handlers.isTileBrushing?.() && this.handlers.onTileBrushStart?.(p.x, p.y)) {
      this.gesture = { kind: "tile_brush", pointerId: e.pointerId };
      return;
    }
    this.gesture = { kind: "pressing", pointerId: e.pointerId, start: p, hit: this.handlers.hitTest(p.x, p.y, e.pointerType === "touch") };
  }

  private onPointerMove(e: PointerEvent): void {
    if (this.gesture.kind === "tile_brush" && e.pointerId !== this.gesture.pointerId) return;
    if (this.handlers.isInteractive && !this.handlers.isInteractive()) return;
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
        if (!this.pointers.has(e.pointerId)) return;
        const [a, b] = [...this.pointers.values()];
        if (!a || !b) break;
        const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        this.camera.pinchZoom(g.startZoom * (dist / g.startDist), g.lastMid.x, g.lastMid.y, mid.x, mid.y);
        g.lastMid = mid;
        this.handlers.onCameraGestureMove?.();
        break;
      }
      case "panning":
        if (e.pointerId !== g.pointerId) return;
        if (this.rightPress?.pointerId === e.pointerId) {
          const start = this.rightPress.start;
          if (Math.hypot(p.x - start.x, p.y - start.y) >= DRAG_THRESHOLD_PX) this.rightDrag = true;
          if (!this.rightDrag) return;
        }
        this.camera.panBy(dx, dy);
        this.velocity = { x: (dx / dtMs) * 1000, y: (dy / dtMs) * 1000 };
        this.handlers.onCameraGestureMove?.();
        break;
      case "pressing": {
        if (e.pointerId !== g.pointerId) break;
        if (Math.hypot(p.x - g.start.x, p.y - g.start.y) < DRAG_THRESHOLD_PX) break;
        if (g.hit && g.hit.kind !== "tile" && this.handlers.onDragStart(g.hit, p.x, p.y, g.start)) {
          this.gesture = { kind: "entity", pointerId: g.pointerId };
          this.handlers.onDragMove(p.x, p.y, 0);
        } else if (this.handlers.isBuildPlacing()) {
          this.gesture = { kind: "idle" };
        } else {
          this.gesture = { kind: "panning", pointerId: g.pointerId };
          this.camera.panBy(p.x - g.start.x, p.y - g.start.y);
          this.handlers.onCameraGestureMove?.();
        }
        break;
      }
      case "entity":
        if (e.pointerId !== g.pointerId) break;
        this.handlers.onDragMove(p.x, p.y, (dx / dtMs) * 1000);
        break;
      case "tile_brush":
        if (e.pointerId !== g.pointerId) break;
        this.handlers.onTileBrushMove?.(p.x, p.y);
        break;
    }
    if (this.handlers.isBuildPlacing() && g.kind !== "idle" && g.kind !== "tile_brush") {
      this.handlers.onBuildMove(p.x, p.y);
    }
    this.last = p;
    this.lastMoveAt = now;
  }

  private onLostPointerCapture(e: PointerEvent): void {
    if (this.gesture.kind === "tile_brush" && e.pointerId !== this.gesture.pointerId) return;
    if (this.gesture.kind === "idle" && !this.pointers.has(e.pointerId)) return;
    this.onPointerUp(e, true, true);
  }

  private onPointerUp(e: PointerEvent, cancelled: boolean, fromLostCapture = false): void {
    if (this.gesture.kind === "tile_brush" && e.pointerId !== this.gesture.pointerId) return;
    const p = this.local(e);
    const interactive = this.handlers.isInteractive ? this.handlers.isInteractive() : true;
    const effectiveCancel = cancelled || !interactive;
    const rightPress = this.rightPress;
    if (rightPress?.pointerId === e.pointerId) {
      this.rightPress = null;
      this.rightDrag ||= effectiveCancel || Math.hypot(p.x - rightPress.start.x, p.y - rightPress.start.y) >= DRAG_THRESHOLD_PX;
      if (!this.rightDrag) rightPress.openMenu?.();
    }
    this.pointers.delete(e.pointerId);
    if (!fromLostCapture) {
      try {
        this.element.releasePointerCapture?.(e.pointerId);
      } catch {
        // Ignore if capture was already released or unavailable.
      }
    }
    const g = this.gesture;
    switch (g.kind) {
      case "pinching":
        if (this.pointers.size < 2) {
          // Anchor snapZoom on the last two-finger midpoint rather than whichever single finger lifted.
          if (!effectiveCancel) this.camera.snapZoom(g.lastMid.x, g.lastMid.y);
          this.gesture = { kind: "idle" };
        }
        return;
      case "pressing":
        if (e.pointerId !== g.pointerId) return;
        this.gesture = { kind: "idle" };
        if (effectiveCancel) return;
        if (this.handlers.isBuildPlacing()) this.handlers.onBuildCommit(p.x, p.y);
        else this.handlers.onClick(g.hit, p.x, p.y);
        return;
      case "panning":
        if (e.pointerId !== g.pointerId) return;
        this.gesture = { kind: "idle" };
        if (!effectiveCancel && (!rightPress || this.rightDrag) && performance.now() - this.lastMoveAt < 80) {
          this.camera.fling(this.velocity.x, this.velocity.y, this.handlers.reduceMotion());
        }
        return;
      case "entity":
        if (e.pointerId !== g.pointerId) return;
        this.gesture = { kind: "idle" };
        this.handlers.onDragEnd(p.x, p.y, effectiveCancel);
        return;
      case "tile_brush":
        if (e.pointerId !== g.pointerId) return;
        this.gesture = { kind: "idle" };
        this.handlers.onTileBrushEnd?.(p.x, p.y, effectiveCancel);
        return;
      case "idle":
        return;
    }
  }

  private onWheel(e: WheelEvent): void {
    if (this.handlers.isInteractive && !this.handlers.isInteractive()) return;
    e.preventDefault();
    const p = this.local(e);
    if (e.ctrlKey) {
      // Trackpad pinch arrives as ctrl+wheel with small deltas: zoom continuously, snap later.
      this.camera.setZoomContinuous(this.camera.currentZoom * Math.exp(-e.deltaY * 0.01), p.x, p.y);
      if (this.wheelSnapTimer !== null) clearTimeout(this.wheelSnapTimer);
      this.wheelSnapTimer = setTimeout(() => {
        this.wheelSnapTimer = null;
        if (this.handlers.isInteractive && !this.handlers.isInteractive()) return;
        this.camera.snapZoom(p.x, p.y);
      }, 180);
      return;
    }
    const delta = e.deltaMode === 1 ? e.deltaY * WHEEL_NOTCH_PX : e.deltaY;
    if (e.shiftKey) {
      // Shift + wheel pans sideways (browsers may report the shifted wheel on `deltaX`).
      const sideways = delta !== 0 ? delta : e.deltaMode === 1 ? e.deltaX * WHEEL_NOTCH_PX : e.deltaX;
      this.camera.panBy(-sideways, 0);
      return;
    }
    this.wheelAccumulator += delta;
    if (Math.abs(this.wheelAccumulator) < WHEEL_NOTCH_PX) return;
    const steps = -Math.sign(this.wheelAccumulator);
    this.wheelAccumulator = 0;
    this.camera.zoomBy(steps, p.x, p.y);
  }
}

/**
 * Pure gesture state machine for `ImageRegionAnnotator`.
 * Keeps box/pin drawing strictly in normalized image coordinates, cancels in-flight drags when
 * zoom/pan transforms change, and blocks annotation from the moment a second touch finger lands
 * until every touch finger has lifted so two-finger pinch never drops accidental boxes or pins.
 */
import type { NormalizedImagePoint, NormalizedImageRect } from "../inspector/composer/drafts";
import { clientPointToNormalized } from "./imageAnnotationCanvas";

export type AnnotateMode = "box" | "pin";

export interface OverlayBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface AnnotationDrag {
  mode: AnnotateMode;
  pointerId: number;
  startNorm: NormalizedImagePoint;
  currentNorm: NormalizedImagePoint;
}

export interface AnnotationGestureState {
  drag: AnnotationDrag | null;
  gestureBlocked: boolean;
}

export type CompletedAnnotationGesture =
  | { shape: "box"; rect: NormalizedImageRect }
  | { shape: "pin"; point: NormalizedImagePoint };

export const INITIAL_ANNOTATION_GESTURE: AnnotationGestureState = {
  drag: null,
  gestureBlocked: false,
};

function clampClientToBounds(clientX: number, clientY: number, bounds: OverlayBounds): NormalizedImagePoint {
  return {
    x: Math.min(bounds.right, Math.max(bounds.left, clientX)),
    y: Math.min(bounds.bottom, Math.max(bounds.top, clientY)),
  };
}

/** Computes a normalized box from normalized start/end points, requiring `minDragPx` at current display size. */
export function normalizeNormalizedBoxDrag(
  startNorm: NormalizedImagePoint,
  endNorm: NormalizedImagePoint,
  bounds: Pick<OverlayBounds, "width" | "height">,
  minDragPx = 8,
): NormalizedImageRect | null {
  if (bounds.width <= 0 || bounds.height <= 0) return null;
  const width = Math.abs(endNorm.x - startNorm.x);
  const height = Math.abs(endNorm.y - startNorm.y);
  if (width * bounds.width + 1e-9 < minDragPx || height * bounds.height + 1e-9 < minDragPx || !width || !height) {
    return null;
  }
  return {
    x: Math.min(startNorm.x, endNorm.x),
    y: Math.min(startNorm.y, endNorm.y),
    width,
    height,
  };
}

export function beginAnnotationDrag(
  state: AnnotationGestureState,
  input: {
    annotating: boolean;
    mode: AnnotateMode;
    pointerId: number;
    button: number;
    clientX: number;
    clientY: number;
    bounds: OverlayBounds;
  },
): { state: AnnotationGestureState; started: boolean } {
  if (!input.annotating || state.gestureBlocked || input.button !== 0 || state.drag !== null) {
    return { state, started: false };
  }
  const clamped = clampClientToBounds(input.clientX, input.clientY, input.bounds);
  const startNorm = clientPointToNormalized(clamped.x, clamped.y, input.bounds);
  if (!startNorm) return { state, started: false };
  return {
    state: {
      ...state,
      drag: {
        mode: input.mode,
        pointerId: input.pointerId,
        startNorm,
        currentNorm: startNorm,
      },
    },
    started: true,
  };
}

export function moveAnnotationDrag(
  state: AnnotationGestureState,
  input: {
    pointerId: number;
    clientX: number;
    clientY: number;
    bounds: OverlayBounds;
  },
): AnnotationGestureState {
  if (state.gestureBlocked || !state.drag || state.drag.pointerId !== input.pointerId) {
    return state;
  }
  const clamped = clampClientToBounds(input.clientX, input.clientY, input.bounds);
  const currentNorm = clientPointToNormalized(clamped.x, clamped.y, input.bounds) ?? state.drag.currentNorm;
  return {
    ...state,
    drag: { ...state.drag, currentNorm },
  };
}

export function finishAnnotationDrag(
  state: AnnotationGestureState,
  input: {
    pointerId: number;
    clientX: number;
    clientY: number;
    bounds: OverlayBounds;
    minDragPx?: number;
  },
): { state: AnnotationGestureState; completed: CompletedAnnotationGesture | null } {
  const drag = state.drag;
  if (state.gestureBlocked || !drag || drag.pointerId !== input.pointerId) {
    return { state: drag?.pointerId === input.pointerId ? { ...state, drag: null } : state, completed: null };
  }
  const nextState: AnnotationGestureState = { ...state, drag: null };
  const clamped = clampClientToBounds(input.clientX, input.clientY, input.bounds);
  const endNorm = clientPointToNormalized(clamped.x, clamped.y, input.bounds);
  if (!endNorm) return { state: nextState, completed: null };
  if (drag.mode === "box") {
    const rect = normalizeNormalizedBoxDrag(drag.startNorm, endNorm, input.bounds, input.minDragPx ?? 8);
    return { state: nextState, completed: rect ? { shape: "box", rect } : null };
  }
  return { state: nextState, completed: { shape: "pin", point: endNorm } };
}

/** Invoked when a second touch finger (or Safari pinch gesture) starts: cancels drag and blocks until all lift. */
export function interruptAnnotationByMultiTouch(state: AnnotationGestureState): {
  state: AnnotationGestureState;
  cancelledPointerId: number | null;
} {
  return {
    state: { drag: null, gestureBlocked: true },
    cancelledPointerId: state.drag?.pointerId ?? null,
  };
}

/** Invoked once every touch finger (and Safari pinch gesture) has lifted. */
export function releaseMultiTouchBlock(state: AnnotationGestureState): AnnotationGestureState {
  return state.gestureBlocked ? { ...state, gestureBlocked: false } : state;
}

/** Cancels any active drag without engaging the multi-touch block (e.g. wheel zoom mid-drag). */
export function cancelAnnotationDrag(state: AnnotationGestureState): {
  state: AnnotationGestureState;
  cancelledPointerId: number | null;
} {
  if (!state.drag) return { state, cancelledPointerId: null };
  return {
    state: { ...state, drag: null },
    cancelledPointerId: state.drag.pointerId,
  };
}

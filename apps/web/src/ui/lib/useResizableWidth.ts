import type { KeyboardEvent, PointerEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useLatestRef } from "./useLatestRef";

export interface ResizableWidthOptions {
  initial: number;
  min: number;
  max: number;
  /** Pixels per arrow-key press. */
  step?: number;
  /** When true, idle width always follows `initial` (so clamped commits never leave a stale drag start). */
  controlled?: boolean;
  /** Called on every width change (live during drag and on keyboard steps). */
  onChange?: (width: number) => void;
  /** Called once when a pointer drag finishes with a new width or a keyboard step commits. */
  onCommit?: (width: number) => void;
}

export interface ResizeHandleProps {
  "data-dragging"?: "true";
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
  onLostPointerCapture: (event: PointerEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

export interface ResizableWidth {
  width: number;
  dragging: boolean;
  handleProps: ResizeHandleProps;
}

export interface ActiveResizeDrag {
  pointerId: number;
  startX: number;
  startWidth: number;
  lastWidth: number;
}

export function clampResizableWidth(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

export function beginResizeDrag(
  currentDrag: ActiveResizeDrag | null,
  pointer: { pointerId: number; pointerType: string; button: number; clientX: number },
  currentWidth: number,
): ActiveResizeDrag | null {
  if (currentDrag !== null) return null;
  if (pointer.pointerType === "mouse" && pointer.button !== 0) return null;
  return {
    pointerId: pointer.pointerId,
    startX: pointer.clientX,
    startWidth: currentWidth,
    lastWidth: currentWidth,
  };
}

export function stepResizeDrag(
  currentDrag: ActiveResizeDrag | null,
  pointer: { pointerId: number; clientX: number },
  min: number,
  max: number,
): number | null {
  if (!currentDrag || pointer.pointerId !== currentDrag.pointerId) return null;
  const next = clampResizableWidth(currentDrag.startWidth + (currentDrag.startX - pointer.clientX), min, max);
  currentDrag.lastWidth = next;
  return next;
}

export function finishResizeDrag(
  currentDrag: ActiveResizeDrag | null,
  pointerId: number,
): { ended: true; commitWidth: number | null } | { ended: false } {
  if (!currentDrag || pointerId !== currentDrag.pointerId) return { ended: false };
  return {
    ended: true,
    commitWidth: currentDrag.lastWidth !== currentDrag.startWidth ? currentDrag.lastWidth : null,
  };
}

/** Width state for a left-edge resize handle (dragging left widens the panel). */
export function useResizableWidth({
  initial,
  min,
  max,
  step = 24,
  controlled = false,
  onChange,
  onCommit,
}: ResizableWidthOptions): ResizableWidth {
  const [rawWidth, setRawWidth] = useState(initial);
  const [dragging, setDragging] = useState(false);
  const width = clampResizableWidth(controlled && !dragging ? initial : rawWidth, min, max);
  const widthRef = useRef(width);
  widthRef.current = width;
  const dragRef = useRef<ActiveResizeDrag | null>(null);
  const onChangeRef = useLatestRef(onChange);
  const onCommitRef = useLatestRef(onCommit);

  useEffect(() => {
    if (!dragRef.current) setRawWidth(initial);
  }, [initial]);

  useEffect(() => {
    return () => {
      dragRef.current = null;
    };
  }, []);

  const applyWidth = useCallback(
    (next: number, commitFinal: boolean): number => {
      const clamped = clampResizableWidth(next, min, max);
      widthRef.current = clamped;
      setRawWidth(clamped);
      onChangeRef.current?.(clamped);
      if (commitFinal) onCommitRef.current?.(clamped);
      return clamped;
    },
    [min, max, onChangeRef, onCommitRef],
  );

  const endDrag = (event: PointerEvent<HTMLElement>): void => {
    const result = finishResizeDrag(dragRef.current, event.pointerId);
    if (!result.ended) return;
    dragRef.current = null;
    setDragging(false);
    if (controlled) {
      const settled = clampResizableWidth(initial, min, max);
      widthRef.current = settled;
      setRawWidth(settled);
    }
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
    if (result.commitWidth !== null) {
      onCommitRef.current?.(result.commitWidth);
    }
  };

  const handleProps: ResizeHandleProps = {
    ...(dragging ? { "data-dragging": "true" as const } : {}),
    onPointerDown: (event) => {
      const started = beginResizeDrag(dragRef.current, event, widthRef.current);
      if (!started) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      dragRef.current = started;
      setDragging(true);
    },
    onPointerMove: (event) => {
      const next = stepResizeDrag(dragRef.current, event, min, max);
      if (next === null) return;
      applyWidth(next, false);
    },
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onLostPointerCapture: endDrag,
    onKeyDown: (event) => {
      const current = widthRef.current;
      const delta: Partial<Record<string, number>> = {
        ArrowLeft: step,
        ArrowRight: -step,
        Home: min - current,
        End: max - current,
      };
      const change = delta[event.key];
      if (change === undefined) return;
      event.preventDefault();
      applyWidth(current + change, true);
    },
  };

  return { width, dragging, handleProps };
}

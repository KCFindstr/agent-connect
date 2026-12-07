/** Pointer / keyboard drag for a workbench column divider, throttled to one move per animation frame. */
import type { KeyboardEvent, PointerEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import type { ResizeHandleProps } from "../../ui/lib/useResizableWidth";
import { WORKBENCH_DIVIDER_KEY_STEP_PX } from "./workbenchChrome";

export interface DividerDragOptions {
  /** Live pixel width of the pane left of the divider. */
  getLeftWidth: () => number;
  /** Ask for the left pane to be `leftWidthPx` wide; the layout clamps it. */
  onMoveTo: (leftWidthPx: number) => void;
  onDraggingChange?: (dragging: boolean) => void;
}

interface ActiveDrag {
  pointerId: number;
  startX: number;
  startLeft: number;
}

export function useDividerDrag({ getLeftWidth, onMoveTo, onDraggingChange }: DividerDragOptions): { dragging: boolean; handleProps: ResizeHandleProps } {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<ActiveDrag | null>(null);
  const frameRef = useRef<number | null>(null);
  const pendingXRef = useRef(0);
  const callbacks = useRef({ getLeftWidth, onMoveTo, onDraggingChange });
  callbacks.current = { getLeftWidth, onMoveTo, onDraggingChange };

  const flush = useCallback((): void => {
    frameRef.current = null;
    const drag = dragRef.current;
    if (drag) callbacks.current.onMoveTo(drag.startLeft + (pendingXRef.current - drag.startX));
  }, []);

  useEffect(
    () => () => {
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      if (dragRef.current) callbacks.current.onDraggingChange?.(false);
    },
    [],
  );

  const end = (event: PointerEvent<HTMLElement>): void => {
    const drag = dragRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    pendingXRef.current = event.clientX;
    callbacks.current.onMoveTo(drag.startLeft + (event.clientX - drag.startX));
    dragRef.current = null;
    setDragging(false);
    callbacks.current.onDraggingChange?.(false);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture?.(event.pointerId);
  };

  const handleProps: ResizeHandleProps = {
    ...(dragging ? { "data-dragging": "true" as const } : {}),
    onPointerDown: (event) => {
      if (dragRef.current !== null || (event.pointerType === "mouse" && event.button !== 0)) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startLeft: callbacks.current.getLeftWidth() };
      pendingXRef.current = event.clientX;
      setDragging(true);
      callbacks.current.onDraggingChange?.(true);
    },
    onPointerMove: (event) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      pendingXRef.current = event.clientX;
      if (frameRef.current === null) frameRef.current = window.requestAnimationFrame(flush);
    },
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      const step = event.key === "ArrowLeft" ? -WORKBENCH_DIVIDER_KEY_STEP_PX : event.key === "ArrowRight" ? WORKBENCH_DIVIDER_KEY_STEP_PX : 0;
      if (step === 0) return;
      event.preventDefault();
      callbacks.current.onMoveTo(callbacks.current.getLeftWidth() + step);
    },
  };

  return { dragging, handleProps };
}

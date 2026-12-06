import type { KeyboardEvent, PointerEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useLatestRef } from "./useLatestRef";

export interface ResizableWidthOptions {
  initial: number;
  min: number;
  max: number;
  /** Pixels per arrow-key press. */
  step?: number;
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
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

export interface ResizableWidth {
  width: number;
  dragging: boolean;
  handleProps: ResizeHandleProps;
}

export function clampResizableWidth(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** Width state for a left-edge resize handle (dragging left widens the panel). */
export function useResizableWidth({
  initial,
  min,
  max,
  step = 24,
  onChange,
  onCommit,
}: ResizableWidthOptions): ResizableWidth {
  const [rawWidth, setRawWidth] = useState(initial);
  const [dragging, setDragging] = useState(false);
  const width = clampResizableWidth(rawWidth, min, max);
  const widthRef = useRef(width);
  widthRef.current = width;
  const dragRef = useRef<{ startX: number; startWidth: number; lastWidth: number } | null>(null);
  const onChangeRef = useLatestRef(onChange);
  const onCommitRef = useLatestRef(onCommit);

  useEffect(() => {
    if (!dragRef.current) setRawWidth(initial);
  }, [initial]);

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
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
    if (drag.lastWidth !== drag.startWidth) {
      onCommitRef.current?.(drag.lastWidth);
    }
  };

  const handleProps: ResizeHandleProps = {
    ...(dragging ? { "data-dragging": "true" as const } : {}),
    onPointerDown: (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      const current = widthRef.current;
      dragRef.current = { startX: event.clientX, startWidth: current, lastWidth: current };
      setDragging(true);
    },
    onPointerMove: (event) => {
      const drag = dragRef.current;
      if (!drag) return;
      drag.lastWidth = applyWidth(drag.startWidth + (drag.startX - event.clientX), false);
    },
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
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

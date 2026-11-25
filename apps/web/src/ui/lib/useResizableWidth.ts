import type { KeyboardEvent, PointerEvent } from "react";
import { useCallback, useRef, useState } from "react";

import { useLatestRef } from "./useLatestRef";

export interface ResizableWidthOptions {
  initial: number;
  min: number;
  max: number;
  /** Pixels per arrow-key press. */
  step?: number;
  onChange?: (width: number) => void;
}

export interface ResizeHandleProps {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

export interface ResizableWidth {
  width: number;
  handleProps: ResizeHandleProps;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** Width state for a left-edge resize handle (dragging left widens the panel). */
export function useResizableWidth({
  initial,
  min,
  max,
  step = 24,
  onChange,
}: ResizableWidthOptions): ResizableWidth {
  const [rawWidth, setRawWidth] = useState(initial);
  const width = clamp(rawWidth, min, max);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const onChangeRef = useLatestRef(onChange);

  const commit = useCallback(
    (next: number): void => {
      const clamped = clamp(next, min, max);
      setRawWidth(clamped);
      onChangeRef.current?.(clamped);
    },
    [min, max, onChangeRef],
  );

  const endDrag = (event: PointerEvent<HTMLElement>): void => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleProps: ResizeHandleProps = {
    onPointerDown: (event) => {
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = { startX: event.clientX, startWidth: width };
    },
    onPointerMove: (event) => {
      const drag = dragRef.current;
      if (drag) commit(drag.startWidth + (drag.startX - event.clientX));
    },
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onKeyDown: (event) => {
      const delta: Partial<Record<string, number>> = {
        ArrowLeft: step,
        ArrowRight: -step,
        Home: min - width,
        End: max - width,
      };
      const change = delta[event.key];
      if (change === undefined) return;
      event.preventDefault();
      commit(width + change);
    },
  };

  return { width, handleProps };
}

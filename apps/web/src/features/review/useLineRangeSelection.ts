import { useEffect, useRef, useState } from "react";

import { normalizeLineRange } from "./commentSelection";

export function useLineRangeSelection(allowTarget?: (anchor: number, target: number) => boolean) {
  const anchor = useRef<number | null>(null);
  const dragAnchor = useRef<number | null>(null);
  const allowRef = useRef(allowTarget);
  allowRef.current = allowTarget;
  const [anchorLine, setAnchorLine] = useState<number | null>(null);
  const [range, setRange] = useState<ReturnType<typeof normalizeLineRange> | null>(null);
  const [dragging, setDragging] = useState(false);

  function stopDrag(): void {
    dragAnchor.current = null;
    setDragging(false);
  }

  useEffect(() => {
    window.addEventListener("pointerup", stopDrag);
    window.addEventListener("pointercancel", stopDrag);
    window.addEventListener("blur", stopDrag);
    return () => {
      window.removeEventListener("pointerup", stopDrag);
      window.removeEventListener("pointercancel", stopDrag);
      window.removeEventListener("blur", stopDrag);
    };
  }, []);

  function onGutterPointerDown(line: number, event: { shiftKey: boolean; preventDefault?: () => void }): void {
    event.preventDefault?.();
    const canExtend = event.shiftKey && anchor.current !== null && (!allowRef.current || allowRef.current(anchor.current, line));
    const from = canExtend ? anchor.current! : line;
    anchor.current = from;
    dragAnchor.current = from;
    setAnchorLine(from);
    setRange(normalizeLineRange(from, line));
    setDragging(true);
  }

  function onGutterPointerEnter(line: number): void {
    if (dragAnchor.current !== null && (!allowRef.current || allowRef.current(dragAnchor.current, line))) {
      setRange(normalizeLineRange(dragAnchor.current, line));
    }
  }

  function clearRange(resetAnchor = false): void {
    stopDrag();
    if (resetAnchor) {
      anchor.current = null;
      setAnchorLine(null);
    }
    setRange(null);
  }

  return { range, anchorLine, dragging, onGutterPointerDown, onGutterPointerEnter, clearRange };
}

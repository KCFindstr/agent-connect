import { useEffect, useState } from "react";
import type { RefObject } from "react";

import { extractSelectionContext, normalizeLineRange } from "./commentSelection";

export interface TextSelectionComment {
  startLine: number;
  endLine: number;
  selectedText: string;
  contextBefore: string;
  contextAfter: string;
  anchorRect: { top: number; left: number; bottom: number; right: number; width: number; height: number };
}

/** The numbered row (or, in a split diff, the side's own cell) holding `node`. */
function lineElement(node: Node, container: HTMLElement): Element | null {
  const element = node instanceof Element ? node : node.parentElement;
  const line = element?.closest("[data-cell-line], [data-line]");
  return line && container.contains(line) ? line : null;
}

/** The code cell of a row (skipping its line-number gutter) so gutter digits never leak into context. */
function lineTextRoot(line: Element | null): Element | null {
  return line?.querySelector("[data-line-text]") ?? line;
}

function lineNumber(line: Element | null): number {
  const value = Number(line?.getAttribute("data-cell-line") ?? line?.getAttribute("data-line"));
  return Number.isSafeInteger(value) && value > 0 ? value : 1;
}

function readSelection(container: HTMLElement, range: Range, selected: string): TextSelectionComment | null {
  if (selected.trim().length === 0) return null;
  const { startContainer, endContainer, startOffset, endOffset } = range;
  if (!container.contains(startContainer) || !container.contains(endContainer)) return null;
  const controls = "input, textarea, button";
  for (const node of [startContainer, endContainer]) {
    const element = node instanceof Element ? node : node.parentElement;
    if (element?.closest(controls)) return null;
  }
  const { top, left, bottom, right, width, height } = range.getBoundingClientRect();
  if (width === 0 && height === 0) return null;
  const bounds = container.getBoundingClientRect();
  if (bounds.height > 0 && (bottom < bounds.top || top > bounds.bottom)) return null;

  const firstLine = lineElement(startContainer, container);
  let lastLine = lineElement(endContainer, container);
  const lastRoot = lineTextRoot(lastLine);
  // Triple-clicking a row in Chromium ends at offset 0 of the next row before its text cell.
  if (lastLine && lastLine !== firstLine && endOffset === 0 && lastRoot && !lastRoot.contains(endContainer)) {
    const prev = lastLine.previousElementSibling?.closest("[data-line]");
    if (prev && container.contains(prev)) lastLine = prev;
  }
  const beforeRoot = lineTextRoot(firstLine) ?? container;
  let prefix = "";
  if (beforeRoot.contains(startContainer)) {
    const before = document.createRange();
    before.selectNodeContents(beforeRoot);
    before.setEnd(startContainer, startOffset);
    prefix = before.toString().slice(-81);
  }
  const afterRoot = lineTextRoot(lastLine) ?? container;
  let suffix = "";
  if (afterRoot.contains(endContainer)) {
    const after = document.createRange();
    after.selectNodeContents(afterRoot);
    after.setStart(endContainer, endOffset);
    suffix = after.toString().slice(0, 81);
  }
  const context = extractSelectionContext(prefix + selected + suffix, prefix.length, prefix.length + selected.length);
  return {
    ...normalizeLineRange(lineNumber(firstLine), lineNumber(lastLine)),
    ...context,
    anchorRect: { top, left, bottom, right, width, height },
  };
}

function sameRange(a: Range | null, b: Range): boolean {
  if (!a || !a.commonAncestorContainer.isConnected) return false;
  try {
    return a.compareBoundaryPoints(Range.START_TO_START, b) === 0 && a.compareBoundaryPoints(Range.END_TO_END, b) === 0;
  } catch {
    return false;
  }
}

export function useTextSelectionComment(containerRef: RefObject<HTMLElement | null>, enabled = true): TextSelectionComment | null {
  const [selection, setSelection] = useState<TextSelectionComment | null>(null);
  useEffect(() => {
    if (!enabled) {
      setSelection(null);
      return;
    }

    let dismissedRange: Range | null = null;
    function sync(): void {
      const current = window.getSelection();
      const container = containerRef.current;
      if (!current || current.isCollapsed || current.rangeCount === 0 || !container) {
        dismissedRange = null;
        setSelection(null);
        return;
      }
      const range = current.getRangeAt(0);
      if (sameRange(dismissedRange, range)) return;
      dismissedRange = null;
      setSelection(readSelection(container, range, current.toString()));
    }

    function onKey(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        const current = window.getSelection();
        dismissedRange = current?.rangeCount ? current.getRangeAt(0).cloneRange() : null;
        setSelection(null);
      } else if (event.type === "keyup") {
        sync();
      }
    }

    const container = containerRef.current;
    document.addEventListener("mouseup", sync);
    document.addEventListener("keyup", onKey);
    document.addEventListener("keydown", onKey);
    document.addEventListener("selectionchange", sync);
    container?.addEventListener("scroll", sync, { passive: true });
    return () => {
      document.removeEventListener("mouseup", sync);
      document.removeEventListener("keyup", onKey);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("selectionchange", sync);
      container?.removeEventListener("scroll", sync);
    };
  }, [containerRef, enabled]);

  return enabled ? selection : null;
}

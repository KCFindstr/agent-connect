/**
 * Everything a line-based viewer needs to take review comments: gutter range selection that opens the
 * comment popover when the press ends, one-click comments on selected text, and the queued comment
 * lines for highlighting. Viewers spread the returned handlers into their rows and render `layer`.
 */
import type { ReactNode, RefObject } from "react";
import { useEffect, useMemo, useRef, useState } from "react";

import { randomId } from "../../services/requestId";
import type { DraftLineComment } from "../inspector/composer/drafts";
import type { ViewportRect } from "./LineCommentPopover";
import { LineCommentPopover, SelectionCommentTrigger } from "./LineCommentPopover";
import { addViewerComment, useViewerReview } from "./reviewDraftStore";
import type { ViewerReviewDraft } from "./reviewDraftStore";
import { useLineRangeSelection } from "./useLineRangeSelection";
import type { TextSelectionComment } from "./useTextSelectionComment";
import { useTextSelectionComment } from "./useTextSelectionComment";

/** What identifies the viewed thing on every comment (the position and body are filled in per comment). */
export type LineCommentTarget = Pick<DraftLineComment, "targetKind" | "title"> & Partial<Pick<DraftLineComment, "artifactId" | "relPath">>;

interface PopoverState {
  anchor: ViewportRect;
  startLine: number;
  endLine: number;
  selectedText?: string;
  contextBefore?: string;
  contextAfter?: string;
}

const MAX_HIGHLIGHT_SPAN = 5000;

/** The viewport rect of a numbered row, kept inside its scroll container so the popover never hangs off a scrolled-away row. */
function rowAnchor(container: HTMLElement | null, line: number): ViewportRect | null {
  const row = container?.querySelector(`[data-line="${line}"]`);
  if (!container || !row) return null;
  const box = row.getBoundingClientRect();
  const bounds = container.getBoundingClientRect();
  const left = Math.max(box.left, bounds.left);
  const right = Math.max(left, Math.min(box.right, bounds.right));
  const top = Math.min(Math.max(box.top, bounds.top), Math.max(bounds.top, bounds.bottom - box.height));
  return { top, left, right, bottom: top + box.height, width: right - left, height: box.height };
}

export interface ViewerLineCommentsOptions {
  reviewKey: string;
  target: LineCommentTarget;
  containerRef: RefObject<HTMLElement | null>;
  enabled?: boolean;
  /** For rendered content without numbered rows: maps selected text back to source lines (null keeps the row-derived lines). */
  resolveLines?: (selectedText: string) => { startLine: number; endLine: number } | null;
}

export interface ViewerLineComments {
  review: ViewerReviewDraft;
  selectedRange: { startLine: number; endLine: number } | null;
  commentedLines: ReadonlySet<number>;
  onGutterPointerDown: (line: number, event: { shiftKey: boolean; preventDefault?: () => void }) => void;
  onGutterPointerEnter: (line: number) => void;
  /** Selection trigger and comment popover; render once inside the viewer. */
  layer: ReactNode;
}

export function useViewerLineComments({ reviewKey, target, containerRef, enabled = true, resolveLines }: ViewerLineCommentsOptions): ViewerLineComments {
  const review = useViewerReview(reviewKey);
  const { range, dragging, clearRange, onGutterPointerDown, onGutterPointerEnter } = useLineRangeSelection();
  const selection = useTextSelectionComment(containerRef, enabled);
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const wasDragging = useRef(false);

  const clearRangeRef = useRef(clearRange);
  clearRangeRef.current = clearRange;

  useEffect(() => {
    setPopover(null);
    clearRangeRef.current(true);
    wasDragging.current = false;
  }, [reviewKey, enabled]);

  useEffect(() => {
    if (wasDragging.current && !dragging && range && enabled) {
      const anchor = rowAnchor(containerRef.current, range.endLine);
      if (anchor) setPopover({ anchor, startLine: range.startLine, endLine: range.endLine });
    }
    wasDragging.current = dragging;
  }, [dragging, range, enabled, containerRef]);

  const commentedLines = useMemo(() => {
    const lines = new Set<number>();
    for (const { startLine, endLine } of review.comments) {
      for (let line = startLine; line <= Math.min(endLine, startLine + MAX_HIGHLIGHT_SPAN); line += 1) lines.add(line);
    }
    return lines;
  }, [review.comments]);

  const close = (): void => {
    setPopover(null);
    clearRange();
  };

  const openSelection = ({ anchorRect, startLine, endLine, selectedText, contextBefore, contextAfter }: TextSelectionComment): void => {
    clearRange();
    const lines = resolveLines?.(selectedText) ?? { startLine, endLine };
    setPopover({ anchor: anchorRect, ...lines, selectedText, contextBefore, contextAfter });
  };

  const submit = (body: string): void => {
    if (!popover) return;
    const { startLine, endLine, selectedText, contextBefore, contextAfter } = popover;
    addViewerComment(reviewKey, {
      ...target,
      id: randomId("rv"),
      startLine,
      endLine,
      ...(selectedText ? { selectedText } : {}),
      ...(selectedText && contextBefore ? { contextBefore } : {}),
      ...(selectedText && contextAfter ? { contextAfter } : {}),
      body,
    });
    window.getSelection()?.removeAllRanges();
    close();
  };

  const layer = (
    <>
      {popover === null ? <SelectionCommentTrigger selection={selection} onOpen={openSelection} /> : null}
      {popover !== null ? (
        <LineCommentPopover
          key={`${reviewKey}:${popover.startLine}:${popover.endLine}:${popover.selectedText ?? ""}`}
          anchor={popover.anchor}
          startLine={popover.startLine}
          endLine={popover.endLine}
          selectedText={popover.selectedText}
          onSubmit={submit}
          onClose={close}
        />
      ) : null}
    </>
  );

  return { review, selectedRange: range, commentedLines, onGutterPointerDown, onGutterPointerEnter, layer };
}

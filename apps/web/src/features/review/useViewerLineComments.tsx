/**
 * Everything a line-based viewer needs to take review comments: gutter range selection that opens the
 * comment popover when the press ends, one-click comments on selected text, and the queued comment
 * lines for highlighting. Viewers spread the returned handlers into their rows and render `layer`.
 */
import type { ReactNode, RefObject } from "react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useViewAction } from "../../hooks/useViewAction";
import { useI18n } from "../../i18n";
import { randomId } from "../../services/requestId";
import type { DraftLineComment } from "../inspector/composer/drafts";
import type { ViewportRect } from "./LineCommentPopover";
import { lineBadgeText } from "./ReviewItemList";
import { LineCommentPopover, SelectionCommentTrigger } from "./LineCommentPopover";
import { addViewerComment, useViewerReview } from "./reviewDraftStore";
import type { ViewerReviewDraft } from "./reviewDraftStore";
import { useLineRangeSelection } from "./useLineRangeSelection";
import type { TextSelectionComment } from "./useTextSelectionComment";
import { useTextSelectionComment } from "./useTextSelectionComment";

/** What identifies the viewed thing on every comment (the position and body are filled in per comment). */
export type LineCommentTarget = Pick<DraftLineComment, "targetKind" | "title"> & Partial<Pick<DraftLineComment, "artifactId" | "relPath" | "seatId">>;

interface PopoverState {
  anchor: ViewportRect;
  startLine: number;
  endLine: number;
  /** Snapshotted comment range at open time so live diff refreshes never shift an open draft's anchor. */
  resolvedRange: CommentRange;
  selectedText?: string;
  contextBefore?: string;
  contextAfter?: string;
}

type CommentRange = Pick<DraftLineComment, "startLine" | "endLine" | "diffSides">;

const MAX_HIGHLIGHT_SPAN = 5000;

function viewerRow(container: HTMLElement, line: number): Element | null {
  return container.querySelector(`[data-line="${line}"], [data-review-line="${line}"]`)?.closest("[data-line]") ?? null;
}

/** The viewport rect of a numbered row, kept inside its scroll container so the popover never hangs off a scrolled-away row. */
function rowAnchor(container: HTMLElement | null, line: number): ViewportRect | null {
  const row = container && viewerRow(container, line);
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
  /** Changing content revision (e.g. a live turn diff refresh) resets uncommitted gutter ranges without shifting an open popover. */
  contentKey?: string;
  /** Constrains gutter range dragging / Shift+click extension (e.g. same side only in split diffs). */
  allowGutterTarget?: (anchor: number, target: number) => boolean;
  /** For rendered content without numbered rows: maps selected text back to source lines (null keeps the row-derived lines). */
  resolveLines?: (selectedText: string) => { startLine: number; endLine: number } | null;
  toCommentRange?: (range: CommentRange) => CommentRange;
  toViewerRange?: (comment: CommentRange) => CommentRange | null;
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

export function useViewerLineComments({
  reviewKey,
  target,
  containerRef,
  enabled = true,
  contentKey,
  allowGutterTarget,
  resolveLines,
  toCommentRange,
  toViewerRange,
}: ViewerLineCommentsOptions): ViewerLineComments {
  const { t } = useI18n();
  const review = useViewerReview(reviewKey);
  const { range, dragging, clearRange, onGutterPointerDown, onGutterPointerEnter } = useLineRangeSelection(allowGutterTarget);
  const selection = useTextSelectionComment(containerRef, enabled);
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const wasDragging = useRef(false);

  const clearRangeRef = useRef(clearRange);
  clearRangeRef.current = clearRange;

  useViewAction(() => {
    setPopover(null);
    clearRangeRef.current(true);
    wasDragging.current = false;
  }, [reviewKey, enabled]);

  useViewAction(() => {
    if (contentKey === undefined) return;
    clearRangeRef.current(true);
    wasDragging.current = false;
  }, [contentKey]);

  useEffect(() => {
    if (wasDragging.current && !dragging && range && enabled) {
      const container = containerRef.current;
      const anchor = rowAnchor(container, range.endLine);
      if (anchor && container) {
        const resolvedRange = toCommentRange?.(range) ?? { startLine: range.startLine, endLine: range.endLine };
        const sides = resolvedRange.diffSides;
        const side = sides?.start === sides?.end ? sides?.start : undefined;
        const last = viewerRow(container, range.endLine);
        let row = viewerRow(container, range.startLine);
        let selectedText = "";
        while (row && selectedText.length < 500) {
          // Split diff rows hold one text cell per side; read the side being commented.
          const cell = (side && row.querySelector(`[data-line-text][data-side="${side}"]`)) || row.querySelector("[data-line-text]");
          const line = cell?.textContent;
          if (line && (!side || row.querySelector("[data-side=" + side + "][data-review-line]"))) {
            selectedText += (selectedText ? "\n" : "") + line;
          }
          if (row === last) break;
          row = row.nextElementSibling;
        }
        setPopover({ anchor, ...range, resolvedRange, selectedText: selectedText.slice(0, 500) });
      }
    }
    wasDragging.current = dragging;
  }, [dragging, range, enabled, containerRef, toCommentRange]);

  const commentedLines = useMemo(() => {
    const lines = new Set<number>();
    for (const comment of review.comments) {
      const viewerRange = toViewerRange ? toViewerRange(comment) : comment;
      if (!viewerRange) continue;
      const { startLine, endLine } = viewerRange;
      const sides = viewerRange.diffSides;
      const stride = sides && sides.start === sides.end ? 2 : 1;
      for (let line = startLine; line <= Math.min(endLine, startLine + MAX_HIGHLIGHT_SPAN); line += stride) lines.add(line);
    }
    return lines;
  }, [review.comments, toViewerRange]);

  const close = (): void => {
    setPopover(null);
    clearRange();
  };

  const openSelection = ({ anchorRect, startLine, endLine, selectedText, contextBefore, contextAfter }: TextSelectionComment): void => {
    clearRange();
    const lines = resolveLines?.(selectedText) ?? { startLine, endLine };
    const resolvedRange = toCommentRange?.(lines) ?? lines;
    setPopover({ anchor: anchorRect, ...lines, resolvedRange, selectedText, contextBefore, contextAfter });
  };

  const submit = (body: string): void => {
    if (!popover) return;
    const { selectedText, contextBefore, contextAfter, resolvedRange } = popover;
    addViewerComment(reviewKey, {
      ...target,
      id: randomId("rv"),
      ...resolvedRange,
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
          key={`${reviewKey}:${popover.resolvedRange.startLine}:${popover.resolvedRange.endLine}:${popover.selectedText ?? ""}`}
          anchor={popover.anchor}
          title={lineBadgeText(t, popover.resolvedRange)}
          selectedText={popover.selectedText}
          draftKey={reviewKey}
          onSubmit={submit}
          onClose={close}
        />
      ) : null}
    </>
  );

  return { review, selectedRange: range, commentedLines, onGutterPointerDown, onGutterPointerEnter, layer };
}

/** Draws a long list of fixed or wrapped rows through `rowWindow.ts`: scrolling, measuring, jumping, selecting and copying. */
import type { ClipboardEvent as ReactClipboardEvent, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useLatestRef } from "../../ui";
import type { BlockRange, RowPart } from "./rowWindow";
import { ROW_BLOCK, ROW_WINDOW_MIN, RowHeights, blocksInView, rowParts } from "./rowWindow";

export interface RowWindowOptions {
  count: number;
  /** Height of a plain row, corrected once the first rows are drawn. */
  rowHeight: number;
  /** Rows known to be taller than `rowHeight`, by how much. */
  extraHeight?: ReadonlyMap<number, number>;
  scrollRef: RefObject<HTMLElement | null>;
  /** The element whose children are the parts, and how many of its children come before them. */
  rowsRef: RefObject<HTMLElement | null>;
  leading?: number;
  /** Whether row heights follow the width (wrapped lines). */
  wrap: boolean;
  /** Off draws every row (for lists that do not own their scroll). */
  enabled?: boolean;
  /** A row that stays drawn wherever the view is. */
  pinnedRow?: number;
  /** A row's text, for copying a selection longer than what is drawn. */
  rowText: (row: number) => string;
}

export interface RowWindow {
  windowed: boolean;
  parts: readonly RowPart[];
  /** Scrolls to a row, or to the first match of `selector` in it. */
  reveal: (row: number, selector?: string) => void;
  /** Distance of a row from the top of the list. */
  rowTop: (row: number) => number;
  /** Changes when `rowTop` answers may have changed. */
  version: number;
  onCopy: (event: ReactClipboardEvent<HTMLElement>) => void;
}

interface Jump {
  row: number;
  selector?: string;
  /** Put the row back at this distance from the viewport's top instead of its middle. */
  offset?: number;
}

const NO_BLOCKS: readonly number[] = [];
/** Drawn beyond the viewport on both sides, so ordinary scrolling never shows empty space. */
const MARGIN_PX = 600;
const FIRST_VIEW_PX = 1200;

function childIndexOf(parts: readonly RowPart[], leading: number, row: number): number {
  let index = leading;
  for (const part of parts) {
    if (part.kind === "space") index += 1;
    else if (row >= part.from && row < part.to) return index + row - part.from;
    else index += part.to - part.from;
  }
  return -1;
}

export function useRowWindow({ count, rowHeight, extraHeight, scrollRef, rowsRef, leading = 0, wrap, enabled = true, pinnedRow, rowText }: RowWindowOptions): RowWindow {
  const windowed = enabled && count > ROW_WINDOW_MIN;
  // Heights belong to one set of rows in one layout; `reset` starts over when wrapped rows get another width.
  const [reset, setReset] = useState(0);
  const heights = useMemo(() => new RowHeights(count, rowHeight, extraHeight), [count, rowHeight, extraHeight, wrap, reset]);
  const [version, setVersion] = useState(0);
  const [view, setView] = useState<BlockRange>(() => blocksInView(heights, 0, FIRST_VIEW_PX, MARGIN_PX));
  const [selectedBlocks, setSelectedBlocks] = useState<readonly number[]>(NO_BLOCKS);
  const [jump, setJump] = useState<Jump | null>(null);
  const jumpBlock = jump === null ? null : Math.floor(Math.min(jump.row, count - 1) / ROW_BLOCK);

  const parts = useMemo<readonly RowPart[]>(() => {
    if (!windowed) return [{ kind: "rows", from: 0, to: count }];
    const last = heights.blocks - 1;
    const pinned = [...selectedBlocks, ...(pinnedRow === undefined ? [] : [Math.floor(pinnedRow / ROW_BLOCK)])];
    if (jumpBlock !== null) pinned.push(jumpBlock - 1, jumpBlock, jumpBlock + 1);
    return rowParts(
      heights,
      { first: Math.min(view.first, last), last: Math.min(view.last, last) },
      pinned.filter((block) => block >= 0 && block <= last),
    );
  }, [windowed, count, heights, view, selectedBlocks, pinnedRow, jumpBlock, version]);
  const partsRef = useRef(parts);
  partsRef.current = parts;
  const heightsRef = useRef(heights);
  /** Space above the first row inside the scroller. */
  const offsetRef = useRef(0);
  /** The row at the top of the viewport, kept there when every height changes. */
  const anchorRef = useRef<{ row: number; offset: number }>({ row: 0, offset: 0 });
  const owedScrollRef = useRef(0);

  const syncView = useCallback(
    (now: boolean): void => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      const top = scroller.scrollTop - offsetRef.current;
      const bottom = top + scroller.clientHeight;
      const known = heightsRef.current;
      const at = known.blockAt(top);
      const row = Math.floor(at.block * ROW_BLOCK + ((top - at.top) / Math.max(1, known.height(at.block))) * known.rowsIn(at.block));
      anchorRef.current = { row: Math.max(0, row), offset: known.rowTop(Math.max(0, row)) - top };
      const next = blocksInView(known, top, bottom, MARGIN_PX);
      const seen = blocksInView(known, top, bottom, 0);
      const apply = (): void => setView((current) => (current.first === next.first && current.last === next.last ? current : next));
      const drawn = partsRef.current.some((part) => part.kind === "rows" && part.from <= seen.first * ROW_BLOCK && part.to > seen.last * ROW_BLOCK);
      // A long jump would show empty space for a frame; an ordinary scroll is still inside the margin.
      if (now && !drawn) flushSync(apply);
      else apply();
    },
    [scrollRef],
  );

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const list = rowsRef.current;
    if (!windowed || !scroller || !list) return;
    if (heightsRef.current !== heights) {
      // Different rows or another width: stay at the row that was on top.
      const { row, offset } = anchorRef.current;
      heightsRef.current = heights;
      if (scroller.scrollTop > 0 && jump === null) {
        setJump({ row: Math.min(row, count - 1), offset });
        return;
      }
    }
    const children = list.children;
    const first = children[leading];
    if (first) offsetRef.current = first.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    const anchor = heights.blockAt(scroller.scrollTop - offsetRef.current).block;
    const before = heights.top(anchor);
    let index = leading;
    let changed = false;
    for (const part of parts) {
      if (part.kind === "space") {
        index += 1;
        continue;
      }
      for (let row = part.from; row < part.to; row += ROW_BLOCK) {
        const start = children[index];
        index += Math.min(ROW_BLOCK, part.to - row);
        const end = children[index];
        if (start && end && heights.measure(row / ROW_BLOCK, end.getBoundingClientRect().top - start.getBoundingClientRect().top)) changed = true;
      }
    }
    heights.settle();
    owedScrollRef.current += heights.top(anchor) - before;
    if (changed) {
      // The spaces still have the old estimate: draw once more before anything is shown.
      setVersion((value) => value + 1);
      return;
    }
    const owed = owedScrollRef.current;
    owedScrollRef.current = 0;
    if (jump !== null) {
      const target = children[childIndexOf(parts, leading, Math.min(jump.row, count - 1))];
      setJump(null);
      if (target) placeRow(scroller, target, jump);
    } else if (Math.abs(owed) >= 1) {
      scroller.scrollTop += owed;
    }
    syncView(false);
  }, [windowed, heights, parts, version, jump, count, leading, scrollRef, rowsRef, syncView]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!windowed || !scroller) return undefined;
    const onScroll = (): void => syncView(true);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    let width = scroller.clientWidth;
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (wrap && scroller.clientWidth !== width) setReset((value) => value + 1);
            width = scroller.clientWidth;
            syncView(false);
          });
    observer?.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [windowed, wrap, scrollRef, syncView]);

  /** The drawn row holding `node`, or null outside the rows. */
  const rowOf = useCallback(
    (node: Node | null): { row: number; element: Element } | null => {
      const list = rowsRef.current;
      if (!list || !node || node === list || !list.contains(node)) return null;
      let element: Node = node;
      while (element.parentNode !== list) element = element.parentNode!;
      let index = Array.prototype.indexOf.call(list.children, element) - leading;
      for (const part of partsRef.current) {
        if (index < 0) return null;
        const size = part.kind === "space" ? 1 : part.to - part.from;
        if (index < size) return part.kind === "space" ? null : { row: part.from + index, element: element as Element };
        index -= size;
      }
      return null;
    },
    [rowsRef, leading],
  );

  // Rows at both ends of a selection stay drawn, or scrolling away while selecting would lose it.
  useEffect(() => {
    if (!windowed) return undefined;
    const onSelection = (): void => {
      const selection = window.getSelection();
      const ends = selection && !selection.isCollapsed ? [rowOf(selection.anchorNode), rowOf(selection.focusNode)] : [];
      const blocks = ends.flatMap((end) => (end === null ? [] : [Math.floor(end.row / ROW_BLOCK), Math.floor(end.row / ROW_BLOCK) + 1]));
      setSelectedBlocks((current) => (current.join() === blocks.join() ? current : blocks));
    };
    document.addEventListener("selectionchange", onSelection);
    return () => {
      document.removeEventListener("selectionchange", onSelection);
      setSelectedBlocks(NO_BLOCKS);
    };
  }, [windowed, rowOf]);

  const textRef = useLatestRef(rowText);
  const onCopy = useCallback(
    (event: ReactClipboardEvent<HTMLElement>): void => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      const start = rowOf(range.startContainer);
      const end = rowOf(range.endContainer);
      if (!start || !end) return;
      // The browser copies what is drawn; step in only when part of the selection is not.
      if (partsRef.current.some((part) => part.kind === "rows" && part.from <= start.row && part.to > end.row)) return;
      const lines: string[] = [];
      for (let row = start.row; row <= end.row; row += 1) lines.push(textRef.current(row));
      const tail = textBefore(end.element, range.endContainer, range.endOffset);
      const head = textBefore(start.element, range.startContainer, range.startOffset);
      lines[lines.length - 1] = lines[lines.length - 1]!.slice(0, tail);
      lines[0] = lines[0]!.slice(head);
      event.clipboardData.setData("text/plain", lines.join("\n"));
      event.preventDefault();
    },
    [rowOf, textRef],
  );

  const reveal = useCallback(
    (row: number, selector?: string): void => {
      if (windowed) {
        setJump({ row, ...(selector === undefined ? {} : { selector }) });
        return;
      }
      const scroller = scrollRef.current;
      const target = rowsRef.current?.children[leading + row];
      if (scroller && target) placeRow(scroller, target, { row, ...(selector === undefined ? {} : { selector }) });
    },
    [windowed, scrollRef, rowsRef, leading],
  );
  const rowTop = useCallback((row: number): number => offsetRef.current + heightsRef.current.rowTop(row), []);
  return { windowed, parts, reveal, rowTop, version, onCopy };
}

/** Scrolls a drawn row (or a match inside it) to the middle, and sideways only as far as the match needs. */
function placeRow(scroller: HTMLElement, row: Element, { selector, offset }: Jump): void {
  const match = selector === undefined ? null : row.querySelector(selector);
  const box = (match ?? row).getBoundingClientRect();
  const frame = scroller.getBoundingClientRect();
  const from = offset ?? (scroller.clientHeight - box.height) / 2;
  scroller.scrollTop = Math.max(0, scroller.scrollTop + box.top - frame.top - from);
  if (match === null) return;
  if (box.left < frame.left + 64) scroller.scrollLeft -= frame.left + 64 - box.left;
  else if (box.right > frame.right - 24) scroller.scrollLeft += box.right - frame.right + 24;
}

/** Characters of the row's own text before a selection boundary: its cells joined by newlines, without gutters. */
function textBefore(row: Element, node: Node, offset: number): number {
  let before = 0;
  for (const cell of row.querySelectorAll("[data-line-text]")) {
    const range = document.createRange();
    range.selectNodeContents(cell);
    const side = range.comparePoint(node, offset);
    if (side < 0) break;
    if (side === 0) {
      range.setEnd(node, offset);
      return before + range.toString().length;
    }
    before += (cell.textContent?.length ?? 0) + 1;
  }
  return before;
}

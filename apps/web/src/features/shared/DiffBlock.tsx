/**
 * VS Code-style diff viewer on the theme's dark console: syntax-highlighted rows (language from the
 * path or the diff's own headers), word-level emphasis inside paired deleted / added lines, Unified or
 * Split layout, line wrap, previous / next change navigation and one-click copy.
 *
 * Given both files' `contents`, unchanged regions between hunks become expandable bars (20 lines up /
 * down, or all), "Full file" reveals everything, and both files are highlighted whole so colours stay
 * right across hunk edges. `fullViewer` adds the workbench chrome: find (Ctrl+F), an overview ruler,
 * F7 / Shift+F7 change navigation and Original / Modified headers in Split layout.
 *
 * With a `reviewTarget`, rows that map to a file line become commentable in both layouts: press or drag
 * a gutter (old or new side) to comment on lines, or select text for a one-click substring comment.
 * Everything renders as React text nodes; nothing is injected as markup.
 */
import type { ProjectId } from "@acr/shared-types";
import { Check, ChevronDown, ChevronUp, ChevronsUpDown, Columns2, Copy, FoldVertical, Pilcrow, Rows2, Search, UnfoldVertical, WrapText } from "lucide-react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactElement, RefObject } from "react";
import { Fragment, memo, useCallback, useImperativeHandle, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useDevicePref } from "../../stores/devicePrefs";
import { cx, useLatestRef } from "../../ui";
import type { DraftLineComment, DiffSide } from "../inspector/composer/drafts";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import { BidiSafeText, hasHiddenControls } from "./bidiSafe";
import type { FindMark, FindRange } from "./codeFind";
import { findMarkClass, markFindRanges } from "./codeFind";
import { CodeFindBar, isFindShortcut, useCodeFind } from "./CodeFindBar";
import type { DiffHunkLine, DiffSplitRow } from "./diffHunkModel";
import { buildSplitRows, diffChangeBlocks, parseUnifiedDiffLines } from "./diffHunkModel";
import type { DiffGap, DiffGapView, DiffToken, FullFileContext, GapExpansionState } from "./diffInlineModel";
import {
  GAP_EXPAND_STEP,
  buildDiffDisplay,
  buildFullFileContext,
  colourFullFile,
  diffFindRows,
  diffLanguage,
  diffLineContent,
  expandGapAll,
  expandGapDown,
  expandGapUp,
  fullFileLineTokens,
  highlightDiffLines,
  inlineChangesForLines,
  overlayInlineRanges,
} from "./diffInlineModel";
import { DiffOverviewRuler, rulerRuns } from "./DiffOverviewRuler";
import { useCopyFeedback } from "./HighlightedCode";
import type { HighlightLanguage, HighlightToken } from "./highlightCode";
import { highlightLanguageLabel } from "./highlightCode";
import { displayColumns } from "./textColumns";
import type { Highlight } from "./useCodeTokens";
import { useBackgroundHighlight } from "./useCodeTokens";
import { useRowWindow } from "./useRowWindow";
import { VIEWER_CARD_CLASS, VIEWER_TOOLBAR_CLASS, ViewerLanguageChip, ViewerToolButton } from "./ViewerChrome";

export interface DiffStats {
  added: number;
  removed: number;
  files: number | null;
  isSummaryOnly: boolean;
}

const PROSE_DIFF_SUMMARY_RE =
  /(?:(\d+)\s+files?\s+changed,\s*)?(\d+)\s+lines?\s+added,\s*(\d+)\s+lines?\s+removed\b/i;

export function diffStats(unifiedDiff: string): DiffStats {
  const trimmed = unifiedDiff.trim();
  if (trimmed !== "" && !trimmed.includes("\n") && !/^(?:diff --git |@@ |[+-])/.test(trimmed)) {
    // Daemon turn summaries carry prose counts ("5 files changed, 277 lines added, 37 lines removed") instead of patch lines.
    const summaryMatch = PROSE_DIFF_SUMMARY_RE.exec(trimmed);
    if (summaryMatch) {
      return {
        added: Number(summaryMatch[2]),
        removed: Number(summaryMatch[3]),
        files: summaryMatch[1] !== undefined ? Number(summaryMatch[1]) : null,
        isSummaryOnly: true,
      };
    }
  }
  let added = 0;
  let removed = 0;
  let gitHeaders = 0;
  let plusHeaders = 0;
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      gitHeaders += 1;
      continue;
    }
    if (line.startsWith("+++ ")) {
      plusHeaders += 1;
      continue;
    }
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  const detectedFiles = gitHeaders > 0 ? gitHeaders : plusHeaders;
  return {
    added,
    removed,
    files: detectedFiles > 0 ? detectedFiles : null,
    isSummaryOnly: false,
  };
}

export interface DiffStatCountsProps {
  added: number;
  removed: number;
  className?: string;
}

export function DiffStatCounts({ added, removed, className }: DiffStatCountsProps): ReactElement {
  return (
    <span className={cx("inline-flex items-center gap-1.5 font-mono text-[11.5px] font-bold tabular-nums", className)}>
      <span className="text-mint-deep">+{added}</span>
      <span className="text-rose-deep">−{removed}</span>
    </span>
  );
}

export type DiffLayout = "unified" | "split";

export interface DiffReviewTarget {
  reviewKey: string;
  title: string;
  relPath?: string;
  projectId?: ProjectId;
}

/** Both sides of the file around the patch, for expanding unchanged regions and whole-file highlighting. */
export interface DiffSideContents {
  oldText: string | null;
  newText: string | null;
  /** Names for the Split headers, such as `HEAD` / `Index` / `Working Tree` or short commit ids. */
  oldLabel?: string;
  newLabel?: string;
}

/** Imperative commands the hosting pane forwards keyboard shortcuts to. */
export interface DiffCommands {
  navigate: (step: 1 | -1) => void;
  openFind: () => void;
}

export interface DiffBlockProps {
  unifiedDiff: string;
  className?: string;
  /** Makes the diff commentable; omit for a read-only diff. */
  reviewTarget?: DiffReviewTarget;
  /** Path used to pick the highlighting language; defaults to the review target's path, then the diff headers. */
  path?: string;
  /** Controlled layout; without it the block starts in `defaultLayout` and the toolbar toggles it. */
  layout?: DiffLayout;
  defaultLayout?: DiffLayout;
  onLayoutChange?: (layout: DiffLayout) => void;
  /** Fill the parent and own the scroll (the workbench diff viewer). */
  fill?: boolean;
  /** Workbench chrome: find bar, overview ruler, keyboard navigation and Split side headers. */
  fullViewer?: boolean;
  /** Whole old / new file text; enables expandable unchanged regions and "Full file". */
  contents?: DiffSideContents | null;
  /** Shows the ignore-whitespace toggle; the caller re-fetches the patch. */
  ignoreWhitespace?: boolean;
  onIgnoreWhitespaceChange?: (next: boolean) => void;
  /** Receives navigation / find commands for shortcuts handled by the hosting pane. */
  commandsRef?: RefObject<DiffCommands | null>;
}

/** The diff command a key press asks for: F7 / Alt+F5 (next), Shift+F7 / Shift+Alt+F5 (previous), Ctrl+F / Cmd+F (find). */
export function diffKeyCommand(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">): "next" | "prev" | "find" | null {
  if (isFindShortcut(event)) return "find";
  if (event.ctrlKey || event.metaKey) return null;
  if (event.key === "F7" && !event.altKey) return event.shiftKey ? "prev" : "next";
  if (event.key === "F5" && event.altKey) return event.shiftKey ? "prev" : "next";
  return null;
}

function rowClass(line: DiffHunkLine): string {
  switch (line.kind) {
    case "header":
      return line.text.startsWith("+++") || line.text.startsWith("---") ? "rc-diff-row--file" : "rc-diff-row--header";
    case "hunk":
      return "rc-diff-row--hunk";
    case "add":
      return "rc-diff-row--add";
    case "del":
      return "rc-diff-row--del";
    case "context":
      return "rc-diff-row--context";
  }
}

// Each diff line has a separate review slot per side, ordered top to bottom.
function viewerLine(index: number, side: DiffSide): number {
  return index * 2 + (side === "old" ? 1 : 2);
}

type SelectedRange = { startLine: number; endLine: number } | null | undefined;

/** A same-side range only selects that side's slots; a range that crosses sides selects both. */
function inSelection(range: SelectedRange, slot: number | null): boolean {
  if (range == null || slot === null || slot < range.startLine || slot > range.endLine) return false;
  return range.startLine % 2 !== range.endLine % 2 || slot % 2 === range.startLine % 2;
}

type GutterDown = (line: number, event: ReactPointerEvent<HTMLSpanElement>) => void;
type GutterEnter = (line: number) => void;

interface GutterProps {
  side: DiffSide;
  text: number | null;
  target: number | null;
  kind?: string;
  selected?: boolean;
  commented?: boolean;
  onPointerDown: GutterDown;
  onPointerEnter: GutterEnter;
}

function DiffGutter({ side, text, target, kind, selected, commented, onPointerDown, onPointerEnter }: GutterProps): ReactElement {
  return (
    <span
      className="rc-diff-gutter"
      aria-hidden="true"
      data-side={side}
      data-review-line={target ?? undefined}
      data-interactive={target !== null ? "true" : undefined}
      data-kind={kind}
      data-selected={selected ? "true" : undefined}
      data-commented={commented ? "true" : undefined}
      onPointerDown={target !== null ? (event) => onPointerDown(target, event) : undefined}
      onPointerEnter={target !== null ? () => onPointerEnter(target) : undefined}
    >
      {text ?? ""}
    </span>
  );
}

type PaintedToken = DiffToken & { find?: FindMark };

/** Syntax colour, word emphasis and find marks; plain unmarked runs stay bare text nodes to keep the DOM small. */
function DiffTokens({ tokens, reveal }: { tokens: readonly PaintedToken[]; reveal: boolean }): ReactElement {
  return (
    <>
      {tokens.map((token, index) => {
        const text = reveal ? <BidiSafeText text={token.text} /> : token.text;
        const className = cx(token.kind !== "plain" && `hl-${token.kind}`, token.changed && "rc-diff-word", findMarkClass(token.find));
        return className ? (
          <span key={index} className={className}>
            {text}
          </span>
        ) : (
          <Fragment key={index}>{text}</Fragment>
        );
      })}
    </>
  );
}

interface DiffModel {
  /** Tokens per line `index`; filled lazily for revealed context rows so row identity stays stable. */
  tokens: Map<number, readonly DiffToken[]>;
  context: FullFileContext | null;
  added: number;
  removed: number;
  reveal: boolean;
  digits: number;
  language: HighlightLanguage;
}

function lineTokens(model: DiffModel, line: DiffHunkLine): readonly DiffToken[] {
  const known = model.tokens.get(line.index);
  if (known) return known;
  const full = model.context && line.index >= model.context.base ? fullFileLineTokens(model.context, line) : null;
  const tokens: DiffToken[] = full
    ? full.map((token) => ({ kind: token.kind, text: token.text, changed: false }))
    : [{ kind: "plain", text: diffLineContent(line), changed: false }];
  model.tokens.set(line.index, tokens);
  return tokens;
}

function paint(tokens: readonly DiffToken[], ranges: readonly FindRange[] | undefined): readonly PaintedToken[] {
  return ranges ? markFindRanges(tokens, ranges) : tokens;
}

interface RowCallbacks {
  commentable: boolean;
  onGutterPointerDown: GutterDown;
  onGutterPointerEnter: GutterEnter;
}

interface UnifiedRowProps extends RowCallbacks {
  line: DiffHunkLine;
  slotIndex: number;
  tokens: readonly PaintedToken[];
  reveal: boolean;
  change: number | undefined;
  selected: boolean;
  commented: boolean;
}

const UnifiedRow = memo(function UnifiedRow({ line, slotIndex, tokens, reveal, change, commentable, selected, commented, onGutterPointerDown, onGutterPointerEnter }: UnifiedRowProps): ReactElement {
  const oldTarget = commentable && line.oldLine !== null ? viewerLine(slotIndex, "old") : null;
  const newTarget = commentable && line.newLine !== null ? viewerLine(slotIndex, "new") : null;
  return (
    <div
      className={cx("rc-diff-row", rowClass(line))}
      data-kind={line.kind}
      data-change={change}
      data-line={newTarget ?? oldTarget ?? undefined}
      data-selected={selected ? "true" : undefined}
      data-commented={commented ? "true" : undefined}
    >
      <DiffGutter side="old" text={line.oldLine} target={oldTarget} onPointerDown={onGutterPointerDown} onPointerEnter={onGutterPointerEnter} />
      <DiffGutter side="new" text={line.newLine} target={newTarget} onPointerDown={onGutterPointerDown} onPointerEnter={onGutterPointerEnter} />
      <span className="rc-diff-code" data-line-text="" data-kind={line.kind}>
        {line.text ? <DiffTokens tokens={tokens} reveal={reveal} /> : " "}
      </span>
    </div>
  );
});

type GapDirection = "up" | "down" | "all";

/** A collapsed unchanged region: hidden line count, the hunk's section text, and expand buttons in the gutters. */
const GapRow = memo(function GapRow({ view, onExpand }: { view: DiffGapView; onExpand: (gap: DiffGap, direction: GapDirection) => void }): ReactElement {
  const { t } = useI18n();
  const { gap, hidden, section } = view;
  const small = hidden <= GAP_EXPAND_STEP;
  const button = (direction: GapDirection, label: string, icon: ReactElement, text?: string): ReactElement => (
    <button key={direction} type="button" className="rc-diff-gap-btn" aria-label={label} title={label} onClick={() => onExpand(gap, direction)}>
      {icon}
      {text ? <span>{text}</span> : null}
    </button>
  );
  const step = String(GAP_EXPAND_STEP);
  return (
    <div className="rc-diff-row rc-diff-gap" data-kind="gap" data-gap={gap.id}>
      <span className="rc-diff-gap-actions">
        {small
          ? button("all", t("diff.gap.expandAll", { count: hidden }), <ChevronsUpDown />)
          : [
              gap.edge !== "end" ? button("up", t("diff.gap.expandUp", { count: GAP_EXPAND_STEP }), <ChevronUp />, step) : null,
              gap.edge !== "start" ? button("down", t("diff.gap.expandDown", { count: GAP_EXPAND_STEP }), <ChevronDown />, step) : null,
              button("all", t("diff.gap.expandAll", { count: hidden }), <ChevronsUpDown />, t("diff.gap.all")),
            ]}
      </span>
      <span className="rc-diff-gap-label">
        <span className="rc-diff-gap-count">{t(hidden === 1 ? "diff.gap.hidden.one" : "diff.gap.hidden", { count: hidden })}</span>
        {section ? <span className="rc-diff-gap-section"><BidiSafeText text={section} /></span> : null}
      </span>
    </div>
  );
});

interface SplitCellProps extends RowCallbacks {
  side: DiffSide;
  line: DiffHunkLine | null;
  slotIndex: number | null;
  tokens: readonly PaintedToken[] | null;
  reveal: boolean;
  selected: boolean;
  commented: boolean;
}

function SplitCell({ side, line, slotIndex, tokens, reveal, commentable, selected, commented, onGutterPointerDown, onGutterPointerEnter }: SplitCellProps): ReactElement {
  const number = line === null ? null : side === "old" ? line.oldLine : line.newLine;
  const target = commentable && line !== null && number !== null && slotIndex !== null ? viewerLine(slotIndex, side) : null;
  const kind = line === null ? "empty" : line.kind;
  return (
    <>
      <DiffGutter
        side={side}
        text={number}
        target={target}
        kind={kind}
        selected={selected}
        commented={commented}
        onPointerDown={onGutterPointerDown}
        onPointerEnter={onGutterPointerEnter}
      />
      <span
        className="rc-diff-code"
        data-line-text=""
        data-side={side}
        data-kind={kind}
        data-cell-line={target ?? undefined}
        data-file-line={number ?? undefined}
        data-selected={selected ? "true" : undefined}
      >
        {tokens && line?.text ? <DiffTokens tokens={tokens} reveal={reveal} /> : " "}
      </span>
    </>
  );
}

interface SplitRowProps extends RowCallbacks {
  row: DiffSplitRow;
  model: DiffModel;
  gaps: ReadonlyMap<number, DiffGapView>;
  slotByIndex: ReadonlyMap<number, number>;
  findRanges: ReadonlyMap<number, readonly FindRange[]>;
  onExpand: (gap: DiffGap, direction: GapDirection) => void;
  selectedRange: SelectedRange;
  commentedLines: ReadonlySet<number> | undefined;
}

function SplitRow({ row, model, gaps, slotByIndex, findRanges, onExpand, selectedRange, commentedLines, ...callbacks }: SplitRowProps): ReactElement {
  if (row.kind === "full") {
    const gap = gaps.get(row.line.index);
    if (gap) return <GapRow view={gap} onExpand={onExpand} />;
    return (
      <div className={cx("rc-diff-row", rowClass(row.line))} data-kind={row.line.kind}>
        <span className="rc-diff-code rc-diff-full" data-kind={row.line.kind}>
          {row.line.text ? <BidiSafeText text={row.line.text} /> : " "}
        </span>
      </div>
    );
  }
  if (row.kind === "notice") {
    return (
      <div className="rc-diff-row rc-diff-row--split" data-kind="notice">
        <span className="rc-diff-gutter" aria-hidden="true" data-side="old" data-kind={row.old ? "notice" : "empty"} />
        <span className="rc-diff-code" data-side="old" data-kind={row.old ? "notice" : "empty"}>
          {row.old ? <BidiSafeText text={row.old.text} /> : " "}
        </span>
        <span className="rc-diff-gutter" aria-hidden="true" data-side="new" data-kind={row.new ? "notice" : "empty"} />
        <span className="rc-diff-code" data-side="new" data-kind={row.new ? "notice" : "empty"}>
          {row.new ? <BidiSafeText text={row.new.text} /> : " "}
        </span>
      </div>
    );
  }
  const oldPos = row.old !== null ? (slotByIndex.get(row.old.index) ?? null) : null;
  const newPos = row.new !== null ? (slotByIndex.get(row.new.index) ?? null) : null;
  const oldSlot = oldPos !== null && row.old?.oldLine !== null ? viewerLine(oldPos, "old") : null;
  const newSlot = newPos !== null && row.new?.newLine !== null ? viewerLine(newPos, "new") : null;
  const commentable = callbacks.commentable;
  const cellTokens = (line: DiffHunkLine | null): readonly PaintedToken[] | null =>
    line ? paint(lineTokens(model, line), findRanges.get(line.index)) : null;
  return (
    <div
      className="rc-diff-row rc-diff-row--split"
      data-change={row.change ?? undefined}
      data-line={commentable ? (newSlot ?? oldSlot ?? undefined) : undefined}
    >
      <SplitCell
        side="old"
        line={row.old}
        slotIndex={oldPos}
        tokens={cellTokens(row.old)}
        reveal={model.reveal}
        selected={inSelection(selectedRange, oldSlot)}
        commented={oldSlot !== null && (commentedLines?.has(oldSlot) ?? false)}
        {...callbacks}
      />
      <SplitCell
        side="new"
        line={row.new}
        slotIndex={newPos}
        tokens={cellTokens(row.new)}
        reveal={model.reveal}
        selected={inSelection(selectedRange, newSlot)}
        commented={newSlot !== null && (commentedLines?.has(newSlot) ?? false)}
        {...callbacks}
      />
    </div>
  );
}

/** Widest content per side in monospace columns, so split columns line up when not wrapping. */
function splitWidths(rows: readonly DiffSplitRow[]): { old: number; new: number } {
  const width = (line: DiffHunkLine | null): number => (line === null ? 0 : displayColumns(diffLineContent(line)));
  let oldMax = 0;
  let newMax = 0;
  for (const row of rows) {
    if (row.kind === "full") continue;
    oldMax = Math.max(oldMax, width(row.old));
    newMax = Math.max(newMax, width(row.new));
  }
  return { old: oldMax, new: newMax };
}

function digitsFor(lines: readonly DiffHunkLine[]): number {
  let max = 0;
  for (const { oldLine, newLine } of lines) max = Math.max(max, oldLine ?? 0, newLine ?? 0);
  return Math.max(2, String(max).length);
}

function isFileBoundaryHeader(line: DiffHunkLine): boolean {
  return (
    line.kind === "header" &&
    (line.text.startsWith("diff --git ") || line.text.startsWith("--- ") || line.text.startsWith("+++ "))
  );
}

const BARE_HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@\s*$/;

/**
 * Omit redundant single-file git preamble (`diff --git`, `index`, `---`, `+++`, mode lines) and
 * a bare leading `@@ ... @@` hunk header (the line-number gutters already show the starting line;
 * trailing function context on the leading hunk and separators before subsequent hunks are kept).
 * Multi-file diffs and header-only diffs (pure rename/mode change with no hunks) stay intact.
 * Original `line.index` values are preserved so review comment anchoring stays aligned.
 */
function visibleDiffLines(lines: readonly DiffHunkLine[]): readonly DiffHunkLine[] {
  const firstHunk = lines.findIndex((line) => line.kind === "hunk");
  if (firstHunk < 0) return lines;
  for (let i = 0; i < firstHunk; i += 1) {
    if (lines[i]?.kind !== "header") return lines;
  }
  for (let i = firstHunk + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line && isFileBoundaryHeader(line)) return lines;
  }
  const firstHunkLine = lines[firstHunk];
  const start = firstHunkLine && BARE_HUNK_HEADER.test(firstHunkLine.text) && firstHunk + 1 < lines.length
    ? firstHunk + 1
    : firstHunk;
  return lines.slice(start);
}

function buildDiffModel(
  allLines: readonly DiffHunkLine[],
  unifiedDiff: string,
  path: string | undefined,
  context: FullFileContext | null,
  oldText: string | null,
  newText: string | null,
  highlight: Highlight,
): DiffModel {
  let syntax: Map<number, HighlightToken[]> | null = null;
  const hunkSyntax = (): Map<number, HighlightToken[]> => (syntax ??= highlightDiffLines(allLines, path, highlight));
  const inline = inlineChangesForLines(allLines);
  const tokens = new Map<number, readonly DiffToken[]>();
  let added = 0;
  let removed = 0;
  for (const line of allLines) {
    if (line.kind === "add") added += 1;
    else if (line.kind === "del") removed += 1;
    else if (line.kind !== "context") continue;
    const base = (context ? fullFileLineTokens(context, line) : null) ?? hunkSyntax().get(line.index);
    const ranges = inline.get(line.index);
    if (base || ranges) tokens.set(line.index, overlayInlineRanges(base ?? [{ kind: "plain", text: diffLineContent(line) }], ranges));
  }
  const reveal =
    hasHiddenControls(unifiedDiff) ||
    (context !== null && ((oldText !== null && hasHiddenControls(oldText)) || (newText !== null && hasHiddenControls(newText))));
  return {
    tokens,
    context,
    added,
    removed,
    reveal,
    digits: context
      ? Math.max(2, String(Math.max(context.oldLines.length, context.newLines.length)).length)
      : digitsFor(allLines),
    language: diffLanguage(allLines, path),
  };
}

/** Everything the surface renders for one patch: the model, the rows after expansion, and change anchors. */
interface DiffView {
  model: DiffModel;
  lines: readonly DiffHunkLine[];
  gaps: ReadonlyMap<number, DiffGapView>;
  changeStarts: ReadonlyMap<number, number>;
  changeCount: number;
  /** Whole-file contents line up with the patch and some unchanged lines exist to reveal. */
  canShowFull: boolean;
  showFull: boolean;
  toggleFull: () => void;
  expand: (gap: DiffGap, direction: GapDirection) => void;
  labels: { old: string; new: string } | null;
}

const NO_GAPS: ReadonlyMap<number, DiffGapView> = new Map();

function useDiffView(
  allLines: readonly DiffHunkLine[],
  unifiedDiff: string,
  path: string | undefined,
  contents: DiffSideContents | null,
  ignoreWhitespace = false,
): DiffView {
  const oldText = contents?.oldText ?? null;
  const newText = contents?.newText ?? null;
  const hasContents = contents != null && (oldText !== null || newText !== null);
  const context = useMemo(
    () => (hasContents ? buildFullFileContext(allLines, oldText, newText, ignoreWhitespace) : null),
    [hasContents, allLines, oldText, newText, ignoreWhitespace],
  );
  // Colours may arrive later than the rows, so they live apart from `context`, which the rows depend on.
  const highlight = useBackgroundHighlight(unifiedDiff);
  const model = useMemo(() => {
    const coloured = context && colourFullFile(context, oldText, newText, diffLanguage(allLines, path), highlight);
    return buildDiffModel(allLines, unifiedDiff, path, coloured, oldText, newText, highlight);
  }, [allLines, unifiedDiff, path, context, oldText, newText, highlight]);
  // Expansion belongs to one patch: a refresh or a whitespace toggle starts collapsed again.
  const [expansion, setExpansion] = useState<{ owner: FullFileContext | null; state: GapExpansionState }>({ owner: null, state: {} });
  const state = expansion.owner === context ? expansion.state : {};
  const [showFullChoice, setShowFull] = useState(false);
  const canShowFull = context !== null && context.gaps.some((gap) => gap.count > 0);
  const showFull = canShowFull && showFullChoice;
  const display = useMemo(
    () => (context ? buildDiffDisplay(allLines, context, state, showFull) : { lines: visibleDiffLines(allLines), gaps: NO_GAPS }),
    [allLines, context, state, showFull],
  );
  const nav = useMemo(() => {
    const blocks = diffChangeBlocks(display.lines);
    return { changeStarts: new Map(blocks.map((block, index) => [block.start, index])), changeCount: blocks.length };
  }, [display.lines]);
  const expand = useCallback(
    (gap: DiffGap, direction: GapDirection) =>
      setExpansion((previous) => {
        const base = previous.owner === context ? previous.state : {};
        const next = direction === "up" ? expandGapUp(base, gap) : direction === "down" ? expandGapDown(base, gap) : expandGapAll(base, gap);
        return { owner: context, state: next };
      }),
    [context],
  );
  const toggleFull = useCallback(() => {
    setShowFull((value) => !value);
    // Collapsing returns to the plain hunks rather than to earlier partial expansions.
    setExpansion({ owner: context, state: {} });
  }, [context]);
  const oldLabel = contents?.oldLabel ?? "";
  const newLabel = contents?.newLabel ?? "";
  const labels = oldLabel || newLabel ? { old: oldLabel, new: newLabel } : null;
  return { model, lines: display.lines, gaps: display.gaps, ...nav, canShowFull, showFull, toggleFull, expand, labels };
}

interface DiffToolbarProps {
  view: DiffView;
  unifiedDiff: string;
  layout: DiffLayout;
  onLayout: (layout: DiffLayout) => void;
  wrap: boolean;
  onWrap: () => void;
  current: number;
  onNavigate: (step: 1 | -1) => void;
  onFind: (() => void) | null;
  ignoreWhitespace: boolean | undefined;
  onIgnoreWhitespaceChange: ((next: boolean) => void) | undefined;
}

function DiffToolbar({ view, unifiedDiff, layout, onLayout, wrap, onWrap, current, onNavigate, onFind, ignoreWhitespace, onIgnoreWhitespaceChange }: DiffToolbarProps): ReactElement {
  const { t } = useI18n();
  const { copied, copy } = useCopyFeedback();
  const { model, changeCount } = view;
  const hasChanges = changeCount > 0;
  const position =
    current >= 0
      ? t("diff.nav.position", { current: current + 1, total: changeCount })
      : t(changeCount === 1 ? "diff.nav.count.one" : "diff.nav.count", { count: changeCount });
  return (
    <div className={cx("rc-diff-toolbar", VIEWER_TOOLBAR_CLASS)}>
      {model.language !== "plain" ? <ViewerLanguageChip label={highlightLanguageLabel(model.language)} /> : null}
      <DiffStatCounts added={model.added} removed={model.removed} className="flex-none" />
      <span className="ms-auto" />
      {hasChanges ? (
        <span className="flex flex-none items-center" role="group" aria-label={t("diff.nav.label")}>
          <ViewerToolButton icon={<ChevronUp />} title={t(onFind ? "diff.nav.prevKey" : "diff.nav.prev")} onClick={() => onNavigate(-1)} />
          <span className="rc-viewer-meta min-w-[2.6rem] px-0.5 text-center tabular-nums" aria-live="polite">
            {position}
          </span>
          <ViewerToolButton icon={<ChevronDown />} title={t(onFind ? "diff.nav.nextKey" : "diff.nav.next")} onClick={() => onNavigate(1)} />
        </span>
      ) : null}
      <span className="rc-seg flex-none" role="group" aria-label={t("diff.layout.label")}>
        <ViewerToolButton
          icon={<Rows2 />}
          label={t("diff.layout.unified")}
          labelClassName="@max-[30rem]:sr-only"
          pressed={layout === "unified"}
          onClick={() => onLayout("unified")}
        />
        <ViewerToolButton
          icon={<Columns2 />}
          label={t("diff.layout.split")}
          labelClassName="@max-[30rem]:sr-only"
          pressed={layout === "split"}
          onClick={() => onLayout("split")}
        />
      </span>
      {view.canShowFull ? (
        <ViewerToolButton
          icon={view.showFull ? <FoldVertical /> : <UnfoldVertical />}
          label={view.showFull ? t("diff.fullFile.collapse") : t("diff.fullFile.show")}
          labelClassName="@max-[46rem]:sr-only"
          pressed={view.showFull}
          onClick={view.toggleFull}
        />
      ) : null}
      {onIgnoreWhitespaceChange ? (
        <ViewerToolButton
          icon={<Pilcrow />}
          title={t("diff.ignoreWhitespace")}
          pressed={ignoreWhitespace === true}
          onClick={() => onIgnoreWhitespaceChange(!ignoreWhitespace)}
        />
      ) : null}
      <ViewerToolButton
        icon={<WrapText />}
        label={wrap ? t("diff.wrap.on") : t("diff.wrap.off")}
        labelClassName="@max-[38rem]:sr-only"
        title={t("diff.wrap.title")}
        pressed={wrap}
        onClick={onWrap}
      />
      {onFind ? <ViewerToolButton icon={<Search />} title={t("find.open")} onClick={onFind} /> : null}
      <ViewerToolButton
        icon={copied ? <Check /> : <Copy />}
        title={copied ? t("richOutput.code.copied") : t("diff.copy")}
        confirmed={copied}
        onClick={() => copy(unifiedDiff)}
      />
    </div>
  );
}

/** Original / Modified captions over the two Split columns, pinned while scrolling. */
function SplitSideHeaders({ labels }: { labels: DiffView["labels"] }): ReactElement {
  const { t } = useI18n();
  const cell = (caption: string, label: string | undefined, side: DiffSide): ReactElement => (
    <span className="rc-diff-sidehead-cell" data-side={side}>
      <span className="rc-diff-sidehead-caption">{caption}</span>
      {label ? <span className="rc-diff-sidehead-ref">{label}</span> : null}
    </span>
  );
  return (
    <div className="rc-diff-row rc-diff-row--split rc-diff-sidehead" aria-hidden="true">
      {cell(t("diff.side.original"), labels?.old, "old")}
      {cell(t("diff.side.modified"), labels?.new, "new")}
    </div>
  );
}

/** Height of a plain diff row, and what an unchanged-region bar has on top of it (`.rc-diff-gap`). */
const DIFF_ROW_PX = 18.6;
const GAP_ROW_EXTRA_PX = 11.8;

interface DiffSurfaceProps extends Pick<DiffBlockProps, "unifiedDiff" | "className" | "fill" | "fullViewer" | "ignoreWhitespace" | "onIgnoreWhitespaceChange" | "commandsRef"> {
  view: DiffView;
  layout: DiffLayout;
  onLayout: (layout: DiffLayout) => void;
  bodyRef: RefObject<HTMLDivElement | null>;
  selectedRange?: SelectedRange;
  commentedLines?: ReadonlySet<number>;
  onGutterPointerDown?: (line: number, event: ReactPointerEvent<HTMLSpanElement>) => void;
  onGutterPointerEnter?: (line: number) => void;
}

function DiffSurface({
  unifiedDiff,
  view,
  className,
  layout,
  onLayout,
  fill = false,
  fullViewer = false,
  ignoreWhitespace,
  onIgnoreWhitespaceChange,
  commandsRef,
  bodyRef,
  selectedRange,
  commentedLines,
  onGutterPointerDown,
  onGutterPointerEnter,
}: DiffSurfaceProps): ReactElement | null {
  const [wrapChoice, setWrapChoice] = useState<boolean | null>(null);
  const wrapByDefault = useDevicePref("diff.wrap");
  // Split halves are narrow, so they wrap unless the reader says otherwise.
  const wrap = wrapChoice ?? (wrapByDefault || layout === "split");
  const [current, setCurrent] = useState(-1);
  const { model, lines, gaps, changeStarts, changeCount, expand } = view;
  const slotByIndex = useMemo(() => new Map(lines.map((line, pos) => [line.index, pos])), [lines]);
  const splitRows = useMemo(() => (layout === "split" ? buildSplitRows(lines) : null), [layout, lines]);
  const widths = useMemo(() => (splitRows ? splitWidths(splitRows) : null), [splitRows]);
  const sideHeaders = fullViewer && splitRows !== null;

  /** Where each diff line and each change is drawn: its row in the current layout. */
  const rowOf = useMemo(() => {
    const byLine = new Map<number, number>();
    const byChange = new Map<number, number>();
    const taller = new Map<number, number>();
    if (splitRows) {
      splitRows.forEach((row, pos) => {
        if (row.kind === "full") {
          byLine.set(row.line.index, pos);
          if (gaps.has(row.line.index)) taller.set(pos, GAP_ROW_EXTRA_PX);
          return;
        }
        if (row.old) byLine.set(row.old.index, pos);
        if (row.new) byLine.set(row.new.index, pos);
        if (row.kind === "pair" && row.change !== null) byChange.set(row.change, pos);
      });
    } else {
      lines.forEach((line, pos) => {
        byLine.set(line.index, pos);
        if (gaps.has(line.index)) taller.set(pos, GAP_ROW_EXTRA_PX);
        const change = changeStarts.get(line.index);
        if (change !== undefined) byChange.set(change, pos);
      });
    }
    return { byLine, byChange, taller };
  }, [splitRows, lines, gaps, changeStarts]);
  const rowText = useCallback(
    (pos: number): string => {
      const text = (line: DiffHunkLine | null | undefined): string => (line?.text ? diffLineContent(line) : " ");
      const row = splitRows?.[pos];
      if (!row) return text(lines[pos]);
      return row.kind === "full" ? text(row.line) : `${text(row.old)}\n${text(row.new)}`;
    },
    [splitRows, lines],
  );
  const pinnedLine = selectedRange ? lines[Math.floor((selectedRange.startLine - 1) / 2)] : undefined;
  const list = useRowWindow({
    count: splitRows?.length ?? lines.length,
    rowHeight: DIFF_ROW_PX,
    extraHeight: rowOf.taller,
    scrollRef: bodyRef,
    rowsRef: bodyRef,
    leading: sideHeaders ? 1 : 0,
    wrap,
    enabled: fill,
    pinnedRow: pinnedLine && rowOf.byLine.get(pinnedLine.index),
    rowText,
  });
  const { reveal, windowed } = list;
  const unifiedColumns = useMemo(
    () => (windowed && !splitRows ? lines.reduce((widest, line) => Math.max(widest, displayColumns(diffLineContent(line))), 0) : 0),
    [windowed, splitRows, lines],
  );
  const findRows = useCallback(() => (fullViewer ? diffFindRows(lines) : []), [fullViewer, lines]);
  const revealMatch = useCallback((index: number) => reveal(rowOf.byLine.get(index) ?? 0, ".rc-find-active"), [reveal, rowOf]);
  const find = useCodeFind(findRows, bodyRef, revealMatch);

  const commentable = onGutterPointerDown !== undefined;
  const downRef = useLatestRef(onGutterPointerDown);
  const enterRef = useLatestRef(onGutterPointerEnter);
  const handleDown = useCallback<GutterDown>((line, event) => downRef.current?.(line, event), [downRef]);
  const handleEnter = useCallback<GutterEnter>((line) => enterRef.current?.(line), [enterRef]);

  const jump = useCallback(
    (change: number): void => {
      setCurrent(change);
      const row = bodyRef.current?.querySelector(`[data-change="${change}"]`);
      if (row) row.scrollIntoView({ block: "center", inline: "nearest" });
      else reveal(rowOf.byChange.get(change) ?? 0);
    },
    [bodyRef, reveal, rowOf],
  );
  const navigate = useCallback(
    (step: 1 | -1): void => {
      if (changeCount === 0) return;
      const from = Math.min(current, changeCount - 1);
      jump(from < 0 ? (step > 0 ? 0 : changeCount - 1) : (from + step + changeCount) % changeCount);
    },
    [changeCount, current, jump],
  );
  const showFind = find.show;
  useImperativeHandle(commandsRef, () => ({ navigate, openFind: showFind }), [navigate, showFind]);

  const ruler = useMemo(() => {
    if (!fullViewer) return null;
    let change: number | null = null;
    const rows = splitRows
      ? splitRows.map((row) => {
          if (row.kind !== "pair") return { del: false, add: false, change: null };
          if (row.change !== null) change = row.change;
          const del = row.old?.kind === "del";
          const add = row.new?.kind === "add";
          return { del, add, change: del || add ? change : null };
        })
      : lines.map((line) => {
          const start = changeStarts.get(line.index);
          if (start !== undefined) change = start;
          const del = line.kind === "del";
          const add = line.kind === "add";
          return { del, add, change: del || add ? change : null };
        });
    return { runs: rulerRuns(rows), total: rows.length };
  }, [fullViewer, splitRows, lines, changeStarts]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!fullViewer || event.defaultPrevented) return;
    const command = diffKeyCommand(event);
    if (command === null) return;
    event.preventDefault();
    if (command === "find") find.show();
    else navigate(command === "next" ? 1 : -1);
  };

  if (lines.length === 0) return null;
  const style: CSSProperties & Record<string, string> = {
    unicodeBidi: "isolate",
    "--rc-diff-digits": String(model.digits),
    ...(widths ? { "--rc-split-old-w": `calc(${widths.old}ch + 2.4rem)`, "--rc-split-new-w": `calc(${widths.new}ch + 2.4rem)` } : {}),
    // Lines that are not drawn still count for the sheet's width.
    ...(unifiedColumns > 0 && !wrap ? { "--rc-diff-sheet-w": `calc(${unifiedColumns + 2 * model.digits} * 1ch + 4.9rem)` } : {}),
    ...(windowed ? { overflowAnchor: "none" } : {}),
  };
  const callbacks: RowCallbacks = { commentable, onGutterPointerDown: handleDown, onGutterPointerEnter: handleEnter };
  const body = (
    <div
      ref={bodyRef}
      style={style}
      onCopy={windowed ? list.onCopy : undefined}
      data-layout={layout}
      data-wrap={wrap ? "true" : undefined}
      tabIndex={fullViewer ? 0 : undefined}
      className={cx(
        "rc-diff-body pcr-scroll relative font-mono text-[12px] leading-[1.55]",
        sideHeaders ? "pb-1.5" : "py-1.5",
        fill ? "min-h-0 flex-1 overflow-auto" : "overflow-x-auto",
        fullViewer && "min-w-0 outline-none",
      )}
    >
      {sideHeaders ? <SplitSideHeaders labels={view.labels} /> : null}
      {list.parts.flatMap((part, partIndex) => {
        if (part.kind === "space") return [<div key={`space:${partIndex}`} aria-hidden="true" style={{ height: part.height }} />];
        if (splitRows) {
          return splitRows.slice(part.from, part.to).map((row) => (
            <SplitRow
              key={row.kind === "full" ? `f:${row.line.index}` : `${row.kind}:${row.old?.index ?? "_"}:${row.new?.index ?? "_"}`}
              row={row}
              model={model}
              gaps={gaps}
              slotByIndex={slotByIndex}
              findRanges={find.ranges}
              onExpand={expand}
              selectedRange={selectedRange}
              commentedLines={commentedLines}
              {...callbacks}
            />
          ));
        }
        return lines.slice(part.from, part.to).map((line, offset) => {
          const pos = part.from + offset;
          const gap = gaps.get(line.index);
          if (gap) return <GapRow key={line.index} view={gap} onExpand={expand} />;
          const slots = [line.oldLine !== null ? viewerLine(pos, "old") : null, line.newLine !== null ? viewerLine(pos, "new") : null];
          return (
            <UnifiedRow
              key={line.index}
              line={line}
              slotIndex={pos}
              tokens={paint(lineTokens(model, line), find.ranges.get(line.index))}
              reveal={model.reveal}
              change={changeStarts.get(line.index)}
              selected={slots.some((n) => inSelection(selectedRange, n))}
              commented={slots.some((n) => n !== null && (commentedLines?.has(n) ?? false))}
              {...callbacks}
            />
          );
        });
      })}
    </div>
  );
  return (
    <div
      dir="ltr"
      onKeyDown={fullViewer ? onKeyDown : undefined}
      className={cx("rc-diff", fill ? "rc-diff--pane flex min-h-0 flex-1 flex-col" : VIEWER_CARD_CLASS, className)}
    >
      <DiffToolbar
        view={view}
        unifiedDiff={unifiedDiff}
        layout={layout}
        onLayout={onLayout}
        wrap={wrap}
        onWrap={() => setWrapChoice(!wrap)}
        current={Math.min(current, changeCount - 1)}
        onNavigate={navigate}
        onFind={fullViewer ? find.show : null}
        ignoreWhitespace={ignoreWhitespace}
        onIgnoreWhitespaceChange={onIgnoreWhitespaceChange}
      />
      {fullViewer && ruler ? (
        <div className="rc-code rc-diff-sheet relative flex min-h-0 flex-1 bg-oak-deep">
          {body}
          <DiffOverviewRuler
            bodyRef={bodyRef}
            runs={ruler.runs}
            total={ruler.total}
            rowOffset={sideHeaders ? 1 : 0}
            activeChange={current}
            layoutKey={`${layout}:${wrap ? 1 : 0}:${lines.length}:${list.version}`}
            rowTop={windowed ? list.rowTop : undefined}
            onJump={jump}
          />
          <CodeFindBar find={find} returnFocusRef={bodyRef} className="end-6" />
        </div>
      ) : (
        <div className={cx("rc-code rc-diff-sheet bg-oak-deep", fill && "flex min-h-0 flex-1 flex-col")}>{body}</div>
      )}
    </div>
  );
}

type CommentRange = Pick<DraftLineComment, "startLine" | "endLine" | "diffSides">;

/** Maps display-ordered review slots to file lines and back, over the rows currently rendered (revealed context included). */
export function diffRanges(lines: readonly DiffHunkLine[]) {
  const position = (viewer: number) => {
    const pos = Math.floor((viewer - 1) / 2);
    const row = pos >= 0 && pos < lines.length ? lines[pos] : undefined;
    return viewer % 2
      ? { side: "old" as const, line: row?.oldLine }
      : { side: "new" as const, line: row?.newLine };
  };
  return {
    toCommentRange(range: CommentRange): CommentRange {
      const start = position(range.startLine);
      const end = position(range.endLine);
      if (start.line == null || end.line == null) return range;
      return { startLine: start.line, endLine: end.line, diffSides: { start: start.side, end: end.side } };
    },
    toViewerRange(comment: CommentRange): CommentRange | null {
      const sides = comment.diffSides;
      if (!sides) return null;
      const locate = (line: number, side: DiffSide): number | undefined => {
        const pos = lines.findIndex((row) => (side === "old" ? row.oldLine : row.newLine) === line);
        return pos >= 0 ? pos : undefined;
      };
      const start = locate(comment.startLine, sides.start);
      const end = locate(comment.endLine, sides.end);
      return start === undefined || end === undefined
        ? null
        : { startLine: viewerLine(start, sides.start), endLine: viewerLine(end, sides.end), diffSides: sides };
    },
  };
}

function sameSplitSide(anchor: number, target: number): boolean {
  return anchor % 2 === target % 2;
}

type SurfaceInput = Omit<DiffSurfaceProps, "bodyRef" | "selectedRange" | "commentedLines" | "onGutterPointerDown" | "onGutterPointerEnter">;

function ReviewableDiff({ reviewTarget, ...props }: SurfaceInput & { reviewTarget: DiffReviewTarget }): ReactElement {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const { reviewKey, title, relPath, projectId } = reviewTarget;
  const target = useMemo<LineCommentTarget>(() => ({ targetKind: "diff", title, ...(relPath === undefined ? {} : { relPath }) }), [title, relPath]);
  const ranges = useMemo(() => diffRanges(props.view.lines), [props.view.lines]);
  const review = useViewerLineComments({
    reviewKey,
    target,
    containerRef: bodyRef,
    contentKey: `${props.unifiedDiff}\u0000${props.view.lines.length}`,
    allowGutterTarget: props.layout === "split" ? sameSplitSide : undefined,
    ...ranges,
  });
  const { className, fill } = props;
  return (
    <div className={cx("min-w-0", fill && "flex min-h-0 flex-1 flex-col", className)}>
      <DiffSurface
        {...props}
        className={undefined}
        bodyRef={bodyRef}
        selectedRange={review.selectedRange}
        commentedLines={review.commentedLines}
        onGutterPointerDown={review.onGutterPointerDown}
        onGutterPointerEnter={review.onGutterPointerEnter}
      />
      <ViewerReviewBar reviewKey={reviewKey} sourceProjectId={projectId} className={fill ? undefined : "mt-1.5 rounded-lg"} />
      {review.layer}
    </div>
  );
}

function PlainDiff(props: SurfaceInput): ReactElement | null {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  return <DiffSurface {...props} bodyRef={bodyRef} />;
}

export function DiffBlock({
  reviewTarget,
  layout: controlledLayout,
  defaultLayout = "unified",
  onLayoutChange,
  path,
  contents = null,
  ...props
}: DiffBlockProps): ReactElement | null {
  const [ownLayout, setOwnLayout] = useState<DiffLayout | null>(null);
  const preferredLayout = useDevicePref("diff.layout");
  const layout = controlledLayout ?? ownLayout ?? (preferredLayout === "auto" ? defaultLayout : preferredLayout);
  const onLayout = useCallback(
    (next: DiffLayout) => {
      if (controlledLayout === undefined) setOwnLayout(next);
      onLayoutChange?.(next);
    },
    [controlledLayout, onLayoutChange],
  );
  const allLines = useMemo(() => parseUnifiedDiffLines(props.unifiedDiff), [props.unifiedDiff]);
  const view = useDiffView(allLines, props.unifiedDiff, path ?? reviewTarget?.relPath, contents, Boolean(props.ignoreWhitespace));
  if (reviewTarget) return <ReviewableDiff {...props} view={view} layout={layout} onLayout={onLayout} reviewTarget={reviewTarget} />;
  return <PlainDiff {...props} view={view} layout={layout} onLayout={onLayout} />;
}

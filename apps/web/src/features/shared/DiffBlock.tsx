/**
 * VS Code-style diff viewer on the theme's dark console: syntax-highlighted rows (language from the
 * path or the diff's own headers), word-level emphasis inside paired deleted / added lines, Unified or
 * Split layout, line wrap, previous / next change navigation and one-click copy.
 *
 * With a `reviewTarget`, rows that map to a file line become commentable in both layouts: press or drag
 * a gutter (old or new side) to comment on lines, or select text for a one-click substring comment.
 * Everything renders as React text nodes; nothing is injected as markup.
 */
import type { ProjectId } from "@acr/shared-types";
import { Check, ChevronDown, ChevronUp, Columns2, Copy, Rows2, WrapText } from "lucide-react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactElement, RefObject } from "react";
import { Fragment, memo, useCallback, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { cx, useLatestRef } from "../../ui";
import type { DraftLineComment, DiffSide } from "../inspector/composer/drafts";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import { BidiSafeText, hasHiddenControls } from "./bidiSafe";
import type { DiffHunkLine, DiffSplitRow } from "./diffHunkModel";
import { buildSplitRows, diffChangeBlocks, parseUnifiedDiffLines } from "./diffHunkModel";
import type { DiffToken } from "./diffInlineModel";
import { diffLanguage, diffLineContent, highlightDiffLines, inlineChangesForLines, overlayInlineRanges } from "./diffInlineModel";
import { ConsoleHeaderButton, useCopyFeedback } from "./HighlightedCode";
import { highlightLanguageLabel } from "./highlightCode";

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

/** Syntax colour plus word emphasis; plain unchanged runs stay bare text nodes to keep the DOM small. */
function DiffTokens({ tokens, reveal }: { tokens: readonly DiffToken[]; reveal: boolean }): ReactElement {
  return (
    <>
      {tokens.map((token, index) => {
        const text = reveal ? <BidiSafeText text={token.text} /> : token.text;
        const className = cx(token.kind !== "plain" && `hl-${token.kind}`, token.changed && "rc-diff-word");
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
  lines: readonly DiffHunkLine[];
  tokens: ReadonlyMap<number, readonly DiffToken[]>;
  /** Line `index` of each change run's first row -> its change number. */
  changeStarts: ReadonlyMap<number, number>;
  changeCount: number;
  added: number;
  removed: number;
  reveal: boolean;
  digits: number;
}

function lineTokens(model: DiffModel, line: DiffHunkLine): readonly DiffToken[] {
  return model.tokens.get(line.index) ?? [{ kind: "plain", text: diffLineContent(line), changed: false }];
}

interface RowCallbacks {
  commentable: boolean;
  onGutterPointerDown: GutterDown;
  onGutterPointerEnter: GutterEnter;
}

interface UnifiedRowProps extends RowCallbacks {
  line: DiffHunkLine;
  tokens: readonly DiffToken[];
  reveal: boolean;
  change: number | undefined;
  selected: boolean;
  commented: boolean;
}

const UnifiedRow = memo(function UnifiedRow({ line, tokens, reveal, change, commentable, selected, commented, onGutterPointerDown, onGutterPointerEnter }: UnifiedRowProps): ReactElement {
  const oldTarget = commentable && line.oldLine !== null ? viewerLine(line.index, "old") : null;
  const newTarget = commentable && line.newLine !== null ? viewerLine(line.index, "new") : null;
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

interface SplitCellProps extends RowCallbacks {
  side: DiffSide;
  line: DiffHunkLine | null;
  tokens: readonly DiffToken[] | null;
  reveal: boolean;
  selected: boolean;
  commented: boolean;
}

function SplitCell({ side, line, tokens, reveal, commentable, selected, commented, onGutterPointerDown, onGutterPointerEnter }: SplitCellProps): ReactElement {
  const number = line === null ? null : side === "old" ? line.oldLine : line.newLine;
  const target = commentable && line !== null && number !== null ? viewerLine(line.index, side) : null;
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
  selectedRange: SelectedRange;
  commentedLines: ReadonlySet<number> | undefined;
}

function SplitRow({ row, model, selectedRange, commentedLines, ...callbacks }: SplitRowProps): ReactElement {
  if (row.kind === "full") {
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
  const slot = (line: DiffHunkLine | null, side: DiffSide): number | null => (line === null ? null : viewerLine(line.index, side));
  const oldSlot = slot(row.old, "old");
  const newSlot = slot(row.new, "new");
  const commentable = callbacks.commentable;
  return (
    <div
      className="rc-diff-row rc-diff-row--split"
      data-change={row.change ?? undefined}
      data-line={commentable ? (newSlot ?? oldSlot ?? undefined) : undefined}
    >
      <SplitCell
        side="old"
        line={row.old}
        tokens={row.old ? lineTokens(model, row.old) : null}
        reveal={model.reveal}
        selected={inSelection(selectedRange, oldSlot)}
        commented={oldSlot !== null && (commentedLines?.has(oldSlot) ?? false)}
        {...callbacks}
      />
      <SplitCell
        side="new"
        line={row.new}
        tokens={row.new ? lineTokens(model, row.new) : null}
        reveal={model.reveal}
        selected={inSelection(selectedRange, newSlot)}
        commented={newSlot !== null && (commentedLines?.has(newSlot) ?? false)}
        {...callbacks}
      />
    </div>
  );
}

function isWideCodePoint(cp: number): boolean {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2600 && cp <= 0x27bf) ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      cp >= 0x20000)
  );
}

/** Monospace column width of `text` with `tab-size: 4` and East Asian / fullwidth glyphs counted as 2ch. */
export function displayColumns(text: string): number {
  let col = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp === 9) col += 4 - (col % 4);
    else col += isWideCodePoint(cp) ? 2 : 1;
  }
  return col;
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

function buildDiffModel(allLines: readonly DiffHunkLine[], unifiedDiff: string, path: string | undefined): DiffModel & { language: ReturnType<typeof diffLanguage> } {
  const lines = visibleDiffLines(allLines);
  const syntax = highlightDiffLines(allLines, path);
  const inline = inlineChangesForLines(allLines);
  const tokens = new Map<number, readonly DiffToken[]>();
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "add") added += 1;
    else if (line.kind === "del") removed += 1;
    else if (line.kind !== "context") continue;
    const base = syntax.get(line.index);
    const ranges = inline.get(line.index);
    if (base || ranges) tokens.set(line.index, overlayInlineRanges(base ?? [{ kind: "plain", text: diffLineContent(line) }], ranges));
  }
  const blocks = diffChangeBlocks(lines);
  return {
    lines,
    tokens,
    changeStarts: new Map(blocks.map((block, index) => [block.start, index])),
    changeCount: blocks.length,
    added,
    removed,
    reveal: hasHiddenControls(unifiedDiff),
    digits: digitsFor(lines),
    language: diffLanguage(allLines, path),
  };
}

interface DiffToolbarProps {
  model: DiffModel & { language: ReturnType<typeof diffLanguage> };
  unifiedDiff: string;
  layout: DiffLayout;
  onLayout: (layout: DiffLayout) => void;
  wrap: boolean;
  onWrap: () => void;
  current: number;
  onNavigate: (step: 1 | -1) => void;
}

function DiffToolbar({ model, unifiedDiff, layout, onLayout, wrap, onWrap, current, onNavigate }: DiffToolbarProps): ReactElement {
  const { t } = useI18n();
  const { copied, copy } = useCopyFeedback();
  const hasChanges = model.changeCount > 0;
  const position =
    current >= 0
      ? t("diff.nav.position", { current: current + 1, total: model.changeCount })
      : t(model.changeCount === 1 ? "diff.nav.count.one" : "diff.nav.count", { count: model.changeCount });
  return (
    <div className="rc-diff-toolbar pcr-wood-grain @container flex min-w-0 flex-none items-center gap-1.5 px-2 py-0.5 text-[11px] font-bold text-parchment-elevated">
      {model.language !== "plain" ? (
        <span className="rc-diff-lang flex-none rounded px-1.5 font-mono text-[10.5px] tracking-wide uppercase">{highlightLanguageLabel(model.language)}</span>
      ) : null}
      <span className="flex flex-none items-center gap-1.5 font-mono tabular-nums">
        <span className="rc-diff-stat-add">+{model.added}</span>
        <span className="rc-diff-stat-del">−{model.removed}</span>
      </span>
      <span className="ms-auto" />
      {hasChanges ? (
        <span className="flex flex-none items-center" role="group" aria-label={t("diff.nav.label")}>
          <ConsoleHeaderButton icon={<ChevronUp />} title={t("diff.nav.prev")} onClick={() => onNavigate(-1)} />
          <span className="min-w-[2.6rem] px-0.5 text-center font-mono text-[10.5px] tabular-nums opacity-85" aria-live="polite">
            {position}
          </span>
          <ConsoleHeaderButton icon={<ChevronDown />} title={t("diff.nav.next")} onClick={() => onNavigate(1)} />
        </span>
      ) : null}
      <span className="flex flex-none items-center" role="group" aria-label={t("diff.layout.label")}>
        <ConsoleHeaderButton
          icon={<Rows2 />}
          label={t("diff.layout.unified")}
          labelClassName="@max-[30rem]:sr-only"
          pressed={layout === "unified"}
          onClick={() => onLayout("unified")}
        />
        <ConsoleHeaderButton
          icon={<Columns2 />}
          label={t("diff.layout.split")}
          labelClassName="@max-[30rem]:sr-only"
          pressed={layout === "split"}
          onClick={() => onLayout("split")}
        />
      </span>
      <ConsoleHeaderButton
        icon={<WrapText />}
        label={wrap ? t("diff.wrap.on") : t("diff.wrap.off")}
        labelClassName="@max-[38rem]:sr-only"
        title={t("diff.wrap.title")}
        pressed={wrap}
        onClick={onWrap}
      />
      <ConsoleHeaderButton
        icon={copied ? <Check /> : <Copy />}
        title={copied ? t("richOutput.code.copied") : t("diff.copy")}
        onClick={() => copy(unifiedDiff)}
      />
    </div>
  );
}

interface DiffSurfaceProps extends Omit<DiffBlockProps, "reviewTarget" | "layout" | "defaultLayout" | "onLayoutChange"> {
  lines: readonly DiffHunkLine[];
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
  lines,
  className,
  path,
  layout,
  onLayout,
  fill = false,
  bodyRef,
  selectedRange,
  commentedLines,
  onGutterPointerDown,
  onGutterPointerEnter,
}: DiffSurfaceProps): ReactElement | null {
  const [wrapChoice, setWrapChoice] = useState<boolean | null>(null);
  // Split halves are narrow, so they wrap unless the reader says otherwise.
  const wrap = wrapChoice ?? layout === "split";
  const [current, setCurrent] = useState(-1);
  const model = useMemo(() => buildDiffModel(lines, unifiedDiff, path), [lines, unifiedDiff, path]);
  const splitRows = useMemo(() => (layout === "split" ? buildSplitRows(model.lines) : null), [layout, model.lines]);
  const widths = useMemo(() => (splitRows ? splitWidths(splitRows) : null), [splitRows]);

  const commentable = onGutterPointerDown !== undefined;
  const downRef = useLatestRef(onGutterPointerDown);
  const enterRef = useLatestRef(onGutterPointerEnter);
  const handleDown = useCallback<GutterDown>((line, event) => downRef.current?.(line, event), [downRef]);
  const handleEnter = useCallback<GutterEnter>((line) => enterRef.current?.(line), [enterRef]);

  const navigate = (step: 1 | -1): void => {
    if (model.changeCount === 0) return;
    const next = current < 0 ? (step > 0 ? 0 : model.changeCount - 1) : (current + step + model.changeCount) % model.changeCount;
    setCurrent(next);
    bodyRef.current?.querySelector(`[data-change="${next}"]`)?.scrollIntoView({ block: "center", inline: "nearest" });
  };

  if (model.lines.length === 0) return null;
  const style: CSSProperties & Record<string, string> = {
    unicodeBidi: "isolate",
    "--rc-diff-digits": String(model.digits),
    ...(widths ? { "--rc-split-old-w": `calc(${widths.old}ch + 2.4rem)`, "--rc-split-new-w": `calc(${widths.new}ch + 2.4rem)` } : {}),
  };
  const callbacks: RowCallbacks = { commentable, onGutterPointerDown: handleDown, onGutterPointerEnter: handleEnter };
  return (
    <div dir="ltr" className={cx("rc-code rc-diff rounded-xl border-2 border-oak bg-oak-deep", fill && "flex min-h-0 flex-1 flex-col", className)}>
      <DiffToolbar
        model={model}
        unifiedDiff={unifiedDiff}
        layout={layout}
        onLayout={onLayout}
        wrap={wrap}
        onWrap={() => setWrapChoice(!wrap)}
        current={current}
        onNavigate={navigate}
      />
      <div
        ref={bodyRef}
        style={style}
        data-layout={layout}
        data-wrap={wrap ? "true" : undefined}
        className={cx(
          "rc-diff-body pcr-scroll py-1.5 font-mono text-[12px] leading-[1.55]",
          fill ? "min-h-0 flex-1 overflow-auto" : "overflow-x-auto",
        )}
      >
        {splitRows
          ? splitRows.map((row) => (
              <SplitRow
                key={row.kind === "full" ? `f:${row.line.index}` : `${row.kind}:${row.old?.index ?? "_"}:${row.new?.index ?? "_"}`}
                row={row}
                model={model}
                selectedRange={selectedRange}
                commentedLines={commentedLines}
                {...callbacks}
              />
            ))
          : model.lines.map((line) => {
              const slots = [line.oldLine !== null ? viewerLine(line.index, "old") : null, line.newLine !== null ? viewerLine(line.index, "new") : null];
              return (
                <UnifiedRow
                  key={line.index}
                  line={line}
                  tokens={lineTokens(model, line)}
                  reveal={model.reveal}
                  change={model.changeStarts.get(line.index)}
                  selected={slots.some((n) => inSelection(selectedRange, n))}
                  commented={slots.some((n) => n !== null && (commentedLines?.has(n) ?? false))}
                  {...callbacks}
                />
              );
            })}
      </div>
    </div>
  );
}

type CommentRange = Pick<DraftLineComment, "startLine" | "endLine" | "diffSides">;

function diffRanges(lines: readonly DiffHunkLine[]) {
  const position = (viewer: number) => {
    const row = lines[Math.floor((viewer - 1) / 2)];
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
      const locate = (line: number, side: DiffSide) =>
        lines.findIndex((row) => (side === "old" ? row.oldLine : row.newLine) === line);
      const start = locate(comment.startLine, sides.start);
      const end = locate(comment.endLine, sides.end);
      return start < 0 || end < 0 ? null
        : { startLine: viewerLine(start, sides.start), endLine: viewerLine(end, sides.end), diffSides: sides };
    },
  };
}

function sameSplitSide(anchor: number, target: number): boolean {
  return anchor % 2 === target % 2;
}

function ReviewableDiff({
  lines,
  layout,
  onLayout,
  reviewTarget,
  ...props
}: Omit<DiffBlockProps, "reviewTarget" | "layout" | "defaultLayout" | "onLayoutChange"> & {
  lines: readonly DiffHunkLine[];
  layout: DiffLayout;
  onLayout: (layout: DiffLayout) => void;
  reviewTarget: DiffReviewTarget;
}): ReactElement {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const { reviewKey, title, relPath, projectId } = reviewTarget;
  const target = useMemo<LineCommentTarget>(() => ({ targetKind: "diff", title, ...(relPath === undefined ? {} : { relPath }) }), [title, relPath]);
  const ranges = useMemo(() => diffRanges(lines), [lines]);
  const review = useViewerLineComments({
    reviewKey,
    target,
    containerRef: bodyRef,
    contentKey: props.unifiedDiff,
    allowGutterTarget: layout === "split" ? sameSplitSide : undefined,
    ...ranges,
  });
  const { className, fill } = props;
  return (
    <div className={cx("min-w-0", fill && "flex min-h-0 flex-1 flex-col", className)}>
      <DiffSurface
        {...props}
        className={undefined}
        path={props.path ?? relPath}
        lines={lines}
        layout={layout}
        onLayout={onLayout}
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

function PlainDiff(
  props: Omit<DiffBlockProps, "reviewTarget" | "layout" | "defaultLayout" | "onLayoutChange"> & {
    lines: readonly DiffHunkLine[];
    layout: DiffLayout;
    onLayout: (layout: DiffLayout) => void;
  },
): ReactElement | null {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  return <DiffSurface {...props} bodyRef={bodyRef} />;
}

export function DiffBlock({ reviewTarget, layout: controlledLayout, defaultLayout = "unified", onLayoutChange, ...props }: DiffBlockProps): ReactElement | null {
  const [ownLayout, setOwnLayout] = useState<DiffLayout>(defaultLayout);
  const layout = controlledLayout ?? ownLayout;
  const onLayout = useCallback(
    (next: DiffLayout) => {
      if (controlledLayout === undefined) setOwnLayout(next);
      onLayoutChange?.(next);
    },
    [controlledLayout, onLayoutChange],
  );
  const lines = useMemo(() => parseUnifiedDiffLines(props.unifiedDiff), [props.unifiedDiff]);
  if (reviewTarget) return <ReviewableDiff {...props} lines={lines} layout={layout} onLayout={onLayout} reviewTarget={reviewTarget} />;
  return <PlainDiff {...props} lines={lines} layout={layout} onLayout={onLayout} />;
}

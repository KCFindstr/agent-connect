/**
 * Syntax-tinted unified diff viewer (warm oak console with mint / rose line washes) with old / new
 * line-number gutters. With a `reviewTarget`, rows that map to a file line become commentable: press or
 * drag a gutter to comment on lines, or select text for a one-click substring comment.
 */
import type { ProjectId } from "@acr/shared-types";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactElement, RefObject } from "react";
import { memo, useCallback, useMemo, useRef } from "react";

import { cx, useLatestRef } from "../../ui";
import type { DraftLineComment, DiffSide } from "../inspector/composer/drafts";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import { BidiSafeText } from "./bidiSafe";
import type { DiffHunkLine } from "./diffHunkModel";
import { parseUnifiedDiffLines } from "./diffHunkModel";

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
}

interface DiffRowProps {
  line: DiffHunkLine;
  commentable: boolean;
  selected: boolean;
  commented: boolean;
  onGutterPointerDown: (line: number, event: ReactPointerEvent<HTMLSpanElement>) => void;
  onGutterPointerEnter: (line: number) => void;
}

function DiffGutter({
  side,
  text,
  target,
  onPointerDown,
  onPointerEnter,
}: {
  side: "old" | "new";
  text: number | null;
  target: number | null;
  onPointerDown: DiffRowProps["onGutterPointerDown"];
  onPointerEnter: DiffRowProps["onGutterPointerEnter"];
}): ReactElement {
  return (
    <span
      className="rc-diff-gutter"
      aria-hidden="true"
      data-side={side}
      data-review-line={target ?? undefined}
      data-interactive={target !== null ? "true" : undefined}
      onPointerDown={target !== null ? (event) => onPointerDown(target, event) : undefined}
      onPointerEnter={target !== null ? () => onPointerEnter(target) : undefined}
    >
      {text ?? ""}
    </span>
  );
}

const DiffRow = memo(function DiffRow({ line, commentable, selected, commented, onGutterPointerDown, onGutterPointerEnter }: DiffRowProps): ReactElement {
  const oldTarget = commentable && line.oldLine !== null ? viewerLine(line.index, "old") : null;
  const newTarget = commentable && line.newLine !== null ? viewerLine(line.index, "new") : null;
  return (
    <span
      className={cx("rc-diff-row", rowClass(line))}
      data-kind={line.kind}
      data-line={newTarget ?? oldTarget ?? undefined}
      data-selected={selected ? "true" : undefined}
      data-commented={commented ? "true" : undefined}
    >
      <DiffGutter side="old" text={line.oldLine} target={oldTarget} onPointerDown={onGutterPointerDown} onPointerEnter={onGutterPointerEnter} />
      <DiffGutter side="new" text={line.newLine} target={newTarget} onPointerDown={onGutterPointerDown} onPointerEnter={onGutterPointerEnter} />
      <span className="rc-diff-code" data-line-text="">
        {line.text ? <BidiSafeText text={line.text} /> : " "}
      </span>
    </span>
  );
});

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

interface DiffRowsProps {
  lines: readonly DiffHunkLine[];
  className?: string;
  preRef?: RefObject<HTMLPreElement | null>;
  selectedRange?: { startLine: number; endLine: number } | null;
  commentedLines?: ReadonlySet<number>;
  onGutterPointerDown?: (line: number, event: ReactPointerEvent<HTMLSpanElement>) => void;
  onGutterPointerEnter?: (line: number) => void;
}

function DiffRows({ lines, className, preRef, selectedRange, commentedLines, onGutterPointerDown, onGutterPointerEnter }: DiffRowsProps): ReactElement {
  const displayLines = useMemo(() => visibleDiffLines(lines), [lines]);
  const digits = useMemo(() => digitsFor(displayLines), [displayLines]);
  const commentable = onGutterPointerDown !== undefined;
  const downRef = useLatestRef(onGutterPointerDown);
  const enterRef = useLatestRef(onGutterPointerEnter);
  const handleDown = useCallback((line: number, event: ReactPointerEvent<HTMLSpanElement>) => downRef.current?.(line, event), [downRef]);
  const handleEnter = useCallback((line: number) => enterRef.current?.(line), [enterRef]);
  const style: CSSProperties & Record<"--rc-diff-digits", string> = { unicodeBidi: "isolate", "--rc-diff-digits": String(digits) };
  return (
    <pre
      ref={preRef}
      dir="ltr"
      style={style}
      className={cx(
        "rc-code pcr-scroll overflow-x-auto rounded-xl border-2 border-oak bg-oak-deep py-2 font-mono text-[12px] leading-[1.55]",
        className,
      )}
    >
      {displayLines.map((line) => {
        const row = [line.oldLine !== null ? viewerLine(line.index, "old") : null,
          line.newLine !== null ? viewerLine(line.index, "new") : null];
        const selected = selectedRange != null && row.some((n) =>
          n !== null && n >= selectedRange.startLine && n <= selectedRange.endLine &&
          (selectedRange.startLine % 2 !== selectedRange.endLine % 2 || n % 2 === selectedRange.startLine % 2));
        const commented = row.some((n) => n !== null && (commentedLines?.has(n) ?? false));
        return (
          <DiffRow
            key={line.index}
            line={line}
            commentable={commentable}
            selected={selected}
            commented={commented}
            onGutterPointerDown={handleDown}
            onGutterPointerEnter={handleEnter}
          />
        );
      })}
    </pre>
  );
}

// Each visible diff row has a separate slot for each side, ordered top to bottom.
function viewerLine(index: number, side: DiffSide): number {
  return index * 2 + (side === "old" ? 1 : 2);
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

function ReviewableDiff({ lines, className, reviewTarget }: { lines: readonly DiffHunkLine[]; className?: string; reviewTarget: DiffReviewTarget }): ReactElement {
  const preRef = useRef<HTMLPreElement | null>(null);
  const { reviewKey, title, relPath, projectId } = reviewTarget;
  const target = useMemo<LineCommentTarget>(() => ({ targetKind: "diff", title, ...(relPath === undefined ? {} : { relPath }) }), [title, relPath]);
  const ranges = useMemo(() => diffRanges(lines), [lines]);
  const review = useViewerLineComments({ reviewKey, target, containerRef: preRef, ...ranges });
  return (
    <div className={cx("min-w-0", className)}>
      <DiffRows
        lines={lines}
        preRef={preRef}
        selectedRange={review.selectedRange}
        commentedLines={review.commentedLines}
        onGutterPointerDown={review.onGutterPointerDown}
        onGutterPointerEnter={review.onGutterPointerEnter}
      />
      <ViewerReviewBar reviewKey={reviewKey} sourceProjectId={projectId} className="mt-1.5 rounded-lg" />
      {review.layer}
    </div>
  );
}

export function DiffBlock({ unifiedDiff, className, reviewTarget }: DiffBlockProps): ReactElement {
  const lines = useMemo(() => parseUnifiedDiffLines(unifiedDiff), [unifiedDiff]);
  if (reviewTarget) return <ReviewableDiff lines={lines} className={className} reviewTarget={reviewTarget} />;
  return <DiffRows lines={lines} className={className} />;
}

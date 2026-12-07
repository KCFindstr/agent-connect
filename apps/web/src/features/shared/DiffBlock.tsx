/**
 * Syntax-tinted unified diff viewer (warm oak console with mint / rose line washes) with old / new
 * line-number gutters. With a `reviewTarget`, rows that map to a file line become commentable: press or
 * drag a gutter to comment on lines, or select text for a one-click substring comment.
 */
import type { ProjectId } from "@acr/shared-types";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactElement, RefObject } from "react";
import { memo, useCallback, useMemo, useRef } from "react";

import { cx, useLatestRef } from "../../ui";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import { BidiSafeText } from "./bidiSafe";
import type { DiffHunkLine } from "./diffHunkModel";
import { parseUnifiedDiffLines } from "./diffHunkModel";

export interface DiffStats {
  added: number;
  removed: number;
}

export function diffStats(unifiedDiff: string): DiffStats {
  let added = 0;
  let removed = 0;
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

function rowClass(line: DiffHunkLine): string {
  switch (line.kind) {
    case "header":
      return line.text.startsWith("+++") || line.text.startsWith("---") ? "text-gold-hi font-bold" : "text-parchment-elevated/85";
    case "hunk":
      return "text-lavender-hi";
    case "add":
      return "bg-mint/20 text-mint-hi";
    case "del":
      return "bg-rose/20 text-rose-hi";
    case "context":
      return "text-parchment-elevated/85";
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
      data-interactive={target !== null ? "true" : undefined}
      onPointerDown={target !== null ? (event) => onPointerDown(target, event) : undefined}
      onPointerEnter={target !== null ? () => onPointerEnter(target) : undefined}
    >
      {text ?? ""}
    </span>
  );
}

const DiffRow = memo(function DiffRow({ line, commentable, selected, commented, onGutterPointerDown, onGutterPointerEnter }: DiffRowProps): ReactElement {
  const target = commentable ? line.commentLine : null;
  return (
    <span
      className={cx("rc-diff-row", rowClass(line))}
      data-kind={line.kind}
      data-line={target ?? undefined}
      data-selected={selected ? "true" : undefined}
      data-commented={commented ? "true" : undefined}
    >
      <DiffGutter side="old" text={line.oldLine} target={target} onPointerDown={onGutterPointerDown} onPointerEnter={onGutterPointerEnter} />
      <DiffGutter side="new" text={line.newLine} target={target} onPointerDown={onGutterPointerDown} onPointerEnter={onGutterPointerEnter} />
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
  const digits = useMemo(() => digitsFor(lines), [lines]);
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
      {lines.map((line) => {
        const number = commentable ? line.commentLine : null;
        return (
          <DiffRow
            key={line.index}
            line={line}
            commentable={commentable}
            selected={number !== null && selectedRange != null && number >= selectedRange.startLine && number <= selectedRange.endLine}
            commented={number !== null && (commentedLines?.has(number) ?? false)}
            onGutterPointerDown={handleDown}
            onGutterPointerEnter={handleEnter}
          />
        );
      })}
    </pre>
  );
}

function ReviewableDiff({ lines, className, reviewTarget }: { lines: readonly DiffHunkLine[]; className?: string; reviewTarget: DiffReviewTarget }): ReactElement {
  const preRef = useRef<HTMLPreElement | null>(null);
  const { reviewKey, title, relPath, projectId } = reviewTarget;
  const target = useMemo<LineCommentTarget>(() => ({ targetKind: "diff", title, ...(relPath === undefined ? {} : { relPath }) }), [title, relPath]);
  const review = useViewerLineComments({ reviewKey, target, containerRef: preRef });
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
      <ViewerReviewBar reviewKey={reviewKey} preferredProjectId={projectId} className="mt-1.5 rounded-lg" />
      {review.layer}
    </div>
  );
}

export function DiffBlock({ unifiedDiff, className, reviewTarget }: DiffBlockProps): ReactElement {
  const lines = useMemo(() => parseUnifiedDiffLines(unifiedDiff), [unifiedDiff]);
  if (reviewTarget) return <ReviewableDiff lines={lines} className={className} reviewTarget={reviewTarget} />;
  return <DiffRows lines={lines} className={className} />;
}

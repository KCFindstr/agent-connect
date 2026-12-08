import { renderToStaticMarkup } from "react-dom/server";

import { CodeLinesView } from "../shared/HighlightedCode";
import { DiffBlock } from "../shared/DiffBlock";
import { placeFloating } from "./LineCommentPopover";
import { ViewerReviewBar } from "./ViewerReviewBar";

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`reviewViewers: ${message}`);
}

const DIFF = "--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n";

export function runReviewViewersTests(): { passed: number } {
  const view = { width: 1000, height: 600 };
  const below = placeFloating({ top: 100, bottom: 120, left: 200 }, { width: 340, height: 160 }, view);
  assert(below.top === 128 && below.left === 200, "popover opens below the anchor when it fits");
  const flipped = placeFloating({ top: 500, bottom: 520, left: 200 }, { width: 340, height: 160 }, view);
  assert(flipped.top === 332, "popover flips above near the bottom edge");
  const clamped = placeFloating({ top: 10, bottom: 20, left: 950 }, { width: 340, height: 700 }, view);
  assert(clamped.left === 1000 - 340 - 12 && clamped.top === 12, "oversized popover pins to the viewport margin");
  assert(placeFloating({ top: 5, bottom: 15, left: -50 }, { width: 340, height: 100 }, view).left === 12, "left edge keeps the 12px margin");

  const plain = renderToStaticMarkup(<DiffBlock unifiedDiff={DIFF} />);
  assert(plain.includes("rc-diff-gutter") && !plain.includes("data-line="), "read-only diff has gutters but no commentable rows");
  assert(plain.includes("keep"), "diff context text renders");
  const reviewable = renderToStaticMarkup(<DiffBlock unifiedDiff={DIFF} reviewTarget={{ reviewKey: "diff:test", title: "x.ts", relPath: "x.ts" }} />);
  assert(reviewable.includes('data-side="old" data-review-line="9"') && reviewable.includes('data-side="new" data-review-line="12"'), "a deleted line and its replacement have distinct interactive anchors");
  assert(!reviewable.includes('data-line="0"'), "header rows are not commentable");

  const code = renderToStaticMarkup(<CodeLinesView code={"a\nb\n"} lang="txt" />);
  assert(!code.includes("data-interactive") && code.includes('data-line="2"'), "CodeLinesView stays backward compatible without review handlers");
  const interactive = renderToStaticMarkup(
    <CodeLinesView code={"a\nb\n"} lang="txt" selectedRange={{ startLine: 2, endLine: 2 }} commentedLines={new Set([1])} onGutterPointerDown={() => undefined} />,
  );
  assert(interactive.includes('data-selected="true"') && interactive.includes('data-commented="true"') && interactive.includes('data-interactive="true"'), "CodeLinesView marks selected, commented and interactive rows");

  assert(renderToStaticMarkup(<ViewerReviewBar reviewKey="empty:none" />) === "", "review bar takes no space while nothing is queued");
  return { passed: 7 };
}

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
  assert(!plain.includes("--- a/x.ts") && !plain.includes("+++ b/x.ts") && !plain.includes("@@ -1,2 +1,2 @@"), "single-file git preamble and bare leading hunk header are omitted");
  const withContextAndSecondHunk = renderToStaticMarkup(
    <DiffBlock unifiedDiff={"--- a/x.ts\n+++ b/x.ts\n@@ -10,2 +10,2 @@ function demo()\n-a\n+b\n@@ -40,2 +40,2 @@\n-c\n+d\n"} />,
  );
  assert(withContextAndSecondHunk.includes("function demo()") && withContextAndSecondHunk.includes("@@ -40,2 +40,2 @@"), "leading hunk with context and subsequent hunk separators are preserved");
  const multi = renderToStaticMarkup(<DiffBlock unifiedDiff={`${DIFF}diff --git a/y.ts b/y.ts\n--- a/y.ts\n+++ b/y.ts\n@@ -1 +1 @@\n-a\n+b\n`} />);
  assert(multi.includes("--- a/x.ts") && multi.includes("diff --git a/y.ts b/y.ts"), "multi-file diffs preserve file headers");
  const modeOnly = renderToStaticMarkup(<DiffBlock unifiedDiff={"diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n"} />);
  assert(modeOnly.includes("new mode 100755"), "header-only diffs without hunks stay visible");
  const reviewable = renderToStaticMarkup(<DiffBlock unifiedDiff={DIFF} reviewTarget={{ reviewKey: "diff:test", title: "x.ts", relPath: "x.ts" }} />);
  assert(reviewable.includes('data-side="old" data-review-line="9"') && reviewable.includes('data-side="new" data-review-line="12"'), "a deleted line and its replacement have distinct interactive anchors");
  assert(!reviewable.includes('data-line="0"'), "header rows are not commentable");

  const SPLIT = "--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,3 @@\n const keep = 1;\n-const total = 1;\n+const total = 2;\n+extra();\n";
  const split = renderToStaticMarkup(<DiffBlock unifiedDiff={SPLIT} defaultLayout="split" reviewTarget={{ reviewKey: "diff:split", title: "x.ts", relPath: "x.ts" }} />);
  assert(split.includes("rc-diff-row--split") && split.includes('data-kind="empty"'), "split layout pairs rows and pads the shorter side");
  assert(split.includes('data-cell-line="9"') && split.includes('data-cell-line="12"') && split.includes('data-side="old" data-review-line="9"'), "both split sides are commentable");
  assert(split.includes('class="hl-keyword"') && split.includes("rc-diff-word"), "split rows carry syntax colour and word emphasis");
  assert(split.includes('data-change="0"') && split.includes("TypeScript"), "change anchors and language badge render");

  const code = renderToStaticMarkup(<CodeLinesView code={"a\nb\n"} lang="txt" />);
  assert(!code.includes("data-interactive") && code.includes('data-line="2"'), "CodeLinesView stays backward compatible without review handlers");
  const interactive = renderToStaticMarkup(
    <CodeLinesView code={"a\nb\n"} lang="txt" selectedRange={{ startLine: 2, endLine: 2 }} commentedLines={new Set([1])} onGutterPointerDown={() => undefined} />,
  );
  assert(interactive.includes('data-selected="true"') && interactive.includes('data-commented="true"') && interactive.includes('data-interactive="true"'), "CodeLinesView marks selected, commented and interactive rows");

  assert(renderToStaticMarkup(<ViewerReviewBar reviewKey="empty:none" />) === "", "review bar takes no space while nothing is queued");
  return { passed: 8 };
}

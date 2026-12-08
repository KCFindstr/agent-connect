import { diffStats } from "./DiffBlock";
import { parseUnifiedDiffLines } from "./diffHunkModel";

export function runDiffHunkModelTests(): { passed: number } {
  const lines = parseUnifiedDiffLines([
    "diff --git a/file b/file", "--- a/file", "+++ b/file", "@@ -4,3 +10,3 @@ section",
    " same", "---deleted", "\\ No newline at end of file", "+++added", " last",
    "@@ -20 +29,0 @@", "-removed", "@@ -0,0 +1 @@", "+first", "",
  ].join("\r\n"));
  const numbering = lines.map(({ kind, oldLine, newLine, commentLine }) => [kind, oldLine, newLine, commentLine]);
  const expected = [
    ["header", null, null, null], ["header", null, null, null], ["header", null, null, null],
    ["hunk", null, null, null], ["context", 4, 10, 10], ["del", 5, null, 5],
    ["header", null, null, null], ["add", null, 11, 11], ["context", 6, 12, 12],
    ["hunk", null, null, null], ["del", 20, null, 20], ["hunk", null, null, null], ["add", null, 1, 1],
  ];
  if (JSON.stringify(numbering) !== JSON.stringify(expected) || lines[7]?.text !== "+++added" || lines[7].index !== 7) {
    throw new Error("diffHunkModel: expected exact counters, source text and indices across hunks");
  }
  const summaryStats = diffStats("1 files changed, 1 lines added, 0 lines removed");
  const multiSummaryStats = diffStats("3 files changed, 12 lines added, 4 lines removed");
  const patchStats = diffStats("--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n Line\n+Added");
  if (
    summaryStats.added !== 1 || summaryStats.removed !== 0 ||
    multiSummaryStats.added !== 12 || multiSummaryStats.removed !== 4 ||
    patchStats.added !== 1 || patchStats.removed !== 0
  ) {
    throw new Error("diffHunkModel: diffStats must parse both daemon prose summaries and unified diffs");
  }
  return { passed: 2 };
}

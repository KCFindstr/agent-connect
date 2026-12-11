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
  const summaryStats = diffStats("1 file changed, 1 line added, 0 lines removed");
  const pluralSummaryStats = diffStats("5 files changed, 277 lines added, 37 lines removed");
  const linesOnlySummaryStats = diffStats("12 lines added, 4 lines removed");
  const patchStats = diffStats("--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n Line\n+Added");
  const multiPatchStats = diffStats([
    "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1 @@", "-old", "+new",
    "diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts", "@@ -1 +1,2 @@", " keep", "+extra",
  ].join("\n"));
  const bareHunkStats = diffStats("@@ -1 +1 @@\n-old\n+new");
  if (
    summaryStats.added !== 1 || summaryStats.removed !== 0 || summaryStats.files !== 1 || !summaryStats.isSummaryOnly ||
    pluralSummaryStats.added !== 277 || pluralSummaryStats.removed !== 37 || pluralSummaryStats.files !== 5 || !pluralSummaryStats.isSummaryOnly ||
    linesOnlySummaryStats.added !== 12 || linesOnlySummaryStats.removed !== 4 || linesOnlySummaryStats.files !== null || !linesOnlySummaryStats.isSummaryOnly ||
    patchStats.added !== 1 || patchStats.removed !== 0 || patchStats.files !== 1 || patchStats.isSummaryOnly ||
    multiPatchStats.added !== 2 || multiPatchStats.removed !== 1 || multiPatchStats.files !== 2 || multiPatchStats.isSummaryOnly ||
    bareHunkStats.added !== 1 || bareHunkStats.removed !== 1 || bareHunkStats.files !== null || bareHunkStats.isSummaryOnly
  ) {
    throw new Error("diffHunkModel: diffStats must parse daemon prose summaries and unified diffs with file counts");
  }
  return { passed: 2 };
}

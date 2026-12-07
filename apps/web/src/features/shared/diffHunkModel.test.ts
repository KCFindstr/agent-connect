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
  return { passed: 1 };
}

export interface DiffHunkLine {
  index: number;
  kind: "header" | "hunk" | "add" | "del" | "context";
  oldLine: number | null;
  newLine: number | null;
  commentLine: number | null;
  text: string;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseUnifiedDiffLines(unifiedDiff: string): DiffHunkLine[] {
  if (unifiedDiff === "") return [];
  const lines = unifiedDiff.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();

  let oldNext = 0;
  let newNext = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  return lines.map((text, index) => {
    const hunk = HUNK_HEADER.exec(text);
    let kind: DiffHunkLine["kind"] = "header";
    let oldLine: number | null = null;
    let newLine: number | null = null;
    if (hunk) {
      kind = "hunk";
      oldNext = Number(hunk[1]);
      oldRemaining = Number(hunk[2] ?? 1);
      newNext = Number(hunk[3]);
      newRemaining = Number(hunk[4] ?? 1);
    } else if (text.startsWith("+") && newRemaining > 0) {
      kind = "add";
      newLine = newNext++;
      newRemaining--;
    } else if (text.startsWith("-") && oldRemaining > 0) {
      kind = "del";
      oldLine = oldNext++;
      oldRemaining--;
    } else if (text.startsWith(" ") && oldRemaining > 0 && newRemaining > 0) {
      kind = "context";
      oldLine = oldNext++;
      newLine = newNext++;
      oldRemaining--;
      newRemaining--;
    }
    return { index, kind, oldLine, newLine, commentLine: newLine ?? oldLine, text };
  });
}

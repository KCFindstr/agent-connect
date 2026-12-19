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

/** `\ No newline at end of file`: a marker that belongs to the change run around it, not a break in it. */
export function isNoNewlineMarker(line: DiffHunkLine): boolean {
  return line.kind === "header" && line.text.startsWith("\\");
}

/** One contiguous run of deleted then added lines: a single "change" for navigation and word diffs. */
export interface DiffChangeBlock {
  /** `index` of the run's first line. */
  start: number;
  dels: DiffHunkLine[];
  adds: DiffHunkLine[];
}

/** Change runs in display order; a deletion after additions starts a new run. */
export function diffChangeBlocks(lines: readonly DiffHunkLine[]): DiffChangeBlock[] {
  const blocks: DiffChangeBlock[] = [];
  let current: DiffChangeBlock | null = null;
  for (const line of lines) {
    if (line.kind === "del" || line.kind === "add") {
      if (!current || (line.kind === "del" && current.adds.length > 0)) {
        current = { start: line.index, dels: [], adds: [] };
        blocks.push(current);
      }
      (line.kind === "del" ? current.dels : current.adds).push(line);
    } else if (!isNoNewlineMarker(line)) {
      current = null;
    }
  }
  return blocks;
}

/**
 * One row of the side-by-side view: a full-width header / hunk bar, an old / new code pair where a
 * missing side is a placeholder, or a per-side notice row (e.g. `\ No newline at end of file`).
 * `change` numbers the first row of each change run.
 */
export type DiffSplitRow =
  | { kind: "full"; line: DiffHunkLine }
  | { kind: "pair"; old: DiffHunkLine | null; new: DiffHunkLine | null; change: number | null }
  | { kind: "notice"; old: DiffHunkLine | null; new: DiffHunkLine | null };

/** Aligns a parsed diff for the split view: context on both sides, each run's i-th deletion beside its i-th addition. */
export function buildSplitRows(lines: readonly DiffHunkLine[]): DiffSplitRow[] {
  const rows: DiffSplitRow[] = [];
  let dels: DiffHunkLine[] = [];
  let adds: DiffHunkLine[] = [];
  let oldMarker: DiffHunkLine | null = null;
  let newMarker: DiffHunkLine | null = null;
  let changes = 0;
  const flush = (): void => {
    const count = Math.max(dels.length, adds.length);
    for (let i = 0; i < count; i += 1) {
      rows.push({ kind: "pair", old: dels[i] ?? null, new: adds[i] ?? null, change: i === 0 ? changes : null });
    }
    if (count > 0) changes += 1;
    if (oldMarker || newMarker) rows.push({ kind: "notice", old: oldMarker, new: newMarker });
    dels = [];
    adds = [];
    oldMarker = null;
    newMarker = null;
  };
  for (const line of lines) {
    if (line.kind === "del") {
      if (adds.length > 0) flush();
      dels.push(line);
    } else if (line.kind === "add") {
      adds.push(line);
    } else if (isNoNewlineMarker(line)) {
      if (dels.length + adds.length > 0) {
        if (adds.length > 0) newMarker = line;
        else oldMarker = line;
      } else {
        rows.push({ kind: "notice", old: line, new: line });
      }
    } else {
      flush();
      rows.push(line.kind === "context" ? { kind: "pair", old: line, new: line, change: null } : { kind: "full", line });
    }
  }
  flush();
  return rows;
}

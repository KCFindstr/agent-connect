/**
 * Pure block parser behind `MarkdownLite` (P0-02).
 *
 * Every line is classified by ONE predicate (`classifyLine`), and both the block dispatcher and every
 * "keep consuming" loop use that same classification — so a line can never be rejected by one branch
 * and refused by the next. Each outer iteration is additionally checked for strict forward progress
 * (`index > start`); should a future edit ever break that, the line is consumed as text instead of
 * spinning. Input size and block count are bounded so rendering stays cheap even for hostile input.
 */

export type MarkdownBlock =
  | { kind: "code"; lines: string[] }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; lines: string[] };

export interface ParsedMarkdown {
  blocks: MarkdownBlock[];
  /** True when the source exceeded a bound and the tail was not rendered. */
  truncated: boolean;
}

/** Characters rendered per message / post (longer sources are cut with a visible indicator). */
export const MAX_MARKDOWN_CHARS = 64_000;
/** Blocks rendered per message / post. */
export const MAX_MARKDOWN_BLOCKS = 800;

export type LineKind = "fence" | "heading" | "list" | "blank" | "text";

const FENCE = /^\s*```/;
const HEADING = /^\s*#{1,4}\s+/;
const LIST_MARKER = /^\s*(?:[-*•]|\d{1,9}[.)])\s+/;

/** The single source of truth for what a line starts. */
export function classifyLine(line: string): LineKind {
  if (FENCE.test(line)) return "fence";
  if (HEADING.test(line)) return "heading";
  if (LIST_MARKER.test(line)) return "list";
  if (line.trim() === "") return "blank";
  return "text";
}

export function parseMarkdownBlocks(source: string): ParsedMarkdown {
  let truncated = source.length > MAX_MARKDOWN_CHARS;
  const text = truncated ? source.slice(0, MAX_MARKDOWN_CHARS) : source;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kinds = lines.map(classifyLine);
  const blocks: MarkdownBlock[] = [];
  const lineAt = (i: number): string => lines[i] ?? "";
  const kindAt = (i: number): LineKind => kinds[i] ?? "blank";
  let index = 0;

  while (index < lines.length) {
    if (blocks.length >= MAX_MARKDOWN_BLOCKS) {
      truncated = true;
      break;
    }
    const start = index;
    switch (kindAt(index)) {
      case "fence": {
        const code: string[] = [];
        index += 1;
        while (index < lines.length && kindAt(index) !== "fence") code.push(lineAt(index++));
        if (index < lines.length) index += 1; // closing fence
        blocks.push({ kind: "code", lines: code });
        break;
      }
      case "heading":
        blocks.push({ kind: "heading", text: lineAt(index).replace(HEADING, "") });
        index += 1;
        break;
      case "list": {
        const ordered = /\d/.test(LIST_MARKER.exec(lineAt(index))?.[0] ?? "");
        const items: string[] = [];
        while (index < lines.length && kindAt(index) === "list") items.push(lineAt(index++).replace(LIST_MARKER, ""));
        blocks.push({ kind: "list", ordered, items });
        break;
      }
      case "blank":
        index += 1;
        break;
      case "text": {
        const paragraph: string[] = [];
        while (index < lines.length && kindAt(index) === "text") paragraph.push(lineAt(index++));
        blocks.push({ kind: "paragraph", lines: paragraph });
        break;
      }
    }
    if (index <= start) {
      // Defensive: guarantee strict forward progress by consuming the line as plain text.
      blocks.push({ kind: "paragraph", lines: [lineAt(start)] });
      index = start + 1;
    }
  }
  return { blocks, truncated };
}

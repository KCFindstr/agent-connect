/**
 * A text split into lines without copying it, and its colours as flat arrays: a viewer looks up only the
 * lines it draws, and the arrays move between threads for free.
 */
import type { HighlightToken, HighlightTokenKind } from "./highlightCode";
import { displayColumns } from "./textColumns";

export interface CodeDocument {
  code: string;
  /** Offset of every line's first character. */
  starts: Uint32Array;
  /** Widest line in monospace columns. */
  columns: number;
}

/** A final newline ends the last line; it does not start another one. */
export function codeDocument(code: string): CodeDocument {
  const starts = [0];
  let columns = 0;
  let from = 0;
  for (;;) {
    const newline = code.indexOf("\n", from);
    const end = newline < 0 ? code.length : newline;
    // A character is at most eight columns wide (a tab), so most lines cannot be the widest.
    if ((end - from) * 8 > columns) columns = Math.max(columns, displayColumns(code.slice(from, end), 8));
    if (newline < 0 || newline === code.length - 1) break;
    from = newline + 1;
    starts.push(from);
  }
  return { code, starts: Uint32Array.from(starts), columns };
}

function lineEnd({ code, starts }: CodeDocument, line: number): number {
  if (line + 1 < starts.length) return starts[line + 1]! - 1;
  return code.endsWith("\n") ? code.length - 1 : code.length;
}

export function documentLine(doc: CodeDocument, line: number): string {
  return doc.code.slice(doc.starts[line], lineEnd(doc, line));
}

const KINDS: readonly HighlightTokenKind[] = [
  "plain", "keyword", "type", "string", "number", "comment", "operator", "punctuation", "property", "tag", "attr", "function", "variable",
  "inserted", "deleted",
];
const KIND_IDS = new Map(KINDS.map((kind, id) => [kind, id]));

/** Tokens of a whole text: where each one ends, and its kind. */
export interface PackedTokens {
  ends: Uint32Array<ArrayBuffer>;
  kinds: Uint8Array<ArrayBuffer>;
}

export function packTokens(tokens: readonly HighlightToken[]): PackedTokens {
  const ends = new Uint32Array(tokens.length);
  const kinds = new Uint8Array(tokens.length);
  let offset = 0;
  tokens.forEach((token, index) => {
    offset += token.text.length;
    ends[index] = offset;
    kinds[index] = KIND_IDS.get(token.kind) ?? 0;
  });
  return { ends, kinds };
}

export function unpackTokens(code: string, { ends, kinds }: PackedTokens): HighlightToken[] {
  const out: HighlightToken[] = [];
  let from = 0;
  ends.forEach((end, index) => {
    out.push({ kind: KINDS[kinds[index]!] ?? "plain", text: code.slice(from, end) });
    from = end;
  });
  return out;
}

/** One line's tokens; a single plain token while the colours are not there yet. */
export function documentLineTokens(doc: CodeDocument, packed: PackedTokens | null, line: number): HighlightToken[] {
  const start = doc.starts[line]!;
  const end = lineEnd(doc, line);
  if (start === end) return [];
  if (packed === null) return [{ kind: "plain", text: doc.code.slice(start, end) }];
  const { ends, kinds } = packed;
  let low = 0;
  let high = ends.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ends[middle]! <= start) low = middle + 1;
    else high = middle;
  }
  const out: HighlightToken[] = [];
  let from = start;
  for (let index = low; index < ends.length && from < end; index += 1) {
    const to = Math.min(end, ends[index]!);
    out.push({ kind: KINDS[kinds[index]!] ?? "plain", text: doc.code.slice(from, to) });
    from = to;
  }
  if (from < end) out.push({ kind: "plain", text: doc.code.slice(from, end) });
  return out;
}

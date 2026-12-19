/**
 * In-viewer find for the code and diff viewers: literal (non-regex) matching over a list of rows, and a
 * token overlay that marks each match (and the active one) without losing the syntax colours.
 * Offsets are UTF-16 indexes into a row's text, like the inline diff ranges.
 */

/** Stop counting past this many matches so a one-letter query on a huge file stays cheap. */
export const FIND_MAX_MATCHES = 5000;

export interface FindMatch {
  /** Row key the match belongs to (a diff line `index` or a 0-based code line). */
  row: number;
  start: number;
  end: number;
}

export interface FindRow {
  row: number;
  text: string;
}

/** Every non-overlapping occurrence of `query` in `rows`, in row order then left to right. */
export function findTextMatches(rows: readonly FindRow[], query: string, caseSensitive: boolean): FindMatch[] {
  if (query === "") return [];
  const needle = caseSensitive ? query : query.toLowerCase();
  const out: FindMatch[] = [];
  for (const { row, text } of rows) {
    const lowered = caseSensitive ? text : text.toLowerCase();
    // Lowercasing can change length for a few scripts; match exactly then so offsets stay true.
    const exact = lowered.length !== text.length;
    const haystack = exact ? text : lowered;
    const target = exact ? query : needle;
    let from = 0;
    while (from <= haystack.length - target.length) {
      const at = haystack.indexOf(target, from);
      if (at < 0) break;
      out.push({ row, start: at, end: at + target.length });
      if (out.length >= FIND_MAX_MATCHES) return out;
      from = at + Math.max(1, target.length);
    }
  }
  return out;
}

/** 0 = plain, 1 = a match, 2 = the active match. */
export type FindMark = 0 | 1 | 2;

export interface FindRange {
  start: number;
  end: number;
  active: boolean;
}

/** Match ranges per row, with the active match flagged; rows without matches are absent. */
export function groupFindMatches(matches: readonly FindMatch[], activeIndex: number): Map<number, FindRange[]> {
  const out = new Map<number, FindRange[]>();
  matches.forEach((match, index) => {
    const list = out.get(match.row) ?? [];
    list.push({ start: match.start, end: match.end, active: index === activeIndex });
    out.set(match.row, list);
  });
  return out;
}

/** Splits tokens at match edges so each piece carries its own find mark; the token's other fields are kept. */
export function markFindRanges<T extends { text: string }>(tokens: readonly T[], ranges: readonly FindRange[] | undefined): Array<T & { find?: FindMark }> {
  if (!ranges || ranges.length === 0) return tokens.slice();
  const out: Array<T & { find?: FindMark }> = [];
  let offset = 0;
  let r = 0;
  for (const token of tokens) {
    let start = 0;
    while (start < token.text.length) {
      const pos = offset + start;
      while (r < ranges.length && ranges[r]!.end <= pos) r += 1;
      const range = ranges[r];
      const inside = range !== undefined && range.start <= pos;
      const boundary = range === undefined ? token.text.length : (inside ? range.end : range.start) - offset;
      const end = Math.min(token.text.length, boundary);
      const piece = { ...token, text: token.text.slice(start, end) };
      out.push(inside ? { ...piece, find: range.active ? 2 : 1 } : piece);
      start = end;
    }
    offset += token.text.length;
  }
  return out;
}

/** Class for a find mark, or undefined for plain text. */
export function findMarkClass(mark: FindMark | undefined): string | undefined {
  return mark === 2 ? "rc-find rc-find-active" : mark === 1 ? "rc-find" : undefined;
}

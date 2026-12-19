/**
 * Render model for diff rows: per-side syntax highlighting and VS Code-style intra-line emphasis.
 *
 * - Highlighting runs per hunk on each side's reconstructed text (context + deletions for the old side,
 *   context + additions for the new side), so block comments and strings that span lines stay correct.
 * - Word emphasis pairs each change run's i-th deletion with its i-th addition and diffs them with
 *   `diffWordsWithSpace`, refining a lone token swap (`foo123` -> `foo124`) with `diffChars`.
 *
 * All offsets are into a line's content, i.e. its text without the leading `+`, `-` or space.
 */
import { diffChars, diffWordsWithSpace } from "diff";

import type { DiffHunkLine } from "./diffHunkModel";
import { diffChangeBlocks, isNoNewlineMarker } from "./diffHunkModel";
import type { HighlightLanguage, HighlightToken, HighlightTokenKind } from "./highlightCode";
import { highlightAs, languageForPath, splitHighlightLines } from "./highlightCode";

/** Half-open `[start, end)` span of changed characters in a line's content. */
export interface InlineRange {
  start: number;
  end: number;
}

export interface InlinePairChanges {
  old: InlineRange[];
  new: InlineRange[];
}

/** Lines longer than this skip word emphasis (minified code would only produce noise and cost). */
export const INLINE_DIFF_MAX_CHARS = 1000;
/** Tokens longer than this skip character-level refinement. */
const INLINE_CHAR_DIFF_MAX_CHARS = 300;
const INLINE_WORD_MAX_EDIT_LENGTH = 200;
const INLINE_CHAR_MAX_EDIT_LENGTH = 120;
/** Per-patch aggregate budgets so huge diffs degrade gracefully to line-only highlighting. */
const INLINE_PATCH_MAX_PAIRS = 250;
const INLINE_PATCH_MAX_CHARS = 48 * 1024;

/** Content of a parsed diff line, without its one-character `+` / `-` / space prefix. */
export function diffLineContent(line: DiffHunkLine): string {
  return line.kind === "add" || line.kind === "del" || line.kind === "context" ? line.text.slice(1) : line.text;
}

function pushRange(ranges: InlineRange[], start: number, end: number): void {
  if (end <= start) return;
  const last = ranges[ranges.length - 1];
  if (last && last.end === start) last.end = end;
  else ranges.push({ start, end });
}

function nonSpaceLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code !== 32 && code !== 9) count += 1;
  }
  return count;
}

const WHITESPACE = /\s/;

/**
 * Changed spans between an old and a new line. Empty arrays mean "no emphasis": the lines are equal,
 * too long, or share too little for word highlights to help (the line tint already says it all).
 */
export function inlineDiff(oldText: string, newText: string): InlinePairChanges {
  const none: InlinePairChanges = { old: [], new: [] };
  if (oldText === newText || oldText.length > INLINE_DIFF_MAX_CHARS || newText.length > INLINE_DIFF_MAX_CHARS) return none;
  const parts = diffWordsWithSpace(oldText, newText, { maxEditLength: INLINE_WORD_MAX_EDIT_LENGTH });
  if (!parts) return none;
  const result: InlinePairChanges = { old: [], new: [] };
  let oldPos = 0;
  let newPos = 0;
  let shared = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const next = parts[i + 1];
    // A lone token swap (`-foo123 +foo124`): emphasise only the characters that differ.
    if (
      part.removed &&
      next?.added &&
      Math.max(part.value.length, next.value.length) <= INLINE_CHAR_DIFF_MAX_CHARS &&
      !WHITESPACE.test(part.value) &&
      !WHITESPACE.test(next.value)
    ) {
      const chars = diffChars(part.value, next.value, { maxEditLength: INLINE_CHAR_MAX_EDIT_LENGTH });
      const common = chars ? chars.reduce((sum, c) => (c.added || c.removed ? sum : sum + c.value.length), 0) : 0;
      if (chars && common * 2 >= Math.min(part.value.length, next.value.length)) {
        let o = oldPos;
        let n = newPos;
        for (const c of chars) {
          if (c.removed) pushRange(result.old, o, (o += c.value.length));
          else if (c.added) pushRange(result.new, n, (n += c.value.length));
          else {
            o += c.value.length;
            n += c.value.length;
          }
        }
        shared += common;
        oldPos += part.value.length;
        newPos += next.value.length;
        i += 1;
        continue;
      }
    }
    if (part.removed) pushRange(result.old, oldPos, (oldPos += part.value.length));
    else if (part.added) pushRange(result.new, newPos, (newPos += part.value.length));
    else {
      shared += nonSpaceLength(part.value);
      oldPos += part.value.length;
      newPos += part.value.length;
    }
  }
  // Mostly-rewritten lines: emphasising nearly everything is noise.
  const longest = Math.max(nonSpaceLength(oldText), nonSpaceLength(newText));
  if (longest > 0 && shared * 4 < longest) return none;
  return result;
}

/** Word emphasis for every paired deletion / addition, keyed by line `index`. */
export function inlineChangesForLines(lines: readonly DiffHunkLine[]): Map<number, InlineRange[]> {
  const out = new Map<number, InlineRange[]>();
  let pairedLines = 0;
  let pairedChars = 0;
  for (const block of diffChangeBlocks(lines)) {
    const pairs = Math.min(block.dels.length, block.adds.length);
    for (let i = 0; i < pairs; i += 1) {
      const del = block.dels[i]!;
      const add = block.adds[i]!;
      const oldText = diffLineContent(del);
      const newText = diffLineContent(add);
      if (pairedLines >= INLINE_PATCH_MAX_PAIRS || pairedChars + oldText.length + newText.length > INLINE_PATCH_MAX_CHARS) {
        return out;
      }
      pairedLines += 1;
      pairedChars += oldText.length + newText.length;
      const changes = inlineDiff(oldText, newText);
      if (changes.old.length > 0) out.set(del.index, changes.old);
      if (changes.new.length > 0) out.set(add.index, changes.new);
    }
  }
  return out;
}

/** File path named by a `diff --git`, `---` or `+++` header (`a/` / `b/` prefixes dropped), or null. */
export function diffHeaderPath(text: string): string | null {
  let raw: string;
  if (text.startsWith("diff --git ")) {
    const cut = text.lastIndexOf(" b/");
    if (cut < 0) return null;
    raw = text.slice(cut + 1);
  } else if (text.startsWith("+++ ") || text.startsWith("--- ")) {
    raw = text.slice(4).split("\t")[0] ?? "";
  } else {
    return null;
  }
  raw = raw.trim().replace(/^"(.*)"$/, "$1");
  if (raw === "" || raw === "/dev/null") return null;
  return /^[ab]\//.test(raw) ? raw.slice(2) : raw;
}

/** The language to show for a diff: the explicit path first, else the first file its headers name. */
export function diffLanguage(lines: readonly DiffHunkLine[], path?: string): HighlightLanguage {
  if (path) return languageForPath(path);
  for (const line of lines) {
    if (line.kind !== "header") continue;
    const named = diffHeaderPath(line.text);
    if (named) return languageForPath(named);
  }
  return "plain";
}

/**
 * Syntax tokens per line `index` (content only). Each file in a multi-file diff uses the language its
 * headers name; `path` covers bare hunks with no headers.
 */
export function highlightDiffLines(lines: readonly DiffHunkLine[], path?: string): Map<number, HighlightToken[]> {
  const out = new Map<number, HighlightToken[]>();
  const fallback: HighlightLanguage = path ? languageForPath(path) : "plain";
  let language = fallback;
  let oldSide: DiffHunkLine[] = [];
  let newSide: DiffHunkLine[] = [];
  const assign = (side: readonly DiffHunkLine[]): void => {
    if (side.length === 0 || language === "plain") return;
    const tokens = splitHighlightLines(highlightAs(side.map(diffLineContent).join("\n"), language));
    side.forEach((line, i) => out.set(line.index, tokens[i] ?? []));
  };
  const flush = (): void => {
    assign(oldSide);
    // Context lines appear on both sides; the new side's tokens win so they are computed once per line.
    assign(newSide);
    oldSide = [];
    newSide = [];
  };
  for (const line of lines) {
    if (line.kind === "context") {
      oldSide.push(line);
      newSide.push(line);
    } else if (line.kind === "del") {
      oldSide.push(line);
    } else if (line.kind === "add") {
      newSide.push(line);
    } else if (!isNoNewlineMarker(line)) {
      flush();
      if (line.kind === "header") {
        if (line.text.startsWith("diff --git ")) language = fallback;
        const named = diffHeaderPath(line.text);
        if (named) language = languageForPath(named);
      }
    }
  }
  flush();
  return out;
}

export interface DiffToken {
  kind: HighlightTokenKind;
  text: string;
  changed: boolean;
}

/** Splits syntax tokens at inline-change boundaries so each piece carries both its colour and its emphasis. */
export function overlayInlineRanges(tokens: readonly HighlightToken[], ranges: readonly InlineRange[] | undefined): DiffToken[] {
  if (!ranges || ranges.length === 0) return tokens.map((token) => ({ kind: token.kind, text: token.text, changed: false }));
  const out: DiffToken[] = [];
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
      out.push({ kind: token.kind, text: token.text.slice(start, end), changed: inside });
      start = end;
    }
    offset += token.text.length;
  }
  return out;
}

/**
 * Render model for diff rows: per-side syntax highlighting and VS Code-style intra-line emphasis.
 *
 * - Highlighting runs per hunk on each side's reconstructed text (context + deletions for the old side,
 *   context + additions for the new side), so block comments and strings that span lines stay correct.
 * - Word emphasis pairs each change run's i-th deletion with its i-th addition and diffs them with
 *   `diffWordsWithSpace`, refining a lone token swap (`foo123` -> `foo124`) with `diffChars`.
 * - With both whole files, the unchanged regions around hunks become expandable gaps, and each file
 *   is highlighted once as a whole so lines on either side of a hunk edge keep their real colours.
 *
 * All offsets are into a line's content, i.e. its text without the leading `+`, `-` or space.
 */
import { diffChars, diffWordsWithSpace } from "diff";

import type { DiffHunkLine } from "./diffHunkModel";
import { diffChangeBlocks, isNoNewlineMarker } from "./diffHunkModel";
import type { HighlightLanguage, HighlightToken, HighlightTokenKind } from "./highlightCode";
import { highlightAs, languageForPath, splitHighlightLines, withinHighlightBudget } from "./highlightCode";
import type { Highlight } from "./useCodeTokens";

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
export function highlightDiffLines(lines: readonly DiffHunkLine[], path?: string, highlight: Highlight = highlightAs): Map<number, HighlightToken[]> {
  const out = new Map<number, HighlightToken[]>();
  const fallback: HighlightLanguage = path ? languageForPath(path) : "plain";
  let language = fallback;
  let oldSide: DiffHunkLine[] = [];
  let newSide: DiffHunkLine[] = [];
  const assign = (side: readonly DiffHunkLine[]): void => {
    if (side.length === 0 || language === "plain") return;
    const tokens = splitHighlightLines(highlight(side.map(diffLineContent).join("\n"), language));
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

// ---------------------------------------------------------------------------------------------------
// Full-file context: unchanged regions between hunks, expandable like VS Code's "N hidden lines" bars.
// ---------------------------------------------------------------------------------------------------

/** Lines revealed per click on an unchanged-region bar. */
export const GAP_EXPAND_STEP = 20;

/** Lines of `text` without the empty remainder after a final newline; `\r\n` counts as one break. */
export function splitFileLines(text: string | null): string[] {
  if (text === null || text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** An unchanged region hidden between (or around) hunks; line numbers are 1-based. */
export interface DiffGap {
  /** Stable id: `g{k}` sits before the k-th hunk, the last one (after every hunk) is `g{hunks}`. */
  id: string;
  edge: "start" | "middle" | "end";
  oldStart: number;
  newStart: number;
  count: number;
  /** `index` of the hunk header the gap precedes, or null for the region after the last hunk. */
  hunkIndex: number | null;
}

/** How much of a gap is revealed: `top` lines down from its start, `bottom` lines up from its end. */
export interface GapExpansion {
  top: number;
  bottom: number;
}

export type GapExpansionState = Readonly<Record<string, GapExpansion>>;

export interface FullFileContext {
  oldLines: readonly string[];
  newLines: readonly string[];
  gaps: readonly DiffGap[];
  /** Per-line syntax tokens of each whole file (null when plain or over the highlight budget). */
  oldTokens: readonly HighlightToken[][] | null;
  newTokens: readonly HighlightToken[][] | null;
  /** First `index` for synthesized context rows; a revealed line's index is `base + newLine`. */
  base: number;
}

const HUNK_RANGE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function isSingleFile(lines: readonly DiffHunkLine[]): boolean {
  let gitHeaders = 0;
  let plusHeaders = 0;
  for (const line of lines) {
    if (line.kind !== "header") continue;
    if (line.text.startsWith("diff --git ")) gitHeaders += 1;
    else if (line.text.startsWith("+++ ")) plusHeaders += 1;
  }
  return gitHeaders <= 1 && plusHeaders <= 1;
}

/**
 * Unchanged regions of a single-file patch, given each side's line count. Null when the patch spans
 * several files, has no hunks, has a truncated hunk whose actual lines differ from its header counts,
 * or disagrees with the file sizes (stale or truncated contents).
 */
export function computeDiffGaps(lines: readonly DiffHunkLine[], oldTotal: number, newTotal: number): DiffGap[] | null {
  if (!isSingleFile(lines)) return null;
  const gaps: DiffGap[] = [];
  let oldEnd = 0;
  let newEnd = 0;
  let expectedOld: number | null = null;
  let expectedNew: number | null = null;
  let actualOld = 0;
  let actualNew = 0;
  const finishHunk = (): boolean => expectedOld === null || (actualOld === expectedOld && actualNew === expectedNew);
  for (const line of lines) {
    if (line.kind === "hunk") {
      if (!finishHunk()) return null;
      const match = HUNK_RANGE.exec(line.text);
      if (!match) return null;
      const oldStart = Number(match[1]);
      const oldCount = Number(match[2] ?? 1);
      const newStart = Number(match[3]);
      const newCount = Number(match[4] ?? 1);
      // A zero-length side names the line it follows rather than the line it starts on.
      const oldBefore = oldCount === 0 ? oldStart : oldStart - 1;
      const newBefore = newCount === 0 ? newStart : newStart - 1;
      const count = oldBefore - oldEnd;
      if (count < 0 || newBefore - newEnd !== count) return null;
      const k = gaps.length;
      gaps.push({ id: `g${k}`, edge: k === 0 ? "start" : "middle", oldStart: oldEnd + 1, newStart: newEnd + 1, count, hunkIndex: line.index });
      oldEnd = oldBefore + oldCount;
      newEnd = newBefore + newCount;
      expectedOld = oldCount;
      expectedNew = newCount;
      actualOld = 0;
      actualNew = 0;
    } else if (expectedOld !== null) {
      if (line.kind === "context") {
        actualOld += 1;
        actualNew += 1;
      } else if (line.kind === "del") {
        actualOld += 1;
      } else if (line.kind === "add") {
        actualNew += 1;
      }
    }
  }
  if (!finishHunk()) return null;
  if (gaps.length === 0) return null;
  const tail = oldTotal - oldEnd;
  if (tail < 0 || newTotal - newEnd !== tail) return null;
  gaps.push({ id: `g${gaps.length}`, edge: "end", oldStart: oldEnd + 1, newStart: newEnd + 1, count: tail, hunkIndex: null });
  return gaps;
}

function linesAgree(fileLine: string | undefined, patchLine: string, ignoreWhitespace: boolean): boolean {
  if (fileLine === undefined) return false;
  if (fileLine === patchLine) return true;
  return ignoreWhitespace && fileLine.replace(/\s+/g, "") === patchLine.replace(/\s+/g, "");
}

function patchAgreesWithContents(
  lines: readonly DiffHunkLine[],
  oldLines: readonly string[],
  newLines: readonly string[],
  ignoreWhitespace: boolean,
): boolean {
  for (const line of lines) {
    if (line.kind !== "context" && line.kind !== "del" && line.kind !== "add") continue;
    const content = diffLineContent(line);
    if (line.kind !== "add") {
      if (line.oldLine === null || !linesAgree(oldLines[line.oldLine - 1], content, ignoreWhitespace)) return false;
    }
    if (line.kind !== "del") {
      if (line.newLine === null || !linesAgree(newLines[line.newLine - 1], content, ignoreWhitespace)) return false;
    }
  }
  return true;
}

function highlightWholeFile(lines: readonly string[], text: string, language: HighlightLanguage, highlight: Highlight): HighlightToken[][] | null {
  if (language === "plain" || lines.length === 0 || !withinHighlightBudget(text)) return null;
  const split = splitHighlightLines(highlight(lines.join("\n"), language));
  return split.length >= lines.length ? split : null;
}

/** The context with each side highlighted once as a whole, so strings and comments that open before a hunk colour its lines correctly. */
export function colourFullFile(
  context: FullFileContext,
  oldText: string | null,
  newText: string | null,
  language: HighlightLanguage,
  highlight: Highlight = highlightAs,
): FullFileContext {
  return {
    ...context,
    oldTokens: highlightWholeFile(context.oldLines, oldText ?? "", language, highlight),
    newTokens: highlightWholeFile(context.newLines, newText ?? "", language, highlight),
  };
}

/** Full-file context for expanding unchanged regions, without colours. Null when the contents do not line up with the patch. */
export function buildFullFileContext(
  lines: readonly DiffHunkLine[],
  oldText: string | null,
  newText: string | null,
  ignoreWhitespace = false,
): FullFileContext | null {
  const oldLines = splitFileLines(oldText);
  const newLines = splitFileLines(newText);
  const gaps = computeDiffGaps(lines, oldLines.length, newLines.length);
  if (!gaps) return null;
  if (!patchAgreesWithContents(lines, oldLines, newLines, ignoreWhitespace)) return null;
  return {
    oldLines,
    newLines,
    gaps,
    oldTokens: null,
    newTokens: null,
    base: lines.length,
  };
}

/** Lines of `gap` still hidden under `expansion` (everything is shown in full-file mode). */
export function gapHiddenCount(gap: DiffGap, expansion: GapExpansion | undefined, showFullFile: boolean): number {
  if (showFullFile) return 0;
  return Math.max(0, gap.count - (expansion?.top ?? 0) - (expansion?.bottom ?? 0));
}

function withExpansion(state: GapExpansionState, gap: DiffGap, top: number, bottom: number): GapExpansionState {
  const clampedTop = Math.max(0, Math.min(gap.count, top));
  const clampedBottom = Math.max(0, Math.min(gap.count - clampedTop, bottom));
  return { ...state, [gap.id]: { top: clampedTop, bottom: clampedBottom } };
}

/** Reveals `step` more lines upward from the bottom of the gap (next to the hunk below it). */
export function expandGapUp(state: GapExpansionState, gap: DiffGap, step: number = GAP_EXPAND_STEP): GapExpansionState {
  const current = state[gap.id] ?? { top: 0, bottom: 0 };
  return withExpansion(state, gap, current.top, current.bottom + step);
}

/** Reveals `step` more lines downward from the top of the gap (next to the hunk above it). */
export function expandGapDown(state: GapExpansionState, gap: DiffGap, step: number = GAP_EXPAND_STEP): GapExpansionState {
  const current = state[gap.id] ?? { top: 0, bottom: 0 };
  return withExpansion(state, gap, current.top + step, current.bottom);
}

export function expandGapAll(state: GapExpansionState, gap: DiffGap): GapExpansionState {
  return withExpansion(state, gap, gap.count, 0);
}

/** A collapsed region as rendered: a bar standing in for the hunk header it replaces. */
export interface DiffGapView {
  gap: DiffGap;
  hidden: number;
  /** Section text after the hunk header's `@@ ... @@` (e.g. the enclosing function), if any. */
  section: string;
}

export interface DiffDisplay {
  /** Rows in display order: hunk lines, revealed context lines, and one `hunk`-kind row per bar. */
  lines: DiffHunkLine[];
  /** Bars keyed by their row's (negative) `index`. */
  gaps: Map<number, DiffGapView>;
}

function contextRow(context: FullFileContext, gap: DiffGap, offset: number): DiffHunkLine {
  const newLine = gap.newStart + offset;
  return {
    index: context.base + newLine,
    kind: "context",
    oldLine: gap.oldStart + offset,
    newLine,
    commentLine: newLine,
    text: ` ${context.newLines[newLine - 1] ?? ""}`,
  };
}

/**
 * The rows to render with full-file context: the file preamble and hunk headers give way to the gaps
 * around each hunk, revealed per `expansion` (or entirely with `showFullFile`), with a bar for what
 * stays hidden.
 */
export function buildDiffDisplay(
  lines: readonly DiffHunkLine[],
  context: FullFileContext,
  expansion: GapExpansionState,
  showFullFile: boolean,
): DiffDisplay {
  const out: DiffHunkLine[] = [];
  const gaps = new Map<number, DiffGapView>();
  const gapByHunk = new Map<number, DiffGap>();
  for (const gap of context.gaps) if (gap.hunkIndex !== null) gapByHunk.set(gap.hunkIndex, gap);
  const emitGap = (gap: DiffGap, section: string): void => {
    const state = expansion[gap.id];
    const hidden = gapHiddenCount(gap, state, showFullFile);
    const top = showFullFile ? gap.count : (state?.top ?? 0);
    for (let i = 0; i < top; i += 1) out.push(contextRow(context, gap, i));
    if (hidden > 0) {
      const index = -1 - out.length;
      gaps.set(index, { gap, hidden, section });
      out.push({ index, kind: "hunk", oldLine: null, newLine: null, commentLine: null, text: section });
    }
    const bottom = showFullFile ? 0 : (state?.bottom ?? 0);
    for (let i = gap.count - bottom; i < gap.count; i += 1) out.push(contextRow(context, gap, i));
  };
  let seenHunk = false;
  for (const line of lines) {
    if (line.kind === "hunk") {
      seenHunk = true;
      const gap = gapByHunk.get(line.index);
      if (gap) emitGap(gap, line.text.replace(HUNK_RANGE, "").trim());
      continue;
    }
    // The single-file preamble (`diff --git`, `index`, `---`, `+++`) says nothing the viewer does not.
    if (!seenHunk && line.kind === "header") continue;
    out.push(line);
  }
  const tail = context.gaps[context.gaps.length - 1];
  if (tail && tail.hunkIndex === null) emitGap(tail, "");
  return { lines: out, gaps };
}

/** Tokens for a row from the whole-file highlight, or null when the file text disagrees with the row. */
export function fullFileLineTokens(context: FullFileContext, line: DiffHunkLine): HighlightToken[] | null {
  const fromOld = line.kind === "del";
  const number = fromOld ? line.oldLine : line.newLine;
  const table = fromOld ? context.oldTokens : context.newTokens;
  if (number === null || !table) return null;
  const tokens = table[number - 1];
  if (!tokens) return null;
  const content = diffLineContent(line);
  let joined = "";
  for (const token of tokens) joined += token.text;
  return joined === content ? tokens : null;
}

/** Searchable text per rendered code row (bars and headers excluded), keyed by row `index`. */
export function diffFindRows(lines: readonly DiffHunkLine[]): { row: number; text: string }[] {
  const out: { row: number; text: string }[] = [];
  for (const line of lines) {
    if (line.kind === "add" || line.kind === "del" || line.kind === "context") out.push({ row: line.index, text: diffLineContent(line) });
  }
  return out;
}

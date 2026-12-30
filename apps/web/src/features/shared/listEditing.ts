/**
 * Markdown lists in a plain text field: a new line continues the item above it (bullets, numbers, checkboxes and
 * quotes), an empty item ends the list, and Tab / Shift+Tab nest an item. Numbers that follow are kept in order.
 *
 * The rules are pure. `applyTextEdit` types the result into the field through the browser, so Ctrl+Z takes it back.
 */
import type { KeyboardEvent } from "react";

import { isImeComposing } from "../../hooks";

/** Replaces `start..end` with `insert` and puts the caret at `caret` (an offset in the new text). */
export interface TextEdit {
  start: number;
  end: number;
  insert: string;
  caret: number;
}

interface ListItem {
  /** Leading space, and the `>` marks of a quote around the list. */
  lead: string;
  /** Null for a bullet. */
  number: number | null;
  /** `-`, `*`, `+` or `•`; for a number, what follows it. */
  mark: string;
  gap: string;
  task: boolean;
  /** Length of everything before the item's own text. */
  width: number;
}

const QUOTE = /^[ \t]*(?:>[ \t]?)+/;
// `1、` is how Chinese lists are written; it needs no space, and `1、2、3` is not a list.
const ITEM = /^([ \t]*(?:>[ \t]?)*[ \t]*)(?:([-*+•])|(\d{1,9})(?:([.)])|(、)(?!\d+、)))/;
const GAP = /^([ \t]+)(\[[ xX]\][ \t]+)?/;
const RULE = /^[ \t]*([-*])(?:[ \t]*\1){2,}[ \t]*$/;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;

function parseItem(line: string): ListItem | null {
  const start = ITEM.exec(line);
  if (!start || RULE.test(line)) return null;
  const [head, lead = "", bullet, digits, point, comma] = start;
  const gap = GAP.exec(line.slice(head.length));
  if (!gap && comma === undefined) return null;
  return {
    lead,
    number: digits === undefined ? null : Number(digits),
    mark: bullet ?? point ?? comma ?? "",
    gap: gap?.[1] ?? "",
    task: gap?.[2] !== undefined,
    width: head.length + (gap?.[0].length ?? 0),
  };
}

function marker(item: ListItem, number: number | null): string {
  return `${number ?? ""}${item.mark}${item.gap}${item.task ? "[ ] " : ""}`;
}

/** Space the item's own text is written after, seen from its `lead`: what a nested item is indented by. */
function nestWidth(item: ListItem): number {
  return Math.min(4, Math.max(2, `${item.number ?? ""}${item.mark}`.length + Math.max(1, item.gap.length)));
}

function insideFence(before: string): boolean {
  let open: string | null = null;
  for (const line of before.split("\n").slice(0, -1)) {
    const fence = FENCE.exec(line)?.[1];
    if (fence === undefined) continue;
    if (open === null) open = fence;
    else if (fence[0] === open[0] && fence.length >= open.length) open = null;
  }
  return open !== null;
}

/**
 * The rest of a numbered list after `from` lines, moved up or down so it goes on from `next`. Only a run that
 * really continued `expected` is touched: other numbers were chosen by the user.
 */
function renumber(lines: string[], from: number, lead: string, mark: string, expected: number, next: number): void {
  let known = expected;
  let number = next;
  if (known === number) return;
  for (let index = from; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") continue;
    const item = parseItem(line);
    if (item && item.lead === lead) {
      if (item.number !== known || item.mark !== mark) return;
      lines[index] = `${lead}${number}${line.slice(lead.length + String(item.number).length)}`;
      known += 1;
      number += 1;
    } else if ((item?.lead ?? /^[ \t]*/.exec(line)?.[0] ?? "").length <= lead.length) {
      return;
    }
  }
}

/** The closest item above `index` that is nested less deep than `lead`. */
function parentItem(lines: readonly string[], index: number, lead: string): ListItem | null {
  for (let at = index - 1; at >= 0; at -= 1) {
    const item = parseItem(lines[at] ?? "");
    if (item && item.lead.length < lead.length) return item;
    if (!item && /^\S/.test(lines[at] ?? "")) return null;
  }
  return null;
}

/** The item at the same depth above `index`, with nothing less deep between them. */
function previousSibling(lines: readonly string[], index: number, lead: string): ListItem | null {
  for (let at = index - 1; at >= 0; at -= 1) {
    const item = parseItem(lines[at] ?? "");
    if (item && item.lead === lead) return item;
    if (item ? item.lead.length < lead.length : /^\S/.test(lines[at] ?? "")) return null;
  }
  return null;
}

/** The lines nested under an item move with it. */
function moveNested(lines: string[], from: number, depth: number, by: number): void {
  for (let index = from; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") continue;
    const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
    if (indent <= depth) return;
    lines[index] = by > 0 ? `${" ".repeat(by)}${line}` : line.slice(Math.min(indent, -by));
  }
}

/** `lines` in place of the text from line `first` on, as one edit that leaves unchanged lines at the end alone. */
function editFrom(value: string, first: number, lines: readonly string[], caretLine: number, caretColumn: number): TextEdit {
  const old = value.split("\n");
  let tail = 0;
  while (tail < lines.length - 1 - caretLine && tail < old.length - 1 - first && old[old.length - 1 - tail] === lines[lines.length - 1 - tail]) tail += 1;
  const length = (list: readonly string[]): number => list.reduce((sum, line) => sum + line.length + 1, 0);
  const start = length(old.slice(0, first));
  const end = value.length - length(old.slice(old.length - tail));
  return { start, end, insert: lines.slice(first, lines.length - tail).join("\n"), caret: length(lines.slice(0, caretLine)) + caretColumn };
}

/** What a new line at `start..end` becomes, or null for a plain line break. */
export function newlineEdit(value: string, start: number, end: number): TextEdit | null {
  const before = value.slice(0, start);
  const text = before + value.slice(end);
  const lines = text.split("\n");
  const index = before.split("\n").length - 1;
  const line = lines[index] ?? "";
  const head = before.slice(before.lastIndexOf("\n") + 1);
  const insert = (typed: string): TextEdit => ({ start, end, insert: typed, caret: start + typed.length });

  const indent = /^[ \t]*/.exec(head)?.[0] ?? "";
  if (insideFence(before)) return indent === "" ? null : insert(`\n${indent}`);

  const item = parseItem(line);
  if (!item) {
    const quote = QUOTE.exec(line)?.[0] ?? "";
    if (quote !== "" && head.length >= quote.length) {
      // An empty quote line ends the quote.
      if (line.trim() === quote.trim()) return start === end ? { start: start - head.length, end: end + line.length - head.length, insert: "", caret: start - head.length } : null;
      return insert(`\n${quote}`);
    }
    return indent === "" || line.trim() === "" ? null : insert(`\n${indent}`);
  }
  // The caret stands inside the marker: the item moves down as it is.
  if (head.length < item.width) return null;

  if (line.slice(item.width).trim() === "") {
    if (start !== end) return null;
    // An empty item goes back to the list around it, and leaves the outermost list.
    const parent = parentItem(lines, index, item.lead);
    const next = [...lines];
    const kept = parent ? `${parent.lead}${marker(parent, parent.number === null ? null : parent.number + 1)}` : (QUOTE.exec(item.lead)?.[0] ?? "");
    next[index] = kept;
    if (parent && parent.number !== null) renumber(next, index + 1, parent.lead, parent.mark, parent.number + 1, parent.number + 2);
    return editFrom(value, index, next, index, kept.length);
  }

  const number = item.number === null ? null : item.number + 1;
  const start2 = `${item.lead}${marker(item, number)}`;
  const next = [...lines];
  next.splice(index, 1, head, `${start2}${line.slice(head.length).trimStart()}`);
  if (number !== null) renumber(next, index + 2, item.lead, item.mark, number, number + 1);
  if (start !== end) {
    // Text was selected: the simple edit is enough, and the numbers after it follow the new text.
    const rest = next.slice(index + 1).join("\n");
    return { start, end: value.length, insert: `\n${rest}`, caret: start + 1 + start2.length };
  }
  return editFrom(value, index, next, index + 1, start2.length);
}

/** Tab (`1`) puts the item under the one above it, Shift+Tab (`-1`) takes it out again. Null when there is nowhere to go. */
export function nestEdit(value: string, start: number, end: number, step: 1 | -1): TextEdit | null {
  const before = value.slice(0, start);
  const lines = value.split("\n");
  const index = before.split("\n").length - 1;
  const line = lines[index] ?? "";
  const lineStart = before.lastIndexOf("\n") + 1;
  const item = parseItem(line);
  if (!item || end > lineStart + line.length || insideFence(before)) return null;

  const outer = step === 1 ? previousSibling(lines, index, item.lead) : parentItem(lines, index, item.lead);
  if (step === 1 ? outer === null : !/^[ \t]+$/.test(item.lead)) return null;
  const lead = step === 1 ? `${item.lead}${" ".repeat(nestWidth(outer ?? item))}` : (outer?.lead ?? "");
  const above = step === 1 ? previousSibling(lines, index, lead) : outer;
  // An item takes the number that follows in the list it joins, and starts at 1 in a new one.
  const number = item.number === null ? null : above?.number != null ? above.number + 1 : step === 1 ? 1 : item.number;
  const next = [...lines];
  next[index] = `${lead}${number ?? ""}${line.slice(item.lead.length + (item.number === null ? 0 : String(item.number).length))}`;
  moveNested(next, index + 1, item.lead.length, lead.length - item.lead.length);
  if (item.number !== null) {
    // The items it left behind close the gap, or start a list of their own under it.
    renumber(next, index + 1, item.lead, item.mark, item.number + 1, step === 1 ? item.number : 1);
    if (number !== null) renumber(next, index + 1, lead, item.mark, number, number + 1);
  }
  const moved = (next[index]?.length ?? 0) - line.length;
  return editFrom(value, index, next, index, Math.max(lead.length, start - lineStart + moved));
}

/** Types the edit into the field, so it joins the browser's own undo history and the field's `input` listeners run. */
export function applyTextEdit(field: HTMLTextAreaElement, { start, end, insert, caret }: TextEdit): void {
  field.focus();
  field.setSelectionRange(start, end);
  const typed = insert === "" ? start === end || document.execCommand("delete") : document.execCommand("insertText", false, insert);
  if (!typed) {
    field.setRangeText(insert, start, end, "end");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
  field.setSelectionRange(caret, caret);
}

/** Makes the text `next` in the same way, typing only what differs. */
export function applyText(field: HTMLTextAreaElement, next: string, caret: number): void {
  const { value } = field;
  const shorter = Math.min(value.length, next.length);
  const splitsPair = (text: string, at: number): boolean => /^[\uDC00-\uDFFF]/.test(text.slice(at, at + 1));
  let start = 0;
  while (start < shorter && value[start] === next[start]) start += 1;
  if (splitsPair(value, start) || splitsPair(next, start)) start -= 1;
  let tail = 0;
  while (tail < shorter - start && value[value.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1;
  if (splitsPair(value, value.length - tail) || splitsPair(next, next.length - tail)) tail -= 1;
  applyTextEdit(field, { start, end: value.length - tail, insert: next.slice(start, next.length - tail), caret });
}

/**
 * Handles Enter, Tab and Shift+Tab in a Markdown list; true when the key was taken. `newline` says which key starts a
 * new line in this field: with "Enter to send" that is Shift+Enter, otherwise Enter (Shift+Enter stays a plain break).
 */
export function handleListKey(event: KeyboardEvent<HTMLTextAreaElement>, newline: "enter" | "shift-enter" = "enter"): boolean {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || isImeComposing(event)) return false;
  const field = event.currentTarget;
  if (field.readOnly || field.disabled) return false;
  const { value, selectionStart: start, selectionEnd: end } = field;
  const edit =
    event.key === "Enter" && event.shiftKey === (newline === "shift-enter")
      ? newlineEdit(value, start, end)
      : event.key === "Tab"
        ? nestEdit(value, start, end, event.shiftKey ? -1 : 1)
        : null;
  if (edit === null) return false;
  event.preventDefault();
  applyTextEdit(field, edit);
  return true;
}

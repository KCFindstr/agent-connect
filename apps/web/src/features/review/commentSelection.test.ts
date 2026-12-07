import { extractSelectionContext, normalizeLineRange } from "./commentSelection";

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`commentSelection: ${message}`);
}

export function runCommentSelectionTests(): { passed: number } {
  const { startLine, endLine } = normalizeLineRange(9, 2);
  assert(startLine === 2 && endLine === 9, "reversed lines normalize to an ordered range");

  const result = extractSelectionContext("before selected after", 15, 7, 4);
  assert(result.selectedText === "selected" && result.contextBefore === "ore " && result.contextAfter === " aft",
    "context borders the ordered selection");

  const prefix = "a".repeat(100);
  const selection = "b".repeat(499) + String.fromCodePoint(0x20000) + "b".repeat(10);
  const suffix = "c".repeat(100);
  const capped = extractSelectionContext(prefix + selection + suffix, 100, 100 + selection.length, 1000);
  assert(capped.selectedText === "b".repeat(499) && capped.contextBefore === "a".repeat(80) && capped.contextAfter === "c".repeat(80),
    "caps preserve complete characters and take trailing context from the original selection end");
  assert(extractSelectionContext("abc", -3, 10).selectedText === "abc", "offsets clamp to the text");
  return { passed: 3 };
}

export function normalizeLineRange(a: number, b: number): { startLine: number; endLine: number } {
  return { startLine: Math.min(a, b), endLine: Math.max(a, b) };
}

function sliceWithoutSplitPair(text: string, start: number, end: number): string {
  if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return end > start ? text.slice(start, end) : "";
}

export function extractSelectionContext(
  lineText: string,
  startOffset: number,
  endOffset: number,
  maxContextChars = 80,
): { selectedText: string; contextBefore: string; contextAfter: string } {
  const clamp = (offset: number) => Math.max(0, Math.min(lineText.length, offset));
  const start = clamp(Math.min(startOffset, endOffset));
  const end = clamp(Math.max(startOffset, endOffset));
  const context = Math.max(0, Math.min(80, maxContextChars));
  return {
    selectedText: sliceWithoutSplitPair(lineText, start, Math.min(end, start + 500)),
    contextBefore: sliceWithoutSplitPair(lineText, Math.max(0, start - context), start),
    contextAfter: sliceWithoutSplitPair(lineText, end, Math.min(lineText.length, end + context)),
  };
}

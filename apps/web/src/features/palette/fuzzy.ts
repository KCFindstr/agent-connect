/**
 * Tiny fuzzy matcher for the command palette: substring hits rank first (earlier + word-start is
 * better), then in-order subsequences rewarded for consecutive and word-boundary characters.
 * Works on any script (CJK included) because it compares code points, not ASCII word classes.
 */
const WORD_BREAK = /[\s·_\-/.:@()[\]]/u;

function isWordStart(text: string, index: number): boolean {
  return index === 0 || WORD_BREAK.test(text[index - 1] ?? " ");
}

/** Score `query` against `text` (higher is better), or -1 when it does not match. */
export function fuzzyScore(query: string, text: string): number {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  const haystack = text.toLowerCase();
  const direct = haystack.indexOf(needle);
  if (direct >= 0) return 1000 - direct * 4 + (isWordStart(haystack, direct) ? 120 : 0) - (haystack.length - needle.length);
  let score = 0;
  let cursor = 0;
  let streak = 0;
  for (const char of needle) {
    if (char === " ") continue;
    const found = haystack.indexOf(char, cursor);
    if (found < 0) return -1;
    streak = found === cursor ? streak + 1 : 0;
    score += 4 + streak * 6 + (isWordStart(haystack, found) ? 10 : 0) - Math.min(found - cursor, 8);
    cursor = found + 1;
  }
  return Math.max(score, 1);
}

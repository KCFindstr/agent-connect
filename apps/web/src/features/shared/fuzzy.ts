/**
 * Tiny fuzzy matcher for the command palette and search pickers: substring hits rank first (earlier + word-start is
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
  // Floored so an exact hit deep in a long path still counts as a match.
  if (direct >= 0) return Math.max(200, 1000 - direct * 4 + (isWordStart(haystack, direct) ? 120 : 0) - (haystack.length - needle.length));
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

/** A match must earn this much per typed character, so one stray letter never lists everything. */
const MIN_SCORE_PER_CHAR = 6;

/** Items matching `query`, best first: a hit in the title counts double over one in the rest. */
export function rankMatches<T>(items: readonly T[], query: string, text: (item: T) => { title: string; rest: string }): T[] {
  const needle = query.trim();
  if (!needle) return [...items];
  const floor = Array.from(needle).length * MIN_SCORE_PER_CHAR;
  return items
    .map((item) => {
      const { title, rest } = text(item);
      return { item, score: Math.max(fuzzyScore(needle, title) * 2, fuzzyScore(needle, `${title} ${rest}`)) };
    })
    .filter((entry) => entry.score >= floor)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.item);
}

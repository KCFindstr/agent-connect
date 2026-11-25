/** First user-perceived character of a name (CJK / emoji safe), upper-cased. */
export function monogramOf(name: string, fallback = "?"): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toLocaleUpperCase() : fallback;
}

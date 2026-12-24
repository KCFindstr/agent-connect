/**
 * Comms feed history bookkeeping: the daemon's Whiteboard snapshot holds only the newest posts per
 * channel (a capped window), so the pane keeps paged-in older rows itself. These pure helpers keep that
 * history gap-free as the window slides, drop genuinely retracted posts, and count unseen arrivals.
 */

interface SeqPost {
  postId: string;
  seq: number;
}

/**
 * The older-history rows after the snapshot window moved from `previous` to `next`. A row that left
 * the window below the new window's oldest seq (only possible when the window is full) was pushed out
 * by newer posts, so it moves into older history while older history is loaded, keeping it contiguous.
 * Any other row that left the window was retracted (an undone treat notice), and is dropped everywhere.
 */
export function reconcileOlderPosts<T extends SeqPost>(older: readonly T[], previous: readonly T[], next: readonly T[], cap: number): readonly T[] {
  if (previous === next) return older;
  const nextIds = new Set(next.map((post) => post.postId));
  const departed = previous.filter((post) => !nextIds.has(post.postId));
  if (departed.length === 0) return older;
  const windowFull = next.length >= cap;
  const windowFloor = Math.min(...next.map((post) => post.seq));
  const displaced = older.length > 0 && windowFull ? departed.filter((post) => post.seq < windowFloor) : [];
  const displacedIds = new Set(displaced.map((post) => post.postId));
  const retractedIds = new Set(departed.filter((post) => !displacedIds.has(post.postId)).map((post) => post.postId));
  const kept = older.filter((post) => !retractedIds.has(post.postId) && !displacedIds.has(post.postId));
  if (kept.length === older.length && displaced.length === 0) return older;
  return [...kept, ...displaced].sort((a, b) => a.seq - b.seq);
}

/** Older history merged under the snapshot window, oldest first; the snapshot's copy of a row wins. */
export function mergeFeedPosts<T extends SeqPost>(older: readonly T[], snapshot: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const post of older) byId.set(post.postId, post);
  for (const post of snapshot) byId.set(post.postId, post);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * Posts still in view that arrived after the reader last saw the bottom (`null`: nothing seen yet).
 * Derived from the surviving posts, so a retracted arrival stops counting at once.
 */
export function unseenPostCount(posts: readonly Pick<SeqPost, "seq">[], seenThroughSeq: number | null): number {
  if (seenThroughSeq === null) return 0;
  return posts.reduce((count, post) => (post.seq > seenThroughSeq ? count + 1 : count), 0);
}

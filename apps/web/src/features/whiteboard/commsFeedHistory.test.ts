import type { WhiteboardPost } from "@acr/shared-types";

import { mergeFeedPosts, reconcileOlderPosts, unseenPostCount } from "./commsFeedHistory";
import { commsFilterCounts, guildPostsForFilter } from "./whiteboardNotices";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`commsFeedHistory.test.ts: ${msg}`);
}

type Row = Pick<WhiteboardPost, "postId" | "seq" | "notice">;

const row = (seq: number, notice = false): Row => ({
  postId: `p${seq}`,
  seq,
  notice: notice ? { kind: "headpat_received", recipientSeatId: "s", recipientName: "GPT", metadata: {} } : null,
});
const range = (from: number, to: number, noticeSeqs: readonly number[] = []): Row[] =>
  Array.from({ length: to - from + 1 }, (_, index) => row(from + index, noticeSeqs.includes(from + index)));
const seqs = (rows: readonly Row[]): string => rows.map((item) => item.seq).join();

export function runCommsFeedHistoryTests(): { passed: number } {
  let passed = 0;
  const CAP = 5;

  // 1. A row the full window pushes out moves into loaded older history: no gap at the seam.
  {
    const older = range(1, 3);
    const previous = range(4, 8);
    const next = range(5, 9);
    const reconciled = reconcileOlderPosts(older, previous, next, CAP);
    assert(seqs(reconciled) === "1,2,3,4", `displaced row kept: ${seqs(reconciled)}`);
    assert(seqs(mergeFeedPosts(reconciled, next)) === "1,2,3,4,5,6,7,8,9", "merged feed is contiguous");
    assert(reconcileOlderPosts([], previous, next, CAP).length === 0, "nothing loaded yet: paging fetches it later");
    assert(reconcileOlderPosts(older, previous, previous, CAP) === older, "same window: unchanged");
    passed += 1;
  }

  // 2. A notice retracted inside the window (an undone treat) is dropped and never re-added.
  {
    const older = range(1, 3);
    const previous = range(4, 8, [8]);
    // The daemon refills its window from below after the retraction, so the floor moves back.
    const next = [row(3), ...range(4, 7)];
    const reconciled = reconcileOlderPosts(older, previous, next, CAP);
    const merged = mergeFeedPosts(reconciled, next);
    assert(!merged.some((item) => item.postId === "p8"), `retracted notice gone: ${seqs(merged)}`);
    assert(seqs(merged) === "1,2,3,4,5,6,7", seqs(merged));
    // A window that is not full never displaces: its oldest row leaving is a retraction too.
    const small = reconcileOlderPosts(range(1, 1), range(2, 4, [2]), range(3, 4), CAP);
    assert(seqs(small) === "1", `not-full window retracts its oldest: ${seqs(small)}`);
    // Retraction and arrival in one update: only the retracted row goes.
    const both = reconcileOlderPosts(older, range(4, 8, [6]), [...range(4, 5), ...range(7, 9)], CAP);
    assert(seqs(both) === "1,2,3", `mixed update: ${seqs(both)}`);
    passed += 1;
  }

  // 3. Counts and the Notices view come from the merged feed, including paged-in older notices.
  {
    const older = range(1, 3, [2]);
    const snapshot = range(4, 8);
    const merged = mergeFeedPosts(older, snapshot);
    const counts = commsFilterCounts(merged, []);
    assert(counts.notices === 1 && counts.guild === 7 && counts.all === 8, `counts: ${JSON.stringify(counts)}`);
    assert(commsFilterCounts(snapshot, []).notices === 0, "the snapshot alone would hide the Notices pill");
    assert(seqs(guildPostsForFilter(merged, "notices")) === "2", "notices view");
    passed += 1;
  }

  // 4. Unread while away counts surviving posts past the last seen seq, so a retraction uncounts itself.
  {
    const visible = range(1, 7);
    assert(unseenPostCount(visible, 5) === 2, "two new posts");
    assert(unseenPostCount(range(1, 6), 5) === 1, "the retracted newest no longer counts");
    assert(unseenPostCount(range(1, 5), 5) === 0, "all retracted: no badge");
    assert(unseenPostCount(visible, null) === 0, "nothing seen yet: no badge");
    passed += 1;
  }

  return { passed };
}

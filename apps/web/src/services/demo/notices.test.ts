/** Demo parity for Guild notices: treats and headpats post one, undo retracts it, seeds stay coherent. */
import type { WhiteboardPost } from "@acr/shared-types";
import { treatPrice } from "@acr/shared-types";

import { createDemoSandboxClient } from "../demoSandbox";
import { ClientEventEmitter } from "../emitter";
import type { WhiteboardSnapshot } from "../types";
import { demoTreatNoticePostId, postDemoTreatNotice, retractDemoNotice } from "./boards";
import { POD_ART, POD_CORE, SEAT_ARCHIVIST, SEAT_CLAUDE, SEAT_GPT } from "./constants";
import type { SandboxContext } from "./context";
import { DemoScheduler } from "./scheduler";
import { searchDemoHistory } from "./search";
import { createDemoWorld, relocalizeDemoWorld } from "./world";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`demo notices.test.ts: ${message}`);
}

const maxSeq = (board: WhiteboardSnapshot): number =>
  Math.max(0, ...board.guildPosts.map((post) => post.seq), ...board.nativeProjectionPosts.map((post) => post.seq));

const noticeIds = (board: WhiteboardSnapshot | undefined): string[] =>
  (board?.guildPosts ?? []).filter((post) => post.notice).map((post) => post.postId);

export async function runDemoNoticeTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Seeds: notices interleave by time with one seq per project, and mirror the seeded coin history.
  {
    const world = createDemoWorld("en");
    const board = world.whiteboards[POD_CORE];
    assert(board, "core board");
    const seqs = [...board.guildPosts, ...board.nativeProjectionPosts].map((post) => post.seq).sort((a, b) => a - b);
    assert(new Set(seqs).size === seqs.length && seqs.at(-1) === seqs.length, `unique contiguous seqs: ${seqs.join()}`);
    const byTime = [...board.guildPosts, ...board.nativeProjectionPosts].sort((a, b) => a.seq - b.seq);
    assert(byTime.every((post, index) => index === 0 || post.createdAt >= (byTime[index - 1]?.createdAt ?? "")), "seq follows time");
    const kinds = board.guildPosts.flatMap((post) => (post.notice ? [post.notice.kind] : []));
    for (const kind of ["treat_received", "headpat_received", "peer_gift_received", "arcade_record"] as const) {
      assert(kinds.includes(kind), `seeded ${kind}`);
    }
    for (const post of board.guildPosts) {
      const treatId = post.notice?.metadata.treatId;
      if (!treatId) continue;
      const record = world.coins.treats.find((candidate) => candidate.treatId === treatId);
      assert(record && record.seatId === post.notice?.recipientSeatId && record.treat === post.notice.metadata.treatKind, `${treatId} matches the coin history`);
      assert(post.postId === demoTreatNoticePostId(treatId) && post.authorSeatId === null && post.channel === "guild", `${treatId} shape`);
    }
    const arcade = board.guildPosts.find((post) => post.notice?.kind === "arcade_record")?.notice;
    assert(arcade && arcade.metadata.score === world.coins.arcadeBest.get(arcade.recipientSeatId), "arcade notice matches the arcade best");
    passed += 1;
  }

  // 2. A locale switch re-localizes the seeded note and fallback but keeps the notice itself.
  {
    const world = createDemoWorld("en");
    const noteOf = (posts: readonly WhiteboardPost[]): string | null | undefined =>
      posts.find((post) => post.notice?.metadata.note)?.notice?.metadata.note;
    const before = noteOf(world.whiteboards[POD_CORE]?.guildPosts ?? []);
    relocalizeDemoWorld(world, "zh-CN");
    const board = world.whiteboards[POD_CORE];
    const after = noteOf(board?.guildPosts ?? []);
    assert(before && after && before !== after, `note re-localized: ${before} -> ${after}`);
    assert(noticeIds(board).length === 5, "every notice survives");
    passed += 1;
  }

  // 3. Helpers: the notice lands on the recipient's own project board; retracting an unknown id emits nothing.
  {
    const world = createDemoWorld("en");
    const emitter = new ClientEventEmitter();
    const ctx: SandboxContext = { world, emitter, scheduler: new DemoScheduler(world, emitter) };
    const boards: WhiteboardSnapshot[] = [];
    /** Read through a call so assertions never narrow the growing list. */
    const emittedCount = (): number => boards.length;
    emitter.subscribe((event) => {
      if (event.kind === "whiteboard") boards.push(event.snapshot);
    });
    const archivist = world.snapshot.seats.find((seat) => seat.seatId === SEAT_ARCHIVIST);
    assert(archivist?.projectId === POD_ART, "the archivist works in the art pod");
    const artSeq = maxSeq(world.whiteboards[POD_ART]!);
    const record = { treatId: "t-art", seatId: SEAT_ARCHIVIST, treat: "mana_parfait" as const, coins: 800, note: null, createdAt: "2026-12-23T00:00:00.000Z", undoUntilMs: null };
    const posted = postDemoTreatNotice(ctx, record, archivist);
    assert(posted?.projectId === POD_ART && posted.seq === artSeq + 1, "art board, next seq");
    assert(emittedCount() === 1 && boards[0]?.projectId === POD_ART, "the art board is emitted");
    assert(!noticeIds(world.whiteboards[POD_CORE]).includes(posted.postId), "the core board is untouched");
    assert(!retractDemoNotice(ctx, "notice-missing") && emittedCount() === 1, "unknown id: no emit");
    assert(retractDemoNotice(ctx, posted.postId) && emittedCount() === 2, "retract emits the board");
    assert(!noticeIds(world.whiteboards[POD_ART]).includes(posted.postId), "retracted");
    ctx.scheduler.dispose();
    passed += 1;
  }

  // 4. Through the sandbox client: a treat and a headpat post notices; undoing the treat retracts only its own.
  {
    const client = createDemoSandboxClient();
    const emitted: WhiteboardSnapshot[] = [];
    const unsubscribe = client.subscribe((event) => {
      if (event.kind === "whiteboard" && event.snapshot.projectId === POD_CORE) emitted.push(event.snapshot);
    });
    try {
      const start = await client.getWhiteboardSnapshot(POD_CORE);
      const seeded = noticeIds(start);
      const scone = await client.giveTreat({ seatId: SEAT_CLAUDE, treat: "honey_scone", note: "  Nice catch  " });
      const afterScone = await client.getWhiteboardSnapshot(POD_CORE);
      const notice = afterScone.guildPosts.find((post) => post.postId === demoTreatNoticePostId(scone.treatId));
      assert(notice?.notice?.kind === "treat_received" && notice.seq === maxSeq(start) + 1, "treat notice at the next seq");
      assert(notice.channel === "guild" && notice.authorSeatId === null && notice.mentionSeatIds.length === 0, "guild, authorless, no mentions");
      const meta = notice.notice.metadata;
      assert(meta.treatId === scone.treatId && meta.treatKind === "honey_scone" && meta.coins === treatPrice("honey_scone") && meta.note === "Nice catch", `metadata: ${JSON.stringify(meta)}`);
      assert(notice.notice.recipientSeatId === SEAT_CLAUDE && notice.notice.recipientName === "Claude", "recipient");
      assert(notice.contentMd.startsWith("**Claude** received a treat: Honey Scone") && notice.contentMd.endsWith("\n> Nice catch"), notice.contentMd);
      const found = await client.searchHistory({ query: "nice catch", kinds: ["whiteboard"] });
      assert(found.items.some((hit) => hit.id === notice.postId), "search finds the quoted note");

      const pat = await client.giveTreat({ seatId: SEAT_GPT, treat: "headpat" });
      const afterPat = await client.getWhiteboardSnapshot(POD_CORE);
      const patPost = afterPat.guildPosts.find((post) => post.postId === demoTreatNoticePostId(pat.treatId));
      assert(patPost?.notice?.kind === "headpat_received" && patPost.notice.metadata.coins === 0 && patPost.seq === notice.seq + 1, "headpat notice");

      const emittedBeforeUndo = emitted.length;
      await client.undoTreat({ treatId: scone.treatId });
      const afterUndo = await client.getWhiteboardSnapshot(POD_CORE);
      const ids = noticeIds(afterUndo);
      assert(!ids.includes(notice.postId), "undo retracts the treat notice");
      assert(ids.includes(patPost.postId) && seeded.every((id) => ids.includes(id)), "other notices stay");
      assert(emitted.length === emittedBeforeUndo + 1, "the board is emitted once on undo");
      const page = await client.getWhiteboardPostsPage(POD_CORE, { channel: "guild", limit: 40 });
      assert(page.items.some((item) => item.postId === patPost.postId && item.notice?.kind === "headpat_received"), "notices page with the guild channel");
    } finally {
      unsubscribe();
      client.dispose();
    }
    passed += 1;
  }

  // 5. Seqs are never reused: undoing the newest notice does not hand its seq to the next post.
  {
    const client = createDemoSandboxClient();
    try {
      const first = await client.giveTreat({ seatId: SEAT_CLAUDE, treat: "honey_scone" });
      const firstSeq = (await client.getWhiteboardSnapshot(POD_CORE)).guildPosts.find((post) => post.postId === demoTreatNoticePostId(first.treatId))?.seq;
      assert(firstSeq !== undefined, "first notice posted");
      await client.undoTreat({ treatId: first.treatId });
      const second = await client.giveTreat({ seatId: SEAT_CLAUDE, treat: "honey_scone" });
      const afterSecond = await client.getWhiteboardSnapshot(POD_CORE);
      const secondSeq = afterSecond.guildPosts.find((post) => post.postId === demoTreatNoticePostId(second.treatId))?.seq;
      assert(secondSeq !== undefined && secondSeq > firstSeq, `seq ${secondSeq} after retracted ${firstSeq}`);
      const human = await client.postWhiteboardMessage({ projectId: POD_CORE, authorLabel: "You", contentMd: "hello", mentionSeatIds: [] });
      assert(human.seq === secondSeq + 1, `human post follows: ${human.seq}`);
    } finally {
      client.dispose();
    }
    passed += 1;
  }

  // 6. A live notice's fallback uses the sandbox locale and quotes the note, so zh-CN search finds it.
  {
    const world = createDemoWorld("zh-CN");
    const emitter = new ClientEventEmitter();
    const ctx: SandboxContext = { world, emitter, scheduler: new DemoScheduler(world, emitter) };
    const claude = world.snapshot.seats.find((seat) => seat.seatId === SEAT_CLAUDE);
    assert(claude, "claude seat");
    const record = { treatId: "t-zh", seatId: SEAT_CLAUDE, treat: "headpat" as const, coins: 0, note: "第一行\n第二行", createdAt: "2026-12-23T00:00:00.000Z", undoUntilMs: null };
    const posted = postDemoTreatNotice(ctx, record, claude);
    assert(posted?.contentMd === `**${claude.displayName}** 被摸了摸头\n> 第一行\n> 第二行`, posted?.contentMd ?? "no post");
    const hits = searchDemoHistory(world, { query: "第二行", kinds: ["whiteboard"] });
    assert(hits.items.some((hit) => hit.id === posted.postId), "search over contentMd finds the note");
    ctx.scheduler.dispose();
    passed += 1;
  }

  return { passed };
}

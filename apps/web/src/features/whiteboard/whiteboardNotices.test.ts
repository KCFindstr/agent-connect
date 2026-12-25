import type { WhiteboardNotice, WhiteboardPost } from "@acr/shared-types";

import type { TranslateFn } from "../../i18n";
import { translate } from "../../i18n";
import {
  commsFilterCounts,
  guildPostsForFilter,
  isNoticePost,
  noticeCoins,
  noticeFallbackMd,
  noticeLine,
  noticeNote,
  noticeSeats,
  noticeSegments,
  noticeTone,
  readNotice,
} from "./whiteboardNotices";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`whiteboardNotices.test.ts: ${msg}`);
}

const en: TranslateFn = (key, params) => translate("en", key, params);
const zh: TranslateFn = (key, params) => translate("zh-CN", key, params);

const treat: WhiteboardNotice = {
  kind: "treat_received",
  recipientSeatId: "seat-claude",
  recipientName: "Claude",
  metadata: { treatId: "t1", treatKind: "honey_scone", coins: 300, note: "  Great fix!  " },
};
const headpat: WhiteboardNotice = {
  kind: "headpat_received",
  recipientSeatId: "seat-gpt",
  recipientName: "GPT",
  metadata: { treatId: "t2", treatKind: "headpat", coins: 0, note: null },
};
const gift: WhiteboardNotice = {
  kind: "peer_gift_received",
  recipientSeatId: "seat-gpt",
  recipientName: "GPT",
  metadata: { senderSeatId: "seat-claude", senderName: "Claude", outingId: "o1", objectId: "snack-bar" },
};
const scone: WhiteboardNotice = { ...gift, metadata: { senderSeatId: "seat-claude", senderName: "Claude", giftKind: "honey_scone", coins: 300, note: "Nice catch" } };
const arcade: WhiteboardNotice = {
  kind: "arcade_record",
  recipientSeatId: "seat-claude",
  recipientName: "Claude",
  metadata: { score: 6800, previousBest: 5250, objectId: "arcade-1" },
};
const arcadeFirst: WhiteboardNotice = { ...arcade, metadata: { score: 1200, previousBest: 0 } };

function post(seq: number, notice?: WhiteboardPost["notice"]): WhiteboardPost {
  return {
    postId: `p${seq}`,
    seq,
    projectId: "pod",
    channel: "guild",
    sourceInstanceId: null,
    nativeObjectId: null,
    authorSeatId: null,
    authorLabel: "Guild",
    contentMd: "fallback",
    mentionSeatIds: [],
    rootCausalId: null,
    createdAt: "2026-12-23T00:00:00.000Z",
    ...(notice === undefined ? {} : { notice }),
  };
}

/** A notice as an unknown wire payload, for shapes the type would not allow. */
function wire(value: unknown): WhiteboardPost["notice"] {
  return value as WhiteboardPost["notice"];
}

const lineText = (notice: WhiteboardNotice, t: TranslateFn, sender: string | null = notice.metadata.senderName ?? null): string => {
  const line = noticeLine(notice, { recipient: notice.recipientName, sender }, t);
  return t(line.key, line.params);
};

export function runWhiteboardNoticeTests(): { passed: number } {
  let passed = 0;

  // 1. Every known kind reads back; unknown or incomplete notices fall back to the post's Markdown.
  {
    for (const notice of [treat, headpat, gift, arcade, arcadeFirst]) {
      assert(readNotice(post(1, notice)) === notice, `${notice.kind} reads back`);
    }
    assert(readNotice(post(1)) === null && readNotice(post(1, null)) === null, "plain posts carry no notice");
    const unknown = post(1, wire({ ...treat, kind: "quest_cleared" }));
    assert(readNotice(unknown) === null && isNoticePost(unknown), "an unknown kind is still a notice, drawn from contentMd");
    assert(readNotice(post(1, wire({ ...treat, metadata: null }))) === null, "missing metadata");
    assert(readNotice(post(1, wire({ ...treat, metadata: { treatKind: "cake" } }))) === null, "treat needs a known treat kind");
    assert(readNotice(post(1, wire({ ...arcade, metadata: { previousBest: 3 } }))) === null, "arcade needs a score");
    assert(readNotice(post(1, wire({ ...gift, recipientName: 7 }))) === null, "recipient name must be text");
    passed += 1;
  }

  // 2. Counts and views: [Guild] leaves notices out, Notices keeps only them, All counts every post.
  {
    const guild = [post(1), post(2, treat), post(3), post(4, gift), post(5, wire({ ...treat, kind: "future" }))];
    const native = [{ seq: 6 }, { seq: 7 }];
    const counts = commsFilterCounts(guild, native);
    assert(counts.all === 7 && counts.guild === 2 && counts.notices === 3 && counts.native === 2, `counts: ${JSON.stringify(counts)}`);
    assert(guildPostsForFilter(guild, "guild").map((item) => item.seq).join() === "1,3", "guild view");
    assert(guildPostsForFilter(guild, "notices").map((item) => item.seq).join() === "2,4,5", "notices view");
    const empty = commsFilterCounts([], []);
    assert(empty.all === 0 && empty.notices === 0, "empty board");
    passed += 1;
  }

  // 3. One localized sentence per kind, in both locales, with treat names reused from the Treats tab.
  {
    assert(lineText(treat, en) === "Claude received a treat: Honey Scone", lineText(treat, en));
    assert(lineText(headpat, en) === "GPT got a headpat", lineText(headpat, en));
    assert(lineText(gift, en) === "Claude gave GPT a gift: Snack", lineText(gift, en));
    assert(lineText(gift, en, null) === "A teammate gave GPT a gift: Snack", "a gift without a sender name");
    assert(lineText(scone, en) === "Claude gave GPT a gift: Honey Scone", lineText(scone, en));
    assert(lineText({ ...gift, metadata: { ...gift.metadata, giftKind: "headpat" } }, zh) === "Claude 摸了摸 GPT 的头", "a teammate's headpat");
    assert(lineText(arcade, en) === "Claude set a new arcade best: 6,800 (was 5,250)", lineText(arcade, en));
    assert(lineText(arcadeFirst, en) === "Claude set the first arcade score: 1,200", lineText(arcadeFirst, en));
    assert(lineText(treat, zh) === "Claude 收到了蜂蜜司康", lineText(treat, zh));
    assert(lineText(gift, zh) === "Claude 送了 GPT 一份礼物: 点心", lineText(gift, zh));
    assert(lineText(arcade, zh).includes("6,800") && lineText(arcade, zh).includes("5,250"), lineText(arcade, zh));
    passed += 1;
  }

  // 4. Segments emphasize names in any word order and format numbers; unknown tokens stay visible.
  {
    const line = noticeLine(gift, { recipient: "GPT", sender: "Claude" }, zh);
    const segments = noticeSegments("zh-CN", zh(line.key), line.params);
    assert(segments.map((segment) => segment.text).join("") === "Claude 送了 GPT 一份礼物: 点心", "segments rebuild the sentence");
    assert(segments.filter((segment) => segment.emphasis).map((segment) => segment.text).join() === "Claude,GPT", "both names emphasized");
    const score = noticeSegments("en", "{name}: {score} {missing}", { name: "Claude", score: 6800 });
    assert(score.map((segment) => segment.text).join("") === "Claude: 6,800 {missing}", `numbers: ${JSON.stringify(score)}`);
    assert(score.filter((segment) => segment.emphasis).length === 1, "only the name is emphasized");
    passed += 1;
  }

  // 5. Coins, note and tone per kind, plus the English Markdown fallback the daemon writes.
  {
    assert(noticeCoins(treat) === 300 && noticeCoins(headpat) === 0 && noticeCoins(arcade) === 0, "coins");
    assert(noticeNote(treat) === "Great fix!" && noticeNote(headpat) === null && noticeNote(gift) === null, "note");
    assert(noticeNote({ ...treat, metadata: { ...treat.metadata, note: "   " } }) === null, "blank note");
    assert(noticeTone(treat) === "gold" && noticeTone(headpat) === "rose" && noticeTone(gift) === "mint" && noticeTone(arcade) === "sky", "tones");
    assert(noticeFallbackMd(treat) === "**Claude** received a treat: Honey Scone (+300 coins)\n> Great fix!", noticeFallbackMd(treat));
    const multiline: WhiteboardNotice = { ...headpat, metadata: { ...headpat.metadata, note: "Thanks\nfor the fix" } };
    assert(noticeFallbackMd(multiline) === "**GPT** got a headpat\n> Thanks\n> for the fix", noticeFallbackMd(multiline));
    assert(noticeFallbackMd({ ...treat, metadata: { ...treat.metadata, note: null } }) === "**Claude** received a treat: Honey Scone (+300 coins)", "no note, no quote");
    assert(noticeFallbackMd(gift) === "**Claude** gave **GPT** a gift: Snack", noticeFallbackMd(gift));
    assert(noticeFallbackMd(scone) === "**Claude** gave **GPT** a gift: Honey Scone (+300 coins)\n> Nice catch", noticeFallbackMd(scone));
    assert(noticeCoins(scone) === 300 && noticeTone(scone) === "gold", "a gifted treat looks like the treat");
    assert(noticeFallbackMd(headpat, "zh-CN") === "**GPT** 被摸了摸头", noticeFallbackMd(headpat, "zh-CN"));
    passed += 1;
  }

  // 6. Portrait seats: the receiver, plus the sender of a peer gift; deleted seats fall back to none.
  {
    const room = new Map([["seat-claude", "C"], ["seat-gpt", "G"]]);
    const seatOf = (seatId: string): string | undefined => room.get(seatId);
    const giftSeats = noticeSeats(gift, seatOf);
    assert(giftSeats.recipient === "G" && giftSeats.sender === "C", `gift: ${JSON.stringify(giftSeats)}`);
    const treatSeats = noticeSeats(treat, seatOf);
    assert(treatSeats.recipient === "C" && treatSeats.sender === null, "a treat shows only the receiver");
    const gone = noticeSeats({ ...gift, recipientSeatId: "seat-gone" }, seatOf);
    assert(gone.recipient === null && gone.sender === "C", "a deleted receiver has no portrait");
    passed += 1;
  }

  return { passed };
}

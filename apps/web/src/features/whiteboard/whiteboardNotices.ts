/**
 * Guild notice posts (treats, headpats, peer gifts, arcade records): the daemon posts them on the
 * `guild` channel with a `notice` field, so the Comms feed tells them apart client-side, filters them
 * into their own view, and renders a localized sentence instead of the English `contentMd` fallback.
 */
import type { GiftKind, TreatKind, WhiteboardNotice, WhiteboardPost } from "@acr/shared-types";
import { GIFT_KINDS, NOTICE_KINDS, TREAT_KINDS } from "@acr/shared-types";

import type { Locale, TranslateFn, TranslationKey } from "../../i18n";
import { translate } from "../../i18n";
import type { JewelTone } from "../../ui/lib/tones";
import { TREAT_VISUALS } from "../../ui/lib/treatMeta";

type NoticeCarrier = Pick<WhiteboardPost, "notice">;

/** True for any daemon notice post, known kind or not (it never belongs in the `[Guild]` discussion view). */
export function isNoticePost(post: NoticeCarrier): boolean {
  return post.notice !== undefined && post.notice !== null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTreatKind(value: unknown): value is TreatKind {
  return TREAT_KINDS.some((kind) => kind === value);
}

/** What a peer gift was. Gifts from before agents chose them were snacks. */
export function noticeGift(notice: WhiteboardNotice): GiftKind {
  return GIFT_KINDS.find((kind) => kind === notice.metadata.giftKind) ?? "snack";
}

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * The post's notice when this client can render it (known kind with the fields that kind needs), else
 * `null` so the card falls back to the daemon's `contentMd` line.
 */
export function readNotice(post: NoticeCarrier): WhiteboardNotice | null {
  const notice: unknown = post.notice;
  if (!isRecord(notice) || !isRecord(notice.metadata)) return null;
  if (!NOTICE_KINDS.some((kind) => kind === notice.kind)) return null;
  if (typeof notice.recipientName !== "string" || typeof notice.recipientSeatId !== "string") return null;
  const valid = post.notice as WhiteboardNotice;
  if (valid.kind === "treat_received" && !isTreatKind(valid.metadata.treatKind)) return null;
  if (valid.kind === "arcade_record" && !isFiniteNumber(valid.metadata.score)) return null;
  return valid;
}

export interface CommsFilterCounts {
  all: number;
  guild: number;
  notices: number;
  native: number;
}

/** Pill counts: `[Guild]` is the discussion without notices, Notices is the rest of the guild channel. */
export function commsFilterCounts(guildPosts: readonly NoticeCarrier[], nativePosts: readonly unknown[]): CommsFilterCounts {
  const notices = guildPosts.filter(isNoticePost).length;
  return {
    all: guildPosts.length + nativePosts.length,
    guild: guildPosts.length - notices,
    notices,
    native: nativePosts.length,
  };
}

/** The guild-channel posts a guild-side view shows: discussion only, or notices only. */
export function guildPostsForFilter<T extends NoticeCarrier>(posts: readonly T[], filter: "guild" | "notices"): T[] {
  const wantNotices = filter === "notices";
  return posts.filter((post) => isNoticePost(post) === wantNotices);
}

export interface NoticeLine {
  key: TranslationKey;
  params: Record<string, string | number>;
}

/** Display names resolved by the caller (live seat names win over the names frozen into the notice). */
export interface NoticeNames {
  recipient: string;
  sender: string | null;
}

/**
 * The seats a notice's portraits show: the receiver, plus the sender of a peer gift. `null` for a seat
 * the room no longer has (the card then shows only the kind icon and the names frozen into the notice).
 */
export function noticeSeats<S>(notice: WhiteboardNotice, seatOf: (seatId: string) => S | undefined): { recipient: S | null; sender: S | null } {
  const senderSeatId = notice.kind === "peer_gift_received" ? notice.metadata.senderSeatId : undefined;
  return {
    recipient: seatOf(notice.recipientSeatId) ?? null,
    sender: senderSeatId ? (seatOf(senderSeatId) ?? null) : null,
  };
}

/** The i18n key and params of a notice's sentence. */
export function noticeLine(notice: WhiteboardNotice, names: NoticeNames, t: TranslateFn): NoticeLine {
  const { metadata } = notice;
  const name = names.recipient;
  switch (notice.kind) {
    case "treat_received": {
      const treat = isTreatKind(metadata.treatKind) ? metadata.treatKind : "honey_scone";
      return { key: "whiteboard.notice.treat", params: { name, treat: t(TREAT_VISUALS[treat].labelKey) } };
    }
    case "headpat_received":
      return { key: "whiteboard.notice.headpat", params: { name } };
    case "peer_gift_received": {
      const params = { name, sender: names.sender ?? t("whiteboard.notice.someone") };
      const gift = noticeGift(notice);
      if (gift === "headpat") return { key: "whiteboard.notice.peerHeadpat", params };
      const label = gift === "coffee" ? "gift.coffee" : gift === "snack" ? "gift.snack" : TREAT_VISUALS[gift].labelKey;
      return { key: "whiteboard.notice.gift", params: { ...params, gift: t(label) } };
    }
    case "arcade_record": {
      const score = metadata.score ?? 0;
      const previous = metadata.previousBest ?? 0;
      return previous > 0
        ? { key: "whiteboard.notice.arcade", params: { name, score, previous } }
        : { key: "whiteboard.notice.arcadeFirst", params: { name, score } };
    }
  }
}

/** Coins a treat or gift notice carries (`0` for headpats and the other kinds). */
export function noticeCoins(notice: WhiteboardNotice): number {
  if (notice.kind === "arcade_record") return 0;
  const coins = notice.metadata.coins;
  return isFiniteNumber(coins) && coins > 0 ? coins : 0;
}

/** The giver's note on a treat or gift, trimmed; `null` when there is none. */
export function noticeNote(notice: WhiteboardNotice): string | null {
  if (notice.kind === "arcade_record") return null;
  const note = notice.metadata.note;
  return typeof note === "string" && note.trim().length > 0 ? note.trim() : null;
}

/** Accent tone per kind; a treat keeps the tone the Treats tab gives it. */
export function noticeTone(notice: WhiteboardNotice): JewelTone {
  switch (notice.kind) {
    case "treat_received":
      return TREAT_VISUALS[isTreatKind(notice.metadata.treatKind) ? notice.metadata.treatKind : "honey_scone"].tone;
    case "headpat_received":
      return TREAT_VISUALS.headpat.tone;
    case "peer_gift_received": {
      const gift = noticeGift(notice);
      return gift === "coffee" || gift === "snack" ? "mint" : TREAT_VISUALS[gift].tone;
    }
    case "arcade_record":
      return "sky";
  }
}

export interface NoticeSegment {
  text: string;
  /** A name placeholder, drawn emphasized. */
  emphasis: boolean;
}

const TOKEN_PATTERN = /\{(\w+)\}/g;
const EMPHASIZED_TOKENS: ReadonlySet<string> = new Set(["name", "sender"]);

/** Splits a raw `{placeholder}` template into text runs so names can be drawn emphasized in any word order. */
export function noticeSegments(locale: Locale, template: string, params: Readonly<Record<string, string | number>>): NoticeSegment[] {
  const segments: NoticeSegment[] = [];
  let last = 0;
  for (const match of template.matchAll(TOKEN_PATTERN)) {
    const token = match[1] ?? "";
    const index = match.index ?? 0;
    if (index > last) segments.push({ text: template.slice(last, index), emphasis: false });
    const value = params[token];
    const text = value === undefined ? match[0] : typeof value === "number" ? new Intl.NumberFormat(locale).format(value) : value;
    segments.push({ text, emphasis: value !== undefined && EMPHASIZED_TOKENS.has(token) });
    last = index + match[0].length;
  }
  if (last < template.length) segments.push({ text: template.slice(last), emphasis: false });
  return segments;
}

/**
 * The plain Markdown a notice post carries in `contentMd` (English by default): the sentence, then a
 * treat or gift note quoted line by line (`> `), as the daemon writes it, so search finds the note.
 */
export function noticeFallbackMd(notice: WhiteboardNotice, locale: Locale = "en"): string {
  const t: TranslateFn = (key, params) => translate(locale, key, params);
  const sender = notice.metadata.senderName;
  const line = noticeLine(notice, { recipient: `**${notice.recipientName}**`, sender: sender ? `**${sender}**` : null }, t);
  const text = t(line.key, line.params);
  const coins = noticeCoins(notice);
  const sentence = coins > 0 ? `${text} (${t("coins.amount", { coins: `+${coins}` })})` : text;
  const note = noticeNote(notice);
  return note ? `${sentence}\n> ${note.replace(/\n/g, "\n> ")}` : sentence;
}

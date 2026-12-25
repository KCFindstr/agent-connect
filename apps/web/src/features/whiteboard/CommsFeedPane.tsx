/**
 * Comms feed: `[Guild]` posts, slim Guild notices (treats, headpats, gifts, arcade records), the
 * UI-only, read-only `native_projection` mirror, a channel filter, and the human post composer. In `native_team` mode the pane is the read-only Native Board
 * View: the banner explains it, the Guild discussion and composer are not offered (P1-10), and only the
 * read-only Notices view sits beside the native feed.
 */
import type { CampusSnapshot, ProjectPod, SeatInstance, WhiteboardNotice } from "@acr/shared-types";
import { ArrowDown, Gamepad2, Gift, Loader2, LockKeyhole, Radio, Square, SquareCheckBig, SquareDot, SquareX } from "lucide-react";
import type { MouseEvent, ReactElement } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useReducedMotion } from "../../hooks";
import type { WhiteboardFeedPost } from "../../services/types";
import { useI18n } from "../../i18n";
import type { WhiteboardSnapshot } from "../../services";
import { useGuildStore, userNickname, useRuntime } from "../../stores";
import { CharacterPortraitFrame, CountBubble, GuildAssetIcon, GuildBadge, TREAT_VISUALS, cx, seatVisualFamily, toneClass } from "../../ui";
import type { FilterPillItem } from "../shared/FilterPills";
import { FilterPills } from "../shared/FilterPills";
import { useFormatters } from "../shared/format";
import { IsolatedLabel } from "../shared/bidiSafe";
import { MarkdownLite } from "../shared/MarkdownLite";
import { parseMarkdown } from "../shared/markdownParser";
import { collectMarkdownRefs, resolveMarkdownRefs } from "../shared/markdownRefs";
import { AgentChip } from "../shared/RichChips";
import { useCanOpenRichTargets } from "../shared/useCanOpenRichTargets";
import { openRichTarget } from "../workbench/openRichTarget";
import { isLiveTaskListPost, isTaskListPost, parseTaskListPost } from "./taskListPost";
import type { TaskListPostItem } from "./taskListPost";
import { WhiteboardComposer } from "./WhiteboardComposer";
import { mergeFeedPosts, reconcileOlderPosts, unseenPostCount } from "./commsFeedHistory";
import { commsFilterCounts, guildPostsForFilter, noticeCoins, noticeGift, noticeLine, noticeNote, noticeSeats, noticeSegments, noticeTone, readNotice } from "./whiteboardNotices";
import {
  type WhiteboardChannelFilter,
  useWhiteboardDraftStore,
  whiteboardPostAuthorDisplay,
  whiteboardPostAuthorSeatId,
} from "./whiteboardDrafts";

type ChannelFilter = WhiteboardChannelFilter;

/**
 * A mirrored task list drawn like the card's Markdown task items: the step in flight spins while its
 * turn runs, and keeps a fixed "not finished" mark once the turn has ended. Failed steps get a cross.
 */
function TaskListPostBody({ items, live }: { items: readonly TaskListPostItem[]; live: boolean }): ReactElement {
  const { t } = useI18n();
  return (
    <ul className="flex flex-col gap-0.5 text-[13px] leading-relaxed text-ink">
      {items.map((item, index) => {
        const status =
          item.status === "completed"
            ? t("chat.taskList.completed")
            : item.status === "pending"
              ? t("chat.taskList.pending")
              : item.status === "failed"
                ? t("chat.taskList.failed")
                : live
                ? t("chat.taskList.inProgress")
                  : t("whiteboard.taskList.unfinished");
        return (
          <li key={index} className="flex items-start gap-1.5">
            <span
              className={cx(
                "mt-[0.2em] flex-none",
                item.status === "completed"
                  ? "text-mint-deep"
                  : item.status === "failed"
                    ? "text-rose-deep"
                    : item.status === "in_progress"
                      ? live
                        ? "text-sky-deep"
                        : "text-amber-deep"
                      : "text-ink-muted",
              )}
              title={status}
            >
              {item.status === "completed" ? (
                <SquareCheckBig size={14} aria-hidden="true" />
              ) : item.status === "pending" ? (
                <Square size={14} aria-hidden="true" />
              ) : item.status === "failed" ? (
                <SquareX size={14} aria-hidden="true" />
              ) : live ? (
                <Loader2 size={14} aria-hidden="true" className="pcr-spin" />
              ) : (
                <SquareDot size={14} aria-hidden="true" />
              )}
              <span className="sr-only">{status}</span>
            </span>
            <span
              className={cx(
                "min-w-0 flex-1 whitespace-pre-wrap",
                item.status === "completed" && "text-ink-muted line-through decoration-ink-muted/50",
                item.status === "in_progress" && live && "font-bold",
                item.status === "failed" && "text-ink-muted",
              )}
            >
              <IsolatedLabel text={item.text} />
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function PostCard({
  post,
  author,
  seatsById,
  snapshot,
  interactive,
}: {
  post: WhiteboardFeedPost;
  author: SeatInstance | null;
  seatsById: ReadonlyMap<string, SeatInstance>;
  snapshot: CampusSnapshot | null;
  interactive: boolean;
}): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const preferredUserName = useGuildStore((state) => userNickname(state.settings));
  const displayAuthor = whiteboardPostAuthorDisplay(post, preferredUserName);
  const undelivered = post.undelivered?.map((id) => seatsById.get(id)?.displayName ?? id) ?? [];
  const native = post.channel === "native_projection";
  const resolvedSeatId = whiteboardPostAuthorSeatId(post);
  const taskListItems = useMemo(() => (isTaskListPost(post) ? parseTaskListPost(post.contentMd, post.authorLabel) : null), [post]);
  const sourceRuntime = useRuntime(taskListItems ? post.sourceInstanceId : null);
  const taskListLive = taskListItems !== null && isLiveTaskListPost(post, sourceRuntime?.activeTaskList);
  const extraMentionSeatIds = useMemo(() => {
    if (post.mentionSeatIds.length === 0) return [];
    const doc = parseMarkdown(post.contentMd);
    const refs = collectMarkdownRefs(doc.blocks);
    if (refs.mentions.length === 0 && refs.agentSeatIds.length === 0) return post.mentionSeatIds;
    const resolved = resolveMarkdownRefs(refs, snapshot, {}, post.projectId);
    const shown = new Set<string>(refs.agentSeatIds);
    for (const ref of resolved.mentions.values()) shown.add(ref.seatId);
    for (const ref of resolved.agents.values()) shown.add(ref.seatId);
    return post.mentionSeatIds.filter((seatId) => !shown.has(seatId));
  }, [post.contentMd, post.mentionSeatIds, post.projectId, snapshot]);
  const openMentionedAgent = useCallback(
    (seatId: string, name: string) => (event: MouseEvent<HTMLElement>) => {
      void openRichTarget(
        { kind: "agent", seatId },
        { openBeside: event.shiftKey, projectId: post.projectId, title: name },
      );
    },
    [post.projectId],
  );
  return (
    <li
      className={cx(
        "flex gap-2.5 rounded-2xl border-2 p-2.5",
        native ? "border-dashed border-lavender/60 bg-lavender/8" : "border-gold/60 bg-parchment-elevated",
      )}
    >
      <span className="flex-none pt-0.5">
        {author ? (
          <CharacterPortraitFrame family={seatVisualFamily(author)} name={author.displayName} seatRole={author.seatRole} size={34} showCrown={false} framed={false} />
        ) : (
          <GuildAssetIcon name="shield" size={34} />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <header className="flex flex-wrap items-center gap-1.5">
          <span className="pcr-display truncate text-[13px] text-ink">
            <IsolatedLabel text={displayAuthor} />
          </span>
          <GuildBadge size="sm" tone={native ? "lavender" : "gold"} shape={native ? "pentagon" : "hexagon"}>
            {native ? t("whiteboard.channel.native_projection") : `[${t("whiteboard.channel.guild")}]`}
          </GuildBadge>
          {native ? (
            <GuildBadge size="sm" tone="neutral" variant="outline" icon={<LockKeyhole size={11} strokeWidth={2.6} />} title={t("whiteboard.readOnlyHint")}>
              {t("whiteboard.readOnly")}
            </GuildBadge>
          ) : null}
          <span className="ms-auto text-[11px] text-ink-muted">
            #{post.seq} · {relative(post.createdAt)}
          </span>
        </header>
        {taskListItems ? (
          <TaskListPostBody items={taskListItems} live={taskListLive} />
        ) : (
          <MarkdownLite
            text={post.contentMd}
            className="text-[13px] leading-relaxed text-ink"
            richContext={resolvedSeatId ? { projectId: post.projectId, seatId: resolvedSeatId } : { projectId: post.projectId }}
          />
        )}
        {undelivered.length > 0 ? (
          <p role="status" className="text-[12px] leading-snug text-rose-deep">
            {t("whiteboard.undelivered", { agents: new Intl.ListFormat(locale).format(undelivered) })}
          </p>
        ) : null}
        {extraMentionSeatIds.length > 0 ? (
          <ul aria-label={t("whiteboard.mentions")} className="flex flex-wrap gap-1">
            {extraMentionSeatIds.map((seatId) => {
              const seat = seatsById.get(seatId) ?? null;
              const name = seat?.displayName ?? seatId;
              return (
                <li key={seatId} className="max-w-full">
                  <AgentChip
                    label={name}
                    modelFamily={seat ? seatVisualFamily(seat) : null}
                    interactive={interactive}
                    onOpen={openMentionedAgent(seatId, name)}
                    title={`${t("richOutput.link.openAgent", { name })}\n${t("richOutput.link.shiftClickBeside")}`}
                  />
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </li>
  );
}

function NoticeIcon({ notice, small = false }: { notice: WhiteboardNotice; small?: boolean }): ReactElement {
  if (notice.kind === "arcade_record") return <Gamepad2 size={small ? 10 : 15} strokeWidth={2.4} aria-hidden="true" />;
  const treat =
    notice.kind === "peer_gift_received" ? noticeGift(notice) : notice.kind === "headpat_received" ? "headpat" : (notice.metadata.treatKind ?? "honey_scone");
  if (treat === "coffee" || treat === "snack") return <Gift size={small ? 10 : 15} strokeWidth={2.4} aria-hidden="true" />;
  return <GuildAssetIcon name={TREAT_VISUALS[treat].icon} size={small ? 11 : 18} />;
}

/**
 * Who the notice is about, at a glance: the receiver's portrait with the kind icon as a corner badge,
 * and for a peer gift the sender's small portrait stacked on its top corner (so every row's text lines
 * up). Decorative: the sentence names them.
 */
function NoticeAvatars({ notice, recipient, sender }: { notice: WhiteboardNotice; recipient: SeatInstance; sender: SeatInstance | null }): ReactElement {
  return (
    <span aria-hidden="true" className="relative flex flex-none">
      <CharacterPortraitFrame as="span" family={seatVisualFamily(recipient)} name={recipient.displayName} size={28} framed={false} showCrown={false} />
      {sender ? (
        <span className="absolute -start-1 -top-1 flex rounded-full bg-parchment-elevated p-px">
          <CharacterPortraitFrame as="span" family={seatVisualFamily(sender)} name={sender.displayName} size={14} framed={false} showCrown={false} />
        </span>
      ) : null}
      <span className="pcr-wb-notice-badge absolute -bottom-0.5 -end-1 flex size-[16px] rounded-full bg-parchment-elevated">
        <span className="pcr-wb-notice-icon flex size-full items-center justify-center rounded-full">
          <NoticeIcon notice={notice} small />
        </span>
      </span>
    </span>
  );
}

/** A slim, non-interrupting Guild notice row: kind icon, localized sentence, coins, the user's note. */
function NoticeCard({
  post,
  notice,
  seatsById,
}: {
  post: WhiteboardFeedPost;
  notice: WhiteboardNotice;
  seatsById: ReadonlyMap<string, SeatInstance>;
}): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const senderSeatId = notice.metadata.senderSeatId;
  const names = {
    recipient: seatsById.get(notice.recipientSeatId)?.displayName ?? notice.recipientName,
    sender: (senderSeatId ? seatsById.get(senderSeatId)?.displayName : undefined) ?? notice.metadata.senderName ?? null,
  };
  const portraits = noticeSeats(notice, (seatId) => seatsById.get(seatId));
  const line = noticeLine(notice, names, t);
  const segments = noticeSegments(locale, t(line.key), line.params);
  const coins = noticeCoins(notice);
  const note = noticeNote(notice);
  const [noteExpanded, setNoteExpanded] = useState(false);
  return (
    <li
      data-notice-kind={notice.kind}
      className={cx(
        "pcr-wb-notice flex gap-3 rounded-xl border border-gold/35 bg-vellum/70 px-3 py-2",
        noteExpanded ? "items-start" : "items-center",
        toneClass(noticeTone(notice)),
      )}
    >
      {portraits.recipient ? (
        <NoticeAvatars notice={notice} recipient={portraits.recipient} sender={portraits.sender} />
      ) : (
        <span className="pcr-wb-notice-icon flex size-[24px] flex-none items-center justify-center rounded-full">
          <NoticeIcon notice={notice} />
        </span>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-baseline justify-between gap-2">
          <p className="min-w-0 flex-1 text-[12.5px] leading-snug text-ink-soft [overflow-wrap:anywhere]">
            {segments.map((segment, index) =>
              segment.emphasis ? (
                <strong key={index} className="pcr-wb-notice-name font-bold text-ink">
                  <IsolatedLabel text={segment.text} />
                </strong>
              ) : (
                <span key={index}>{segment.text}</span>
              ),
            )}
            {coins > 0 ? (
              <span className="pcr-wb-notice-coins ms-1.5 inline-flex items-center gap-0.5 align-[-1.5px] text-[11.5px] font-bold leading-none text-amber-deep tabular-nums" title={t("coins.amount", { coins })}>
                <GuildAssetIcon name="coin" size={12} className="flex-none" />
                <span>+{coins.toLocaleString(locale)}</span>
              </span>
            ) : null}
          </p>
          <span className="flex-none text-[11px] leading-none text-ink-muted tabular-nums">{relative(post.createdAt)}</span>
        </div>
        {note ? (
          <button
            type="button"
            aria-expanded={noteExpanded}
            onClick={() => setNoteExpanded((expanded) => !expanded)}
            title={noteExpanded ? undefined : note}
            className={cx(
              "pcr-wb-notice-note block w-full min-w-0 cursor-pointer rounded-sm text-start text-[12px] italic leading-snug text-ink-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50",
              noteExpanded ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "truncate",
            )}
          >
            {t("whiteboard.notice.note", { note })}
          </button>
        ) : null}
      </div>
    </li>
  );
}

export interface CommsFeedPaneProps {
  pod: ProjectPod;
  board: WhiteboardSnapshot | undefined;
}

const SNAPSHOT_POST_CAP = 100;
const EMPTY_POSTS: readonly WhiteboardFeedPost[] = [];
const PAGE_SIZE = 40;
const AWAY_THRESHOLD_PX = 120;
const TOP_LOAD_THRESHOLD_PX = 80;

export function CommsFeedPane({ pod, board }: CommsFeedPaneProps): ReactElement {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion();
  const snapshot = useGuildStore((state) => state.snapshot);
  const interactive = useCanOpenRichTargets();
  const loadWhiteboardPostsPage = useGuildStore((state) => state.loadWhiteboardPostsPage);
  const nativeTeam = pod.collaborationMode === "native_team";
  const storedFilter = useWhiteboardDraftStore((state) => state.commsFilterByPod[pod.id]);
  const setStoredFilter = useWhiteboardDraftStore((state) => state.setCommsFilter);
  // Native Team keeps the Guild discussion closed; only the read-only Notices view joins the native feed.
  const filter: ChannelFilter = nativeTeam ? (storedFilter === "notices" ? "notices" : "native") : (storedFilter ?? "all");
  const setFilter = useCallback((next: ChannelFilter) => setStoredFilter(pod.id, next), [pod.id, setStoredFilter]);
  // Track older history and exhaustion per channel so an older native post in "All" never skips unpaged guild posts.
  const [olderGuildPosts, setOlderGuildPosts] = useState<readonly WhiteboardFeedPost[]>([]);
  const [olderNativePosts, setOlderNativePosts] = useState<readonly WhiteboardFeedPost[]>([]);
  const [exhaustedGuild, setExhaustedGuild] = useState(false);
  const [exhaustedNative, setExhaustedNative] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [isAwayFromBottom, setIsAwayFromBottom] = useState(false);
  /** Newest seq the reader has seen at the bottom; posts above it in view count as unread. */
  const [seenThroughSeq, setSeenThroughSeq] = useState<number | null>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const initialPinnedRef = useRef(false);
  const lastNewestSeqRef = useRef<number | null>(null);
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const seatsById = useMemo(() => new Map((snapshot?.seats ?? []).map((seat) => [seat.seatId, seat])), [snapshot?.seats]);
  const guildPosts = board?.guildPosts ?? EMPTY_POSTS;
  const nativePosts = board?.nativeProjectionPosts ?? EMPTY_POSTS;

  // Slide loaded older history with the snapshot window during render (before paint), so a row the
  // window pushed out never leaves a gap, while a retracted post disappears for good.
  const [windowSeen, setWindowSeen] = useState({ podId: pod.id, guild: guildPosts, native: nativePosts });
  if (windowSeen.podId !== pod.id || windowSeen.guild !== guildPosts || windowSeen.native !== nativePosts) {
    if (windowSeen.podId === pod.id) {
      const { guild: previousGuild, native: previousNative } = windowSeen;
      setOlderGuildPosts((older) => reconcileOlderPosts(older, previousGuild, guildPosts, SNAPSHOT_POST_CAP));
      setOlderNativePosts((older) => reconcileOlderPosts(older, previousNative, nativePosts, SNAPSHOT_POST_CAP));
    }
    setWindowSeen({ podId: pod.id, guild: guildPosts, native: nativePosts });
  }

  useEffect(() => {
    setOlderGuildPosts([]);
    setOlderNativePosts([]);
    setExhaustedGuild(false);
    setExhaustedNative(false);
    setLoadingOlder(false);
    setIsAwayFromBottom(false);
    setSeenThroughSeq(null);
    nearBottomRef.current = true;
    initialPinnedRef.current = false;
    lastNewestSeqRef.current = null;
  }, [pod.id]);

  useEffect(() => {
    setIsAwayFromBottom(false);
    setSeenThroughSeq(null);
    nearBottomRef.current = true;
    initialPinnedRef.current = false;
    lastNewestSeqRef.current = null;
  }, [filter]);

  const mergedGuildPosts = useMemo(() => mergeFeedPosts(olderGuildPosts, guildPosts), [guildPosts, olderGuildPosts]);
  const mergedNativePosts = useMemo(() => mergeFeedPosts(olderNativePosts, nativePosts), [nativePosts, olderNativePosts]);
  // Counts and the Notices pill follow the whole loaded feed, not only the newest snapshot window.
  const counts = useMemo(() => commsFilterCounts(mergedGuildPosts, mergedNativePosts), [mergedGuildPosts, mergedNativePosts]);

  const oldestGuildSeq = mergedGuildPosts[0]?.seq ?? null;
  const oldestNativeSeq = mergedNativePosts[0]?.seq ?? null;
  const hasMoreGuild = !exhaustedGuild && guildPosts.length >= SNAPSHOT_POST_CAP && oldestGuildSeq !== null;
  const hasMoreNative = !exhaustedNative && nativePosts.length >= SNAPSHOT_POST_CAP && oldestNativeSeq !== null;
  const hasMoreOlder = filter === "guild" || filter === "notices" ? hasMoreGuild : filter === "native" ? hasMoreNative : hasMoreGuild || hasMoreNative;

  // In "All" view, hold back older posts from a non-lagging channel until the lagging channel pages past them so no gap appears.
  const allViewFloor = useMemo(() => {
    const gFloor = hasMoreGuild ? oldestGuildSeq : null;
    const nFloor = hasMoreNative ? oldestNativeSeq : null;
    if (gFloor !== null && nFloor !== null) return Math.max(gFloor, nFloor);
    return gFloor ?? nFloor;
  }, [hasMoreGuild, hasMoreNative, oldestGuildSeq, oldestNativeSeq]);

  const posts = useMemo(() => {
    if (filter === "guild" || filter === "notices") return guildPostsForFilter(mergedGuildPosts, filter);
    if (filter === "native") return mergedNativePosts;
    const combined = [...mergedGuildPosts, ...mergedNativePosts];
    const contiguous = allViewFloor !== null ? combined.filter((post) => post.seq >= allViewFloor) : combined;
    return contiguous.sort((a, b) => a.seq - b.seq);
  }, [allViewFloor, filter, mergedGuildPosts, mergedNativePosts]);

  const newestSeq = posts.at(-1)?.seq ?? null;

  const handleLoadOlder = useCallback(async (): Promise<void> => {
    const fetchGuild =
      hasMoreGuild &&
      oldestGuildSeq !== null &&
      (filter === "guild" ||
        filter === "notices" ||
        (filter === "all" && (!hasMoreNative || oldestNativeSeq === null || oldestGuildSeq >= oldestNativeSeq)));
    const fetchNative =
      hasMoreNative &&
      oldestNativeSeq !== null &&
      (filter === "native" ||
        (filter === "all" && (!hasMoreGuild || oldestGuildSeq === null || oldestNativeSeq >= oldestGuildSeq)));
    if (loadingOlder || (!fetchGuild && !fetchNative)) return;
    const scroller = scrollerRef.current;
    if (scroller) {
      prependAnchorRef.current = { scrollHeight: scroller.scrollHeight, scrollTop: scroller.scrollTop };
    }
    setLoadingOlder(true);
    const [guildPage, nativePage] = await Promise.all([
      fetchGuild ? loadWhiteboardPostsPage(pod.id, { channel: "guild", beforeSeq: oldestGuildSeq, limit: PAGE_SIZE }) : Promise.resolve(null),
      fetchNative ? loadWhiteboardPostsPage(pod.id, { channel: "native_projection", beforeSeq: oldestNativeSeq, limit: PAGE_SIZE }) : Promise.resolve(null),
    ]);
    setLoadingOlder(false);
    if (!guildPage && !nativePage) {
      prependAnchorRef.current = null;
      return;
    }
    if (guildPage) {
      if (guildPage.items.length > 0) setOlderGuildPosts((prev) => [...guildPage.items, ...prev]);
      if (!guildPage.hasMore) setExhaustedGuild(true);
    }
    if (nativePage) {
      if (nativePage.items.length > 0) setOlderNativePosts((prev) => [...nativePage.items, ...prev]);
      if (!nativePage.hasMore) setExhaustedNative(true);
    }
  }, [filter, hasMoreGuild, hasMoreNative, loadWhiteboardPostsPage, loadingOlder, oldestGuildSeq, oldestNativeSeq, pod.id]);

  // Preserve viewport position when older posts are prepended at the top.
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const scroller = scrollerRef.current;
    if (!anchor || !scroller) return;
    prependAnchorRef.current = null;
    const delta = scroller.scrollHeight - anchor.scrollHeight;
    if (delta > 0) {
      scroller.scrollTop = anchor.scrollTop + delta;
    }
  }, [olderGuildPosts, olderNativePosts]);

  const newestSeqRef = useRef<number | null>(newestSeq);
  newestSeqRef.current = newestSeq;

  const pinScrollerBottom = useCallback((scroller: HTMLDivElement, instant: boolean): void => {
    if (instant) {
      scroller.scrollTop = scroller.scrollHeight;
    } else {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    }
  }, []);

  const syncInitialPosition = useCallback(
    (scroller: HTMLDivElement): boolean => {
      if (scroller.clientHeight <= 0 || newestSeqRef.current === null) return false;
      initialPinnedRef.current = true;
      lastNewestSeqRef.current = newestSeqRef.current;
      setSeenThroughSeq(newestSeqRef.current);
      if (scroller.dataset.scrollRestored === "offset") {
        const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        const away = distanceFromBottom > AWAY_THRESHOLD_PX;
        nearBottomRef.current = !away;
        setIsAwayFromBottom(away);
        return true;
      }
      pinScrollerBottom(scroller, true);
      nearBottomRef.current = true;
      setIsAwayFromBottom(false);
      return true;
    },
    [pinScrollerBottom],
  );

  // Pin to the latest message before paint on open, and follow new arrivals while near the bottom.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (newestSeq === null || !scroller) return;
    if (!initialPinnedRef.current) {
      syncInitialPosition(scroller);
      return;
    }
    const prev = lastNewestSeqRef.current;
    lastNewestSeqRef.current = newestSeq;
    if (prev !== null && newestSeq === prev) return;
    // While away, unread is derived from the surviving posts above `seenThroughSeq` (a retraction uncounts itself).
    if (nearBottomRef.current && scroller.clientHeight > 0) {
      pinScrollerBottom(scroller, reducedMotion);
      setSeenThroughSeq(newestSeq);
    }
  }, [newestSeq, reducedMotion, pinScrollerBottom, syncInitialPosition]);

  // Keep pinned when hidden narrow-mode Comms becomes visible or async markdown/images grow height.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      if (scroller.clientHeight <= 0) return;
      if (!initialPinnedRef.current) {
        syncInitialPosition(scroller);
        return;
      }
      if (nearBottomRef.current && prependAnchorRef.current === null) {
        const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        if (distanceFromBottom > 1) {
          pinScrollerBottom(scroller, true);
        }
      }
    });
    observer.observe(scroller);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [pinScrollerBottom, syncInitialPosition]);

  const handleScroll = useCallback((): void => {
    const scroller = scrollerRef.current;
    if (!scroller || scroller.clientHeight <= 0) return;
    const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    const away = distanceFromBottom > AWAY_THRESHOLD_PX;
    nearBottomRef.current = !away;
    setIsAwayFromBottom(away);
    if (!away) setSeenThroughSeq(newestSeqRef.current);
    if (scroller.scrollTop <= TOP_LOAD_THRESHOLD_PX && hasMoreOlder && !loadingOlder) {
      void handleLoadOlder();
    }
  }, [handleLoadOlder, hasMoreOlder, loadingOlder]);

  const handleJumpToBottom = useCallback((): void => {
    const scroller = scrollerRef.current;
    nearBottomRef.current = true;
    setIsAwayFromBottom(false);
    setSeenThroughSeq(newestSeqRef.current);
    if (scroller) pinScrollerBottom(scroller, reducedMotion);
  }, [pinScrollerBottom, reducedMotion]);

  const unreadWhileAway = unseenPostCount(posts, seenThroughSeq);
  const noticesPill: FilterPillItem<ChannelFilter>[] =
    counts.notices > 0 || filter === "notices"
      ? [{ id: "notices", label: t("whiteboard.filter.notices"), count: counts.notices, tone: "rose", shape: "circle" }]
      : [];
  const nativePill: FilterPillItem<ChannelFilter> = { id: "native", label: t("whiteboard.filter.native"), count: counts.native, tone: "lavender", shape: "pentagon" };
  const filters: FilterPillItem<ChannelFilter>[] = nativeTeam
    ? [nativePill, ...noticesPill]
    : [
        { id: "all", label: t("whiteboard.filter.all"), count: counts.all },
        { id: "guild", label: `[${t("whiteboard.channel.guild")}]`, count: counts.guild, tone: "gold", shape: "hexagon" },
        ...noticesPill,
        nativePill,
      ];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <FilterPills items={filters} value={filter} onChange={setFilter} aria-label={t("whiteboard.filter.label")} />
      {nativeTeam ? (
        <div className="flex items-start gap-2 rounded-2xl border-2 border-lavender/60 bg-lavender/10 px-3 py-2">
          <Radio size={16} aria-hidden="true" className="mt-0.5 flex-none text-lavender-deep" />
          <div className="min-w-0">
            <p className="pcr-display text-[13px] text-ink">{t("whiteboard.nativeBanner.title")}</p>
            <p className="text-[12px] leading-snug text-ink-soft">{t("whiteboard.nativeBanner.body")}</p>
            <p className="mt-1 text-[12px] font-bold leading-snug text-lavender-deep">{t("whiteboard.nativeBanner.readOnly")}</p>
          </div>
        </div>
      ) : null}
      <div className="relative flex min-h-[10rem] flex-1 flex-col overflow-hidden">
        <div ref={scrollerRef} data-scroll-id="wb-comms" data-scroll-default="bottom" onScroll={handleScroll} className="pcr-scroll min-h-0 flex-1 overflow-y-auto px-1">
          <div ref={contentRef}>
            {hasMoreOlder || loadingOlder ? (
              <div className="flex justify-center py-1.5">
                {loadingOlder ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-gold/35 bg-parchment-elevated px-3 py-1 text-[11px] font-bold text-ink-muted">
                    <Loader2 size={12} aria-hidden="true" className="animate-spin text-oak" />
                    <span>{t("chat.timeline.loadingOlder")}</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleLoadOlder()}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-gold/50 bg-parchment-elevated px-3 py-1 text-[11px] font-bold text-ink-soft transition-colors hover:border-gold hover:bg-vellum hover:text-ink"
                  >
                    <span>{t("chat.timeline.loadOlder")}</span>
                  </button>
                )}
              </div>
            ) : null}
            {posts.length === 0 ? (
              <p className="py-10 text-center text-[13px] text-ink-muted">{filter === "native" ? t("whiteboard.feedEmptyNative") : filter === "notices" ? t("whiteboard.feedEmptyNotices") : t("whiteboard.empty")}</p>
            ) : (
              <ol aria-label={t("whiteboard.pane.comms")} className="flex flex-col gap-2">
                {posts.map((post) => {
                  const notice = readNotice(post);
                  if (notice) return <NoticeCard key={post.postId} post={post} notice={notice} seatsById={seatsById} />;
                  const seatId = whiteboardPostAuthorSeatId(post);
                  return (
                  <PostCard
                    key={post.postId}
                    post={post}
                    author={seatId ? (seatsById.get(seatId) ?? null) : null}
                    seatsById={seatsById}
                    snapshot={snapshot}
                    interactive={interactive}
                  />
                  );
                })}
              </ol>
            )}
          </div>
        </div>
        {isAwayFromBottom ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-2.5 z-20 flex justify-center">
            <button
              type="button"
              onClick={handleJumpToBottom}
              aria-label={
                unreadWhileAway > 0
                  ? t("chat.timeline.jumpToBottomUnread", { count: unreadWhileAway })
                  : t("chat.timeline.jumpToBottom")
              }
              title={
                unreadWhileAway > 0
                  ? t("chat.timeline.jumpToBottomUnread", { count: unreadWhileAway })
                  : t("chat.timeline.jumpToBottom")
              }
              className="pointer-events-auto relative inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-gold/55 bg-parchment-elevated/90 text-oak shadow-sm backdrop-blur-xs transition-colors hover:border-gold hover:bg-vellum hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50"
            >
              <ArrowDown size={15} strokeWidth={2.4} aria-hidden="true" />
              {unreadWhileAway > 0 ? (
                <span aria-hidden="true" className="pointer-events-none absolute -end-1 -top-1">
                  <CountBubble count={unreadWhileAway} max={9} className="h-4 min-w-4 px-1 text-[9.5px] leading-none" />
                </span>
              ) : null}
            </button>
          </div>
        ) : null}
      </div>
      {nativeTeam ? null : <WhiteboardComposer projectId={pod.id} />}
    </div>
  );
}

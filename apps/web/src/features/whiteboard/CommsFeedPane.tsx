/**
 * Comms feed: `[Guild]` posts plus the UI-only, read-only `native_projection` mirror, a channel
 * filter, and the human post composer. In `native_team` mode the pane is the read-only Native Board
 * View: the banner explains it and the Guild composer is not offered (P1-10).
 */
import type { ProjectPod, SeatInstance } from "@acr/shared-types";
import { LockKeyhole, Radio } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useReducedMotion } from "../../hooks";
import type { WhiteboardFeedPost } from "../../services/types";
import { useI18n } from "../../i18n";
import type { WhiteboardSnapshot } from "../../services";
import { useGuildStore } from "../../stores";
import { CharacterPortraitFrame, GuildAssetIcon, GuildBadge, cx } from "../../ui";
import type { FilterPillItem } from "../shared/FilterPills";
import { FilterPills } from "../shared/FilterPills";
import { useFormatters } from "../shared/format";
import { IsolatedLabel } from "../shared/bidiSafe";
import { MarkdownLite } from "../shared/MarkdownLite";
import { WhiteboardComposer } from "./WhiteboardComposer";

type ChannelFilter = "all" | "guild" | "native";

function PostCard({ post, author, seatsById }: { post: WhiteboardFeedPost; author: SeatInstance | null; seatsById: ReadonlyMap<string, SeatInstance> }): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const undelivered = post.undelivered?.map((id) => seatsById.get(id)?.displayName ?? id) ?? [];
  const native = post.channel === "native_projection";
  return (
    <li
      className={cx(
        "flex gap-2.5 rounded-2xl border-2 p-2.5",
        native ? "border-dashed border-lavender/60 bg-lavender/8" : "border-gold/60 bg-parchment-elevated",
      )}
    >
      <span className="flex-none pt-0.5">
        {author ? (
          <CharacterPortraitFrame family={author.canonicalModelFamily} name={author.displayName} seatRole={author.seatRole} size={34} showCrown={false} framed={false} />
        ) : (
          <GuildAssetIcon name="shield" size={34} />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <header className="flex flex-wrap items-center gap-1.5">
          <span className="pcr-display truncate text-[13px] text-ink">
            <IsolatedLabel text={post.authorLabel} />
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
        <MarkdownLite
          text={post.contentMd}
          className="text-[13px] leading-relaxed text-ink"
          richContext={post.authorSeatId ? { projectId: post.projectId, seatId: post.authorSeatId } : { projectId: post.projectId }}
        />
        {undelivered.length > 0 ? (
          <p role="status" className="text-[12px] leading-snug text-rose-deep">
            {t("whiteboard.undelivered", { agents: new Intl.ListFormat(locale).format(undelivered) })}
          </p>
        ) : null}
        {post.mentionSeatIds.length > 0 ? (
          <ul aria-label={t("whiteboard.mentions")} className="flex flex-wrap gap-1">
            {post.mentionSeatIds.map((seatId) => (
              <li key={seatId} className="max-w-full">
                <GuildBadge size="sm" tone="sky" variant="outline" className="max-w-full">
                  <span className="min-w-0 truncate">@{seatsById.get(seatId)?.displayName ?? seatId}</span>
                </GuildBadge>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </li>
  );
}

export interface CommsFeedPaneProps {
  pod: ProjectPod;
  board: WhiteboardSnapshot | undefined;
}

export function CommsFeedPane({ pod, board }: CommsFeedPaneProps): ReactElement {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion();
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const nativeTeam = pod.collaborationMode === "native_team";
  const [filter, setFilter] = useState<ChannelFilter>(nativeTeam ? "native" : "all");
  const endRef = useRef<HTMLDivElement>(null);
  const seatsById = useMemo(() => new Map((seats ?? []).map((seat) => [seat.seatId, seat])), [seats]);
  const guildPosts = board?.guildPosts ?? [];
  const nativePosts = board?.nativeProjectionPosts ?? [];

  const posts = useMemo(() => {
    const pool = filter === "guild" ? guildPosts : filter === "native" ? nativePosts : [...guildPosts, ...nativePosts];
    return [...pool].sort((a, b) => a.seq - b.seq);
  }, [filter, guildPosts, nativePosts]);
  const lastId = posts.at(-1)?.postId;

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end", behavior: reducedMotion ? "auto" : "smooth" });
  }, [lastId, reducedMotion]);

  const filters: FilterPillItem<ChannelFilter>[] = [
    { id: "all", label: t("whiteboard.filter.all"), count: guildPosts.length + nativePosts.length },
    { id: "guild", label: `[${t("whiteboard.channel.guild")}]`, count: guildPosts.length, tone: "gold", shape: "hexagon" },
    { id: "native", label: t("whiteboard.filter.native"), count: nativePosts.length, tone: "lavender", shape: "pentagon" },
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
      <div className="pcr-scroll min-h-[10rem] flex-1 overflow-y-auto px-1">
        {posts.length === 0 ? (
          <p className="py-10 text-center text-[13px] text-ink-muted">{filter === "native" ? t("whiteboard.feedEmptyNative") : t("whiteboard.empty")}</p>
        ) : (
          <ol aria-label={t("whiteboard.pane.comms")} className="flex flex-col gap-2">
            {posts.map((post) => (
              <PostCard key={post.postId} post={post} author={post.authorSeatId ? (seatsById.get(post.authorSeatId) ?? null) : null} seatsById={seatsById} />
            ))}
          </ol>
        )}
        <div ref={endRef} aria-hidden="true" />
      </div>
      {nativeTeam ? null : <WhiteboardComposer projectId={pod.id} />}
    </div>
  );
}

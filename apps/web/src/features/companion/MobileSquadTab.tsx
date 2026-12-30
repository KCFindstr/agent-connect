/**
 * Touch-first squad: one line per agent (portrait + live halo, status, Approve when something waits, Chat)
 * that opens to its model, account limits, Stop / Wake / Profile and subagents. Lines sit in groups that fold;
 * the user picks how they are grouped and sorted. Controls follow `capabilities`; on a summary-only transport
 * the runtime state is shown as unknown instead of being guessed.
 */
import { AlarmClock, BellRing, ChevronDown, ChevronRight, FolderKanban, MessagesSquare, OctagonX, ScrollText, UserRound } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useMemo } from "react";

import { useI18n } from "../../i18n";
import { liveSeats, useChatUnreadStore, useGuildStore, useSeatApprovals, useUiStore } from "../../stores";
import { CharacterPortraitFrame, CountBubble, GuildButton, GuildPanel, GuildSelect, PodShapeGlyph, cx, seatVisualFamily } from "../../ui";
import { SeatModelButton } from "../agents";
import { canInterrupt } from "../inspector/seatStopTarget";
import { QuotaRows, useSeatQuota } from "../shared/AgentHoverCard";
import { IsolatedLabel } from "../shared/bidiSafe";
import { useFormatters } from "../shared/format";
import { useNow } from "../shared/useNow";
import { goToPocketTab } from "./pocketStore";
import { SQUAD_GROUPINGS, SQUAD_SORTS, arrangeSquad, squadStatusKey, useSquadViewStore, type SquadGroup, type SquadGrouping, type SquadSeat } from "./squadView";

function SeatDetails({ row: { seat, runtime } }: { row: SquadSeat }): ReactElement {
  const { t } = useI18n();
  const setSeatAwake = useGuildStore((state) => state.setSeatAwake);
  const interruptSeat = useGuildStore((state) => state.interruptSeat);
  const capabilities = useGuildStore((state) => state.capabilities);
  const quota = useSeatQuota(seat).filter((entry) => entry.percentText !== null);
  const asleep = runtime?.transport !== "connected" || runtime.derivedAnimation === "idle_sleeping";
  const subagents = runtime?.subagents ?? [];
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        <SeatModelButton seat={seat} className="max-w-full min-w-0" />
        <div className="ms-auto flex items-center gap-1.5">
          {canInterrupt(runtime, capabilities.interruptTurn, capabilities.runtimeDetail) ? (
            <GuildButton size="sm" variant="rose" leadingIcon={<OctagonX />} onClick={() => void interruptSeat(seat.seatId)}>
              {t("pocket.interrupt")}
            </GuildButton>
          ) : null}
          {capabilities.seatLifecycle && asleep ? (
            <GuildButton size="sm" variant="mint" leadingIcon={<AlarmClock />} onClick={() => void setSeatAwake(seat.seatId, true)}>
              {t("inspector.wake")}
            </GuildButton>
          ) : null}
          <GuildButton
            size="sm"
            variant="ghost"
            leadingIcon={<UserRound />}
            aria-label={t("inspector.openProfile", { name: seat.displayName })}
            onClick={() => useUiStore.getState().openInspector(seat.seatId, { childId: null, tab: "profile" })}
          >
            {t("inspector.tab.profile")}
          </GuildButton>
        </div>
      </div>
      {quota.length > 0 ? <QuotaRows rows={quota} className="text-[12px]" /> : null}
      {subagents.length > 0 ? (
        <ul aria-label={t("roster.subagentsOf", { name: seat.displayName })} className="flex flex-wrap gap-1.5">
          {subagents.map((child) => (
            <li key={child.childId}>
              <button
                type="button"
                onClick={() => goToPocketTab("chat", { kind: "child", seatId: seat.seatId, childId: child.childId })}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-pill border-2 border-lavender/60 bg-lavender/10 px-3 text-[12.5px] font-extrabold text-ink"
              >
                {child.nickname}
                <span className="font-bold text-ink-muted">· {child.roleLabel}</span>
                {child.pendingApprovalCount > 0 ? <span className="pcr-count-bubble">{child.pendingApprovalCount}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function SeatRow({ row, grouping }: { row: SquadSeat; grouping: SquadGrouping }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const detailsId = useId();
  const { seat, pod, runtime, status, at } = row;
  const open = useSquadViewStore((state) => state.openSeats.includes(seat.seatId));
  const approvals = useSeatApprovals(seat.seatId, null).length;
  const unread = useChatUnreadStore((state) => state.unreadBySeat[seat.seatId] ?? 0);
  // The heading of the group already says one of the two.
  const about = [
    grouping === "status" ? null : t(squadStatusKey(status)),
    at === null ? null : relative(at),
    grouping === "project" ? t(`seat.role.${seat.seatRole}`) : pod.name,
  ].filter((part) => part !== null);
  return (
    <li className="pcr-pocket-seat-card flex flex-col gap-2 px-2.5 py-1.5">
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? detailsId : undefined}
          onClick={() => useSquadViewStore.getState().toggleSeat(seat.seatId)}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-xl text-start focus-visible:outline-2 focus-visible:outline-sky"
        >
          <CharacterPortraitFrame
            as="span"
            family={seatVisualFamily(seat)}
            name={seat.displayName}
            seatRole={seat.seatRole}
            harness={seat.harness}
            animationState={runtime?.derivedAnimation ?? null}
            size="xs"
          />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="pcr-display truncate text-[14px] leading-snug text-ink">
              <IsolatedLabel text={seat.displayName} />
            </span>
            <span className="truncate text-[11.5px] leading-snug text-ink-soft">{about.join(" · ")}</span>
          </span>
          <ChevronDown size={16} aria-hidden="true" className={cx("flex-none text-ink-muted transition-transform", open && "rotate-180")} />
        </button>
        {approvals > 0 ? (
          <GuildButton
            iconOnly
            variant="rose"
            aria-label={t("pocket.approveCount", { count: approvals })}
            onClick={() => goToPocketTab("approvals")}
            className="relative overflow-visible"
          >
            <BellRing />
            <CountBubble count={approvals} className="absolute -top-1.5 -right-1" />
          </GuildButton>
        ) : null}
        <GuildButton
          iconOnly
          variant="sky"
          aria-label={`${t("pocket.chat")}: ${seat.displayName}${unread > 0 ? ` · ${t("notices.new_message.unread", { count: unread })}` : ""}`}
          onClick={() => goToPocketTab("chat", { kind: "seat", seatId: seat.seatId })}
          className="relative overflow-visible"
        >
          <MessagesSquare />
          {unread > 0 ? <CountBubble count={unread} className="absolute -top-1.5 -right-1" /> : null}
        </GuildButton>
      </div>
      {open ? (
        <div id={detailsId} className="flex flex-col gap-2 pt-0.5 pb-1">
          <SeatDetails row={row} />
        </div>
      ) : null}
    </li>
  );
}

function SeatRows({ seats, grouping }: { seats: readonly SquadSeat[]; grouping: SquadGrouping }): ReactElement {
  return (
    <ul className="flex flex-col gap-1.5">
      {seats.map((row) => (
        <SeatRow key={row.seat.seatId} row={row} grouping={grouping} />
      ))}
    </ul>
  );
}

function GroupPanel({ group, grouping }: { group: SquadGroup; grouping: SquadGrouping }): ReactElement {
  const { t } = useI18n();
  const bodyId = useId();
  const folded = useSquadViewStore((state) => state.folded.includes(group.key));
  const openWhiteboard = useUiStore((state) => state.openWhiteboard);
  const openProjectShowcase = useUiStore((state) => state.openProjectShowcase);
  const { pod, status, seats } = group;
  return (
    <GuildPanel
      variant="vellum"
      padding="none"
      flourishes={false}
      className={cx(folded && "pcr-panel--folded")}
      title={
        <button
          type="button"
          aria-expanded={!folded}
          aria-controls={bodyId}
          onClick={() => useSquadViewStore.getState().toggleGroup(group.key)}
          className="flex min-h-9 min-w-0 flex-1 items-center gap-1.5 text-start"
        >
          <ChevronRight size={16} aria-hidden="true" className={cx("flex-none transition-transform rtl:-scale-x-100", !folded && "rotate-90")} />
          {pod ? <PodShapeGlyph pod={pod} size={20} showName /> : null}
          {status ? <span className="truncate text-[13px]">{t(squadStatusKey(status))}</span> : null}
          <span className="pcr-tabular flex-none text-[12px] opacity-75">{seats.length}</span>
        </button>
      }
      headingLevel={2}
      headerActions={
        pod ? (
          <>
            <GuildButton size="sm" variant="ghost" iconOnly aria-label={`${t("hud.whiteboard")}: ${pod.name}`} onClick={() => openWhiteboard(pod.id)}>
              <ScrollText />
            </GuildButton>
            <GuildButton size="sm" variant="ghost" iconOnly aria-label={`${t("roster.projectTalk")}: ${pod.name}`} onClick={() => goToPocketTab("chat", { kind: "pod", projectId: pod.id })}>
              <MessagesSquare />
            </GuildButton>
            <GuildButton size="sm" variant="gold" iconOnly aria-label={`${t("hud.projects")}: ${pod.name}`} onClick={() => openProjectShowcase(pod.id)}>
              <FolderKanban />
            </GuildButton>
          </>
        ) : undefined
      }
    >
      <div id={bodyId} hidden={folded} className="p-2">
        {folded ? null : seats.length === 0 ? <p className="px-1 text-[12.5px] text-ink-muted">{t("campus.emptyPod")}</p> : <SeatRows seats={seats} grouping={grouping} />}
      </div>
    </GuildPanel>
  );
}

export function MobileSquadTab(): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const runtimeDetail = useGuildStore((state) => state.capabilities.runtimeDetail);
  const grouping = useSquadViewStore((state) => state.grouping);
  const sort = useSquadViewStore((state) => state.sort);
  const setView = useSquadViewStore((state) => state.setView);
  const pods = useMemo(() => (snapshot?.projects ?? []).filter((pod) => pod.orphanedAt === null), [snapshot]);
  const groups = useMemo(
    () => arrangeSquad(pods, liveSeats(snapshot), snapshot?.runtimes ?? [], runtimeDetail, grouping, sort),
    [pods, snapshot, runtimeDetail, grouping, sort],
  );
  // Keeps "3m ago" true while nothing else changes.
  useNow(60_000);
  if (pods.length === 0) return <p className="py-12 text-center text-[13px] text-ink-muted">{t("campus.noPods")}</p>;
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-2 gap-2">
        <GuildSelect
          size="sm"
          aria-label={t("pocket.group")}
          value={grouping}
          options={SQUAD_GROUPINGS.map((value) => ({ value, label: t(`pocket.group.${value}`) }))}
          onChange={(value) => setView({ grouping: value })}
        />
        <GuildSelect
          size="sm"
          aria-label={t("pocket.sort")}
          value={sort}
          options={SQUAD_SORTS.map((value) => ({ value, label: t(`pocket.sort.${value}`) }))}
          onChange={(value) => setView({ sort: value })}
        />
      </div>
      {grouping === "none"
        ? groups.map((group) => <SeatRows key={group.key} seats={group.seats} grouping={grouping} />)
        : groups.map((group) => <GroupPanel key={group.key} group={group} grouping={grouping} />)}
    </div>
  );
}

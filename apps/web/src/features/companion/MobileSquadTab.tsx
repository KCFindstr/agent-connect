/**
 * Touch-first squad: Pod cards (with a Project Showcase shortcut) → seat cards (portrait + live halo that
 * opens the profile, model, account limits, Approve / Chat / Wake / Interrupt) → subagent chips. Controls follow `capabilities`; on a
 * summary-only transport the runtime state is shown as unknown instead of being guessed. Disabled
 * seat actions share one theme-crafted `pcr-btn--soft-disabled` treatment (legible, flat, clearly off).
 */
import type { ProjectPod, SeatInstance } from "@acr/shared-types";
import { AlarmClock, BellRing, ChevronRight, FolderKanban, MessagesSquare, OctagonX, ScrollText } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { findRuntime, liveSeats, useChatUnreadStore, useGuildStore, useSeatApprovals, useUiStore } from "../../stores";
import { CharacterPortraitFrame, CollaborationModeChip, CountBubble, GuildButton, GuildPanel, PodShapeGlyph, seatVisualFamily } from "../../ui";
import { IsolatedLabel } from "../shared/bidiSafe";
import { SeatModelButton } from "../agents";
import { canInterrupt } from "../inspector/useSeatControls";
import { QuotaRows, useSeatQuota } from "../shared/AgentHoverCard";
import { goToPocketTab } from "./pocketStore";

function SeatCard({ seat }: { seat: SeatInstance }): ReactElement {
  const { t } = useI18n();
  const runtime = useGuildStore((state) => findRuntime(state.snapshot, seat.seatId));
  const setSeatAwake = useGuildStore((state) => state.setSeatAwake);
  const interruptSeat = useGuildStore((state) => state.interruptSeat);
  const capabilities = useGuildStore((state) => state.capabilities);
  const approvals = useSeatApprovals(seat.seatId, null);
  const quota = useSeatQuota(seat).filter((entry) => entry.percentText !== null);
  const seatUnread = useChatUnreadStore((state) => state.unreadBySeat[seat.seatId] ?? 0);
  const known = capabilities.runtimeDetail === "full";
  const asleep = runtime?.transport !== "connected" || runtime.derivedAnimation === "idle_sleeping";
  const state = runtime?.derivedAnimation ?? "idle_sleeping";
  const statusLabel = seat.userPaused
    ? t("seat.paused")
    : known || state === "awaiting_approval" || state === "running_turn"
      ? t(`campus.state.${state}`)
      : t("pocket.runtimeUnknown");

  return (
    <li className="pcr-pocket-seat-card flex flex-col gap-2 p-3">
      <button
        type="button"
        aria-label={t("inspector.openProfile", { name: seat.displayName })}
        onClick={() => useUiStore.getState().openInspector(seat.seatId, { childId: null, tab: "profile" })}
        className="flex items-center gap-3 rounded-xl text-start focus-visible:outline-2 focus-visible:outline-sky"
      >
        <CharacterPortraitFrame
          as="span"
          family={seatVisualFamily(seat)}
          name={seat.displayName}
          seatRole={seat.seatRole}
          harness={seat.harness}
          animationState={runtime?.derivedAnimation ?? null}
          unreadCount={seatUnread}
          size="sm"
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="pcr-display truncate text-[15px] text-ink">
            <IsolatedLabel text={seat.displayName} />
          </span>
          <span className="truncate text-[12px] text-ink-soft">
            <span className="font-bold">{statusLabel}</span> · {t(`seat.role.${seat.seatRole}`)}
          </span>
        </span>
        <ChevronRight size={18} aria-hidden="true" className="flex-none text-ink-muted rtl:-scale-x-100" />
      </button>
      <SeatModelButton seat={seat} className="max-w-full self-start" />
      {quota.length > 0 ? <QuotaRows rows={quota} className="text-[12px]" /> : null}
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
        <GuildButton
          size="md"
          variant={approvals.length > 0 ? "rose" : "ghost"}
          leadingIcon={<BellRing />}
          disabled={approvals.length === 0}
          aria-label={approvals.length > 0 ? t("pocket.approveCount", { count: approvals.length }) : t("pocket.approve")}
          onClick={() => goToPocketTab("approvals")}
          className="pcr-btn--soft-disabled relative overflow-visible"
        >
          {t("pocket.approve")}
          {approvals.length > 0 ? <CountBubble count={approvals.length} className="absolute -top-1.5 -right-1" /> : null}
        </GuildButton>
        <GuildButton
          size="md"
          variant="sky"
          leadingIcon={<MessagesSquare />}
          onClick={() => goToPocketTab("chat", { kind: "seat", seatId: seat.seatId })}
          className="pcr-btn--soft-disabled relative overflow-visible"
        >
          {t("pocket.chat")}
          {seatUnread > 0 ? <CountBubble count={seatUnread} className="absolute -top-1.5 -right-1" /> : null}
        </GuildButton>
        <GuildButton
          size="md"
          variant="mint"
          leadingIcon={<AlarmClock />}
          disabled={!capabilities.seatLifecycle || !asleep}
          title={capabilities.seatLifecycle ? undefined : t("inspector.controls.unsupported")}
          onClick={() => void setSeatAwake(seat.seatId, true)}
          className="pcr-btn--soft-disabled"
        >
          {t("inspector.wake")}
        </GuildButton>
        <GuildButton
          size="md"
          variant="rose"
          leadingIcon={<OctagonX />}
          disabled={!canInterrupt(runtime, capabilities.interruptTurn, capabilities.runtimeDetail)}
          title={capabilities.interruptTurn ? undefined : t("inspector.controls.unsupported")}
          onClick={() => void interruptSeat(seat.seatId)}
          className="pcr-btn--soft-disabled"
        >
          {t("pocket.interrupt")}
        </GuildButton>
      </div>
      {(runtime?.subagents.length ?? 0) > 0 ? (
        <ul aria-label={t("roster.subagentsOf", { name: seat.displayName })} className="flex flex-wrap gap-1.5">
          {runtime?.subagents.map((child) => (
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
    </li>
  );
}

function PodCard({ pod, seats }: { pod: ProjectPod; seats: readonly SeatInstance[] }): ReactElement {
  const { t } = useI18n();
  const openWhiteboard = useUiStore((state) => state.openWhiteboard);
  const openProjectShowcase = useUiStore((state) => state.openProjectShowcase);
  return (
    <GuildPanel
      variant="vellum"
      padding="sm"
      flourishes={false}
      title={<PodShapeGlyph pod={pod} size={20} showName />}
      headingLevel={2}
      headerActions={
        <>
          <CollaborationModeChip mode={pod.collaborationMode} size="sm" />
          <GuildButton size="sm" variant="gold" iconOnly aria-label={`${t("hud.projects")}: ${pod.name}`} onClick={() => openProjectShowcase(pod.id)}>
            <FolderKanban />
          </GuildButton>
        </>
      }
      bodyClassName="flex flex-col gap-2"
    >
      <div className="grid grid-cols-2 gap-1.5">
        <GuildButton size="sm" variant="ghost" leadingIcon={<ScrollText />} onClick={() => openWhiteboard(pod.id)}>
          {t("hud.whiteboard")}
        </GuildButton>
        <GuildButton size="sm" variant="ghost" leadingIcon={<MessagesSquare />} onClick={() => goToPocketTab("chat", { kind: "pod", projectId: pod.id })}>
          {t("roster.projectTalk")}
        </GuildButton>
      </div>
      {seats.length === 0 ? (
        <p className="text-[12.5px] text-ink-muted">{t("campus.emptyPod")}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {seats.map((seat) => (
            <SeatCard key={seat.seatId} seat={seat} />
          ))}
        </ul>
      )}
    </GuildPanel>
  );
}

export function MobileSquadTab(): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const seats = useMemo(() => liveSeats(snapshot), [snapshot]);
  const pods = useMemo(() => (snapshot?.projects ?? []).filter((pod) => pod.orphanedAt === null), [snapshot]);
  if (pods.length === 0) return <p className="py-12 text-center text-[13px] text-ink-muted">{t("campus.noPods")}</p>;
  return (
    <div className="flex flex-col gap-3">
      {pods.map((pod) => (
        <PodCard key={pod.id} pod={pod} seats={seats.filter((seat) => seat.projectId === pod.id).sort((a, b) => Number(b.seatRole === "lead") - Number(a.seatRole === "lead"))} />
      ))}
    </div>
  );
}

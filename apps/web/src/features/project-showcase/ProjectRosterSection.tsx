/**
 * Every live seat of the selected project: portrait, name, model, role, live state, and pending
 * approvals. Picking one hands off to the navigator (campus: Inspector + camera focus; Pocket: chat).
 */
import type { ProjectPod, SeatInstance } from "@acr/shared-types";
import { BellRing, ChevronRight, UserPlus, Users } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { findRuntime, seatsInPod, useGuildStore, useSeatApprovals } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, GuildButton, cx } from "../../ui";
import { AddAgentModal, useSeatModelLabel } from "../agents";
import { IsolatedLabel } from "../shared/bidiSafe";
import { SEAT_LIVE_STATE_DOT, SEAT_LIVE_STATE_LABEL, SEAT_LIVE_STATE_TONE, seatLiveState } from "../shared/seatLiveState";
import { ShowcaseSection } from "./ShowcaseSection";

function RosterRow({ seat, onOpen }: { seat: SeatInstance; onOpen: () => void }): ReactElement {
  const { t } = useI18n();
  const runtime = useGuildStore((state) => findRuntime(state.snapshot, seat.seatId));
  const fullDetail = useGuildStore((state) => state.capabilities.runtimeDetail === "full");
  const approvals = useSeatApprovals(seat.seatId, null);
  const modelLabel = useSeatModelLabel(seat);
  const state = seatLiveState(seat, runtime, null, fullDetail);

  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-label={t("showcase.roster.open", { name: seat.displayName })}
        className="group flex w-full items-center gap-3 rounded-2xl border-2 border-gold/50 bg-parchment-elevated px-2.5 py-2 text-start transition-colors hover:border-gold hover:bg-vellum focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
      >
        <CharacterPortraitFrame
          family={seat.canonicalModelFamily}
          name={seat.displayName}
          seatRole={seat.seatRole}
          roleMonogram={seat.roleMonogram}
          animationState={runtime?.derivedAnimation ?? null}
          size={44}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="pcr-display min-w-0 truncate text-[14px] text-ink">
              <IsolatedLabel text={seat.displayName} />
            </span>
            <GuildBadge size="sm" tone={seat.seatRole === "lead" ? "gold" : "sky"} variant="outline">
              {t(`seat.role.${seat.seatRole}`)}
            </GuildBadge>
          </span>
          <span className="truncate text-[11.5px] text-ink-muted">{modelLabel}</span>
        </span>
        <span className="flex flex-none flex-col items-end gap-1">
          <GuildBadge size="sm" tone={SEAT_LIVE_STATE_TONE[state]} icon={<span className={cx("block size-2 rounded-full", SEAT_LIVE_STATE_DOT[state])} />}>
            {t(SEAT_LIVE_STATE_LABEL[state])}
          </GuildBadge>
          {approvals.length > 0 ? (
            <GuildBadge size="sm" tone="rose" variant="solid" icon={<BellRing size={11} strokeWidth={2.8} />}>
              {t("hud.pendingApprovals", { count: approvals.length })}
            </GuildBadge>
          ) : null}
        </span>
        <ChevronRight size={16} aria-hidden="true" className="flex-none text-ink-muted transition-transform group-hover:translate-x-0.5 rtl:rotate-180" />
      </button>
    </li>
  );
}

export function ProjectRosterSection({ pod, onOpenSeat }: { pod: ProjectPod; onOpenSeat: (seat: SeatInstance) => void }): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const seats = useMemo(
    () => seatsInPod(snapshot, pod.id).sort((a, b) => Number(b.seatRole === "lead") - Number(a.seatRole === "lead")),
    [snapshot, pod.id],
  );

  const manageable = useGuildStore((state) => state.capabilities.seatLifecycle && state.transportMode !== "companion");
  const [adding, setAdding] = useState(false);

  return (
    <ShowcaseSection
      title={t("showcase.roster.title")}
      icon={<Users size={16} />}
      actions={
        manageable ? (
          <GuildButton size="xs" variant="sky" leadingIcon={<UserPlus />} onClick={() => setAdding(true)}>
            {t("agents.add")}
          </GuildButton>
        ) : undefined
      }
    >
      {seats.length === 0 ? (
        <p className="py-3 text-center text-[12.5px] text-ink-muted">{t("showcase.roster.empty")}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {seats.map((seat) => (
            <RosterRow key={seat.seatId} seat={seat} onOpen={() => onOpenSeat(seat)} />
          ))}
        </ul>
      )}
      <AddAgentModal open={adding} onClose={() => setAdding(false)} pod={pod} />
    </ShowcaseSection>
  );
}

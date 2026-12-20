/** Cross-pod drop confirmation: Move via Summary Fork, or Keep Active & Summon a New Seat. */
import type { ObjectId, SeatRuntimeSnapshot } from "@acr/shared-types";
import { ArrowRight, GitFork, UserPlus } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import type { SeatRelocationStrategy } from "../../services";
import { findPod, findRuntime, findSeat, isSeatActive, useGuildStore, useUiStore } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildModal, PodShapeGlyph, cx, seatVisualFamily } from "../../ui";

/** True when the seat is running a turn or waiting on an approval, so Summary Fork would conflict. */
export function isSeatBusyForFork(runtime: SeatRuntimeSnapshot | null): boolean {
  if (!runtime) return false;
  return (
    runtime.activeOperation !== null ||
    runtime.derivedAnimation === "running_turn" ||
    runtime.derivedAnimation === "awaiting_approval" ||
    runtime.pendingApprovals.some((approval) => approval.state === "pending")
  );
}

interface OptionProps {
  icon: LucideIcon;
  title: string;
  description: string;
  note?: string | null;
  disabled?: boolean;
  busy: boolean;
  onChoose: () => void;
}

function MoveOption({ icon: Icon, title, description, note, disabled = false, busy, onChoose }: OptionProps): ReactElement {
  return (
    <button
      type="button"
      disabled={disabled || busy}
      onClick={onChoose}
      className={cx(
        "flex items-start gap-3 rounded-2xl border-2 bg-parchment-elevated px-3 py-3 text-left transition-transform",
        disabled ? "cursor-not-allowed border-gold/30 opacity-60" : "border-gold/60 hover:-translate-y-0.5 hover:border-sky focus-visible:border-sky",
      )}
    >
      <span className="grid size-10 flex-none place-items-center rounded-full bg-sky/15 text-sky-deep">
        <Icon size={20} aria-hidden="true" />
      </span>
      <span className="min-w-0">
        <span className="pcr-display block text-[14px] text-ink">{title}</span>
        <span className="block text-[12.5px] leading-snug text-ink-soft">{description}</span>
        {note ? <span className="mt-1 block text-[12px] font-bold text-rose-deep">{note}</span> : null}
      </span>
    </button>
  );
}

export function SeatMoveConfirmModal(): ReactElement {
  const { t } = useI18n();
  const request = useUiStore((state) => state.seatMoveRequest);
  const requestSeatMove = useUiStore((state) => state.requestSeatMove);
  const cancelSeatMove = useUiStore((state) => state.cancelSeatMove);
  const snapshot = useGuildStore((state) => state.snapshot);
  const relocateSeat = useGuildStore((state) => state.relocateSeat);
  const [busy, setBusy] = useState<SeatRelocationStrategy | null>(null);
  const seat = findSeat(snapshot, request?.seatId ?? null);
  const fromPod = findPod(snapshot, seat?.projectId ?? null);
  const toPod = findPod(snapshot, request?.targetProjectId ?? null);
  const targetObjectId: ObjectId | null = request?.targetObjectId ?? null;
  const targetStation = targetObjectId !== null ? snapshot?.objects.find((candidate) => candidate.id === targetObjectId) ?? null : null;
  const targetWrongPod = Boolean(request && targetObjectId !== null && targetStation && targetStation.projectId !== request.targetProjectId);
  const targetOccupant =
    request && seat && targetObjectId !== null
      ? snapshot?.seats.find(
          (candidate) =>
            candidate.seatObjectId === targetObjectId &&
            candidate.seatId !== seat.seatId &&
            candidate.lifecycleState !== "retired",
        ) ?? null
      : null;
  const targetUnavailable = !toPod || (targetObjectId !== null && (!targetStation || targetWrongPod || targetOccupant !== null));
  const runtime = findRuntime(snapshot, seat?.seatId ?? null);
  const active = seat ? isSeatActive(seat, runtime) : false;
  const seatBusy = isSeatBusyForFork(runtime);
  const forkUnavailable = targetUnavailable || seatBusy;
  const close = (): void => {
    if (busy !== null) return;
    cancelSeatMove();
  };

  const choose = async (strategy: SeatRelocationStrategy): Promise<void> => {
    if (!request || busy !== null || targetUnavailable) return;
    if (strategy === "summary_fork" && seatBusy) return;
    const origin = request;
    setBusy(strategy);
    const ok = await relocateSeat({
      seatId: origin.seatId,
      targetProjectId: origin.targetProjectId,
      targetObjectId: origin.targetObjectId ?? null,
      strategy,
    });
    setBusy(null);
    // Only dismiss if this exact request is still active (never race a newer confirmation dialog).
    if (ok && useUiStore.getState().seatMoveRequest === origin) {
      requestSeatMove(null);
    }
  };

  const targetNote = targetOccupant ? t("dragGuard.occupied", { name: targetOccupant.displayName }) : null;
  const forkNote = targetNote ?? (seatBusy ? t("dragGuard.fork.busy") : null);

  return (
    <GuildModal open={request !== null} onClose={close} size="md" title={t("dragGuard.title")} subtitle={t("dragGuard.subtitle")} tone="sky">
      {seat && fromPod && toPod ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-3 rounded-2xl border-2 border-gold/50 bg-vellum/60 px-3 py-2">
            <CharacterPortraitFrame family={seatVisualFamily(seat)} name={seat.displayName} seatRole={seat.seatRole} animationState={runtime?.derivedAnimation ?? null} size={48} />
            <div className="min-w-0 flex-1">
              <p className="pcr-display flex flex-wrap items-center gap-1.5 text-[15px] text-ink">
                {seat.displayName}
                <GuildBadge size="sm" tone={active ? "mint" : "lavender"}>{active ? t("dragGuard.active") : t("dragGuard.idle")}</GuildBadge>
              </p>
              <p className="flex flex-wrap items-center gap-1.5 text-[12.5px] text-ink-soft">
                <PodShapeGlyph pod={fromPod} size={16} showName />
                <ArrowRight size={14} aria-label={t("dragGuard.to")} />
                <PodShapeGlyph pod={toPod} size={16} showName />
              </p>
            </div>
          </div>
          <MoveOption
            icon={GitFork}
            title={t("dragGuard.fork.title")}
            description={t("dragGuard.fork.description", { from: fromPod.name, to: toPod.name })}
            note={forkNote}
            disabled={forkUnavailable}
            busy={busy !== null}
            onChoose={() => void choose("summary_fork")}
          />
          <MoveOption
            icon={UserPlus}
            title={t("dragGuard.summon.title")}
            description={t("dragGuard.summon.description", { name: seat.displayName, from: fromPod.name, to: toPod.name })}
            note={targetNote}
            disabled={targetUnavailable}
            busy={busy !== null}
            onChoose={() => void choose("summon_new")}
          />
          <GuildButton variant="ghost" disabled={busy !== null} onClick={close} className="self-end">
            {t("common.cancel")}
          </GuildButton>
        </div>
      ) : null}
    </GuildModal>
  );
}

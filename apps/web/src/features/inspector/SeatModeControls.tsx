/**
 * Approval-mode switcher (with an explicit Full Control confirmation banner), world-autonomy
 * selector, and Sleep / Wake / Interrupt / Pause seat controls.
 *
 * Every control reflects `capabilities` (P0-07): nothing is clickable that the transport cannot do.
 * On a remote Companion the approval-mode switcher mirrors the daemon's transition matrix (P0-08):
 * tightening is always allowed; `read_and_stop_only` forbids every escalation, and
 * `low_and_medium_only` forbids escalating to Full Control. An unknown policy fails closed.
 */
import type { ApprovalMode, AutonomyMode, SeatInstance, SeatRuntimeSnapshot } from "@agc/shared-types";
import { Moon, OctagonX, Pause, Play, Sun } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useState } from "react";

import { useI18n } from "../../i18n";
import { remoteApprovalModeBlock } from "../../services";
import { useGuildStore } from "../../stores";
import { APPROVAL_MODE_VISUALS, GuildButton, GuildSelect, ShapeGlyph, cx, toneClass } from "../../ui";

const APPROVAL_MODES: readonly ApprovalMode[] = ["manual", "auto_workspace", "full_control"];
const AUTONOMY_MODES: readonly AutonomyMode[] = ["living", "work_focused", "silent"];

export interface SeatModeControlsProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
}

export function ApprovalModeSwitcher({ seat }: { seat: SeatInstance }): ReactElement {
  const { t } = useI18n();
  const setSeatApprovalMode = useGuildStore((state) => state.setSeatApprovalMode);
  const remote = useGuildStore((state) => state.transportMode === "companion");
  // Only the daemon-reported policy counts remotely; unknown fails closed as Read & Stop.
  const policy = useGuildStore((state) => state.settings?.remoteApprovalPolicy ?? null);
  const [confirming, setConfirming] = useState(false);
  const titleId = useId();
  const blockFor = (mode: ApprovalMode) => (remote ? remoteApprovalModeBlock(policy, seat.approvalMode, mode) : null);

  const choose = (mode: ApprovalMode): void => {
    if (mode === seat.approvalMode || blockFor(mode) !== null) return;
    if (mode === "full_control") {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    void setSeatApprovalMode(seat.seatId, mode);
  };

  return (
    <div className="flex flex-col gap-2">
      <div role="radiogroup" aria-label={t("approvalMode.label")} className="flex flex-wrap gap-1.5">
        {APPROVAL_MODES.map((mode) => {
          const visual = APPROVAL_MODE_VISUALS[mode];
          const selected = seat.approvalMode === mode;
          const block = blockFor(mode);
          return (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-disabled={block !== null}
              disabled={block !== null}
              title={block === null ? t(visual.descriptionKey) : t(block === "read_and_stop_only" ? "approvalMode.blocked.readAndStop" : "approvalMode.blocked.fullControl")}
              onClick={() => choose(mode)}
              className={cx(
                "pcr-badge",
                toneClass(visual.tone),
                selected ? "pcr-badge--solid pcr-text-outline" : "pcr-badge--outline",
                mode === "full_control" && selected && "pcr-chip-hazard",
                block !== null && "cursor-not-allowed opacity-50",
              )}
            >
              <ShapeGlyph shape={visual.shape} size={12} />
              {t(visual.labelKey)}
            </button>
          );
        })}
      </div>
      {remote && APPROVAL_MODES.some((mode) => blockFor(mode) !== null) ? (
        <p className="text-[11.5px] leading-snug text-ink-muted">{t("approvalMode.remoteBlocked")}</p>
      ) : null}
      {confirming ? (
        <div role="alertdialog" aria-labelledby={titleId} className={cx("rounded-2xl border-2 border-rose bg-rose/10 p-3", toneClass("rose"))}>
          <p id={titleId} className="pcr-display text-[14px] text-rose-deep">
            {t("inspector.fullControl.title")}
          </p>
          <p className="mt-1 text-[12.5px] leading-snug text-ink-soft">{t("inspector.fullControl.body", { name: seat.displayName })}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <GuildButton
              size="sm"
              variant="rose"
              onClick={() => {
                setConfirming(false);
                if (blockFor("full_control") === null) void setSeatApprovalMode(seat.seatId, "full_control");
              }}
            >
              {t("inspector.fullControl.confirm")}
            </GuildButton>
            <GuildButton size="sm" variant="ghost" onClick={() => setConfirming(false)}>
              {t("common.cancel")}
            </GuildButton>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Interrupt is offered whenever the transport supports it and a turn may be running. */
export function canInterrupt(runtime: SeatRuntimeSnapshot | null, interruptTurn: boolean, runtimeDetail: "full" | "summary"): boolean {
  if (!interruptTurn) return false;
  // A summary runtime cannot see the active operation: let the daemon decide (`interrupted: false`).
  return runtimeDetail === "summary" || runtime?.activeOperation != null;
}

export function SeatModeControls({ seat, runtime }: SeatModeControlsProps): ReactElement {
  const { t } = useI18n();
  const setSeatAutonomyMode = useGuildStore((state) => state.setSeatAutonomyMode);
  const toggleSeatPause = useGuildStore((state) => state.toggleSeatPause);
  const setSeatAwake = useGuildStore((state) => state.setSeatAwake);
  const interruptSeat = useGuildStore((state) => state.interruptSeat);
  const capabilities = useGuildStore((state) => state.capabilities);
  const lifecycle = capabilities.seatLifecycle;
  const awake = runtime?.transport === "connected" || runtime?.transport === "starting";
  const autonomyOptions = AUTONOMY_MODES.map((mode) => ({ value: mode, label: t(`autonomyMode.${mode}`) }));
  const unsupported = t("inspector.controls.unsupported");

  return (
    <div className="flex flex-col gap-2.5">
      <ApprovalModeSwitcher seat={seat} />
      <GuildSelect
        size="sm"
        label={t("autonomyMode.label")}
        description={lifecycle ? t(`autonomyMode.${seat.autonomyMode}.description`) : unsupported}
        value={seat.autonomyMode}
        options={autonomyOptions}
        disabled={!lifecycle}
        onChange={(mode) => void setSeatAutonomyMode(seat.seatId, mode)}
      />
      <div role="group" aria-label={t("inspector.controls")} className="flex flex-wrap gap-1.5">
        <GuildButton
          size="xs"
          variant="wood"
          leadingIcon={awake ? <Moon /> : <Sun />}
          disabled={!lifecycle}
          title={lifecycle ? undefined : unsupported}
          onClick={() => void setSeatAwake(seat.seatId, !awake)}
        >
          {awake ? t("inspector.sleep") : t("inspector.wake")}
        </GuildButton>
        <GuildButton
          size="xs"
          variant="ghost"
          leadingIcon={seat.userPaused ? <Play /> : <Pause />}
          disabled={!lifecycle}
          title={lifecycle ? undefined : unsupported}
          onClick={() => void toggleSeatPause(seat.seatId)}
        >
          {seat.userPaused ? t("inspector.resume") : t("inspector.pause")}
        </GuildButton>
        <GuildButton
          size="xs"
          variant="rose"
          leadingIcon={<OctagonX />}
          disabled={!canInterrupt(runtime, capabilities.interruptTurn, capabilities.runtimeDetail)}
          title={capabilities.interruptTurn ? undefined : unsupported}
          onClick={() => void interruptSeat(seat.seatId)}
        >
          {t("inspector.interrupt")}
        </GuildButton>
      </div>
    </div>
  );
}

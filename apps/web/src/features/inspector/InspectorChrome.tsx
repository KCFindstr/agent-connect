/**
 * Persistent 1-row Inspector chrome rendered in the drawer header: name, concise model / role chip,
 * live state dot, and quick Back-to-Lead / Pause / Interrupt actions. The seat controls honour
 * `capabilities` exactly like the Profile tab (`useSeatControls`).
 */
import type { SeatInstance, SeatRuntimeSnapshot, SubagentSummary } from "@acr/shared-types";
import { ArrowLeft, OctagonX, Pause, Play } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { GuildBadge, GuildButton, cx } from "../../ui";
import { SEAT_LIVE_STATE_DOT, SEAT_LIVE_STATE_LABEL, seatLiveState } from "../shared/seatLiveState";
import { useSeatControls } from "./useSeatControls";

export interface InspectorChromeProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  child: SubagentSummary | null;
}

export function InspectorChromeTitle({ seat, runtime, child }: InspectorChromeProps): ReactElement {
  const { t } = useI18n();
  const fullDetail = useGuildStore((state) => state.capabilities.runtimeDetail === "full");
  const state = seatLiveState(seat, runtime, child, fullDetail);
  const stateLabel = t(SEAT_LIVE_STATE_LABEL[state]);
  const chipTitle = child ? t("inspector.childOf", { name: seat.displayName }) : `${t(`seat.role.${seat.seatRole}`)} · ${t(`harness.${seat.harness}`)}`;

  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="min-w-0 truncate leading-tight">{child ? child.nickname : seat.displayName}</span>
      <span
        role="img"
        aria-label={stateLabel}
        title={stateLabel}
        className={cx("size-2 flex-none rounded-full ring-[1.5px] ring-parchment-elevated/85", SEAT_LIVE_STATE_DOT[state])}
      />
      <GuildBadge
        size="sm"
        tone={child ? "lavender" : seat.seatRole === "lead" ? "gold" : "sky"}
        title={chipTitle}
        className="min-w-0 max-w-[10rem] shrink"
      >
        <span className={cx("min-w-0 truncate", !child && "font-mono")}>{child ? child.roleLabel : seat.modelSlug}</span>
      </GuildBadge>
    </span>
  );
}

export function InspectorQuickActions({ seat, runtime, child }: InspectorChromeProps): ReactElement {
  const { t } = useI18n();
  const selectChild = useUiStore((state) => state.selectChild);
  const controls = useSeatControls(seat, runtime);
  const unsupported = t("inspector.controls.unsupported");
  const pauseLabel = seat.userPaused ? t("inspector.resume") : t("inspector.pause");
  const backLabel = t("inspector.backToLead", { name: seat.displayName });

  return (
    <div role="group" aria-label={t("inspector.controls")} className="flex items-center gap-1">
      {child ? (
        <GuildButton size="xs" variant="ghost" leadingIcon={<ArrowLeft />} aria-label={backLabel} title={backLabel} onClick={() => selectChild(null)} className="max-w-[7.5rem]">
          <span className="min-w-0 truncate">{seat.displayName}</span>
        </GuildButton>
      ) : null}
      <GuildButton
        size="xs"
        variant="ghost"
        iconOnly
        aria-label={pauseLabel}
        title={controls.lifecycle ? pauseLabel : unsupported}
        disabled={!controls.lifecycle}
        onClick={controls.togglePause}
      >
        {seat.userPaused ? <Play /> : <Pause />}
      </GuildButton>
      <GuildButton
        size="xs"
        variant="rose"
        iconOnly
        aria-label={t("inspector.interrupt")}
        title={controls.interruptSupported ? t("inspector.interrupt") : unsupported}
        disabled={!controls.interruptible}
        onClick={controls.interrupt}
      >
        <OctagonX />
      </GuildButton>
    </div>
  );
}

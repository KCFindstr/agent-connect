/**
 * Profile tab: identity card (portrait, harness / model / role / approval mode, pod, current work or
 * subagent tier & status), seat mode & lifecycle controls (leads only), and 5-axis runtime diagnostics.
 */
import type { SeatInstance, SeatRuntimeSnapshot, SubagentSummary } from "@acr/shared-types";
import { ArrowLeft, Hourglass } from "lucide-react";
import type { ReactElement } from "react";
import { useId } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, usePod, useUiStore } from "../../stores";
import { ApprovalModeChip, CharacterPortraitFrame, GuildBadge, GuildButton, PodShapeGlyph } from "../../ui";
import { AgentEditSection, useSeatModelLabel } from "../agents";
import { LaunchRejectionNote } from "../harness";
import { PersonaSection } from "../persona";
import { SeatLiveStatus } from "../shared/SeatLiveStatus";
import { RuntimeDiagnostics } from "./RuntimeDiagnostics";
import { SeatBriefingButton } from "./SeatBriefingModal";
import { SeatModeControls } from "./SeatModeControls";
import { TIER_TONE } from "./tierMeta";

export interface ProfileTabProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  child: SubagentSummary | null;
}

function IdentityCard({ seat, runtime, child }: ProfileTabProps): ReactElement {
  const { t } = useI18n();
  const selectChild = useUiStore((state) => state.selectChild);
  const modelLabel = useSeatModelLabel(seat);
  const pod = usePod(seat.projectId);
  const animation = runtime?.derivedAnimation ?? null;

  return (
    <section aria-label={t("inspector.tab.profile")} className="flex items-start gap-3 rounded-2xl bg-vellum/60 p-3">
      <CharacterPortraitFrame
        family={seat.canonicalModelFamily}
        name={child ? child.nickname : seat.displayName}
        seatRole={child ? "worker" : seat.seatRole}
        roleMonogram={child ? null : seat.roleMonogram}
        animationState={animation}
        size={child ? "sm" : "md"}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="pcr-display truncate text-[15px] leading-tight text-ink">{child ? child.nickname : seat.displayName}</p>
        <div className="flex flex-wrap items-center gap-1">
          <GuildBadge size="sm" tone="wood">{t(`harness.${seat.harness}`)}</GuildBadge>
          <GuildBadge size="sm" tone="neutral" variant="outline">
            {modelLabel}
          </GuildBadge>
          <GuildBadge size="sm" tone={seat.seatRole === "lead" ? "gold" : "sky"}>{t(`seat.role.${seat.seatRole}`)}</GuildBadge>
          {child ? null : <ApprovalModeChip mode={seat.approvalMode} size="sm" />}
        </div>
        {child ? (
          <>
            <div className="flex flex-wrap items-center gap-1">
              <GuildBadge size="sm" tone={TIER_TONE[child.interactionTier]}>{t(`inspector.tier.${child.interactionTier}`)}</GuildBadge>
              <GuildBadge size="sm" tone="neutral" variant="outline">{child.roleLabel}</GuildBadge>
            </div>
            <p className="text-[12.5px] leading-snug text-ink-soft">
              {child.statusLabel}
              {child.activeTool ? <code className="ms-1 font-mono text-ink-muted">· {child.activeTool}</code> : null}
            </p>
            <GuildButton size="xs" variant="ghost" leadingIcon={<ArrowLeft />} className="self-start" onClick={() => selectChild(null)}>
              {t("inspector.backToLead", { name: seat.displayName })}
            </GuildButton>
          </>
        ) : (
          <>
            {pod ? <PodShapeGlyph pod={pod} size={16} showName /> : null}
            {runtime?.activeOperation?.summary ? (
              <p className="text-[12.5px] leading-snug text-ink-soft">{t("inspector.workingOn", { summary: runtime.activeOperation.summary })}</p>
            ) : null}
            <SeatLiveStatus seatId={seat.seatId} projectId={seat.projectId} />
          </>
        )}
      </div>
    </section>
  );
}

/** Shown while this agent's prompt waits for another agent to finish writing in the same folder. */
function QueueNote({ runtime }: { runtime: SeatRuntimeSnapshot | null }): ReactElement | null {
  const { t } = useI18n();
  const workspace = runtime?.workspace ?? null;
  const ahead = useGuildStore((state) => state.snapshot?.seats.find((seat) => seat.seatId === workspace?.waitingForSeatId)?.displayName ?? null);
  if (workspace === null || workspace.queuePosition === null) return null;
  const position = workspace.queuePosition;
  return (
    <p role="status" className="flex items-start gap-2 rounded-2xl border-2 border-sky/50 bg-sky/10 px-3 py-2 text-[13px] leading-snug text-ink">
      <Hourglass size={16} aria-hidden="true" className="mt-px flex-none text-sky-deep" />
      <span className="min-w-0">{ahead ? t("inspector.queue.behind", { position, name: ahead }) : t("inspector.queue.place", { position })}</span>
    </p>
  );
}

export function ProfileTab({ seat, runtime, child }: ProfileTabProps): ReactElement {
  const { t } = useI18n();
  const controlsId = useId();
  return (
    <div className="flex flex-col gap-3">
      <IdentityCard seat={seat} runtime={runtime} child={child} />
      {child ? null : <LaunchRejectionNote seat={seat} />}
      {child ? null : <QueueNote runtime={runtime} />}
      {child ? null : (
        <section aria-labelledby={controlsId} className="flex flex-col gap-2 px-0.5">
          <h3 id={controlsId} className="pcr-display text-[12.5px] leading-none text-ink-soft">
            {t("inspector.controls")}
          </h3>
          <SeatModeControls seat={seat} runtime={runtime} />
          <SeatBriefingButton seat={seat} />
        </section>
      )}
      {child ? null : <PersonaSection seat={seat} />}
      {child ? null : <AgentEditSection seat={seat} />}
      <RuntimeDiagnostics seat={seat} runtime={runtime} />
    </div>
  );
}

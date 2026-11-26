/**
 * Profile tab: identity card (portrait, harness / model / role / approval mode, pod, current work or
 * subagent tier & status), seat mode & lifecycle controls (leads only), and 5-axis runtime diagnostics.
 */
import type { SeatInstance, SeatRuntimeSnapshot, SubagentSummary } from "@acr/shared-types";
import { ArrowLeft } from "lucide-react";
import type { ReactElement } from "react";
import { useId } from "react";

import { useI18n } from "../../i18n";
import { usePod, useUiStore } from "../../stores";
import { ApprovalModeChip, CharacterPortraitFrame, GuildBadge, GuildButton, PodShapeGlyph } from "../../ui";
import { RuntimeDiagnostics } from "./RuntimeDiagnostics";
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
  const pod = usePod(seat.projectId);
  const animation = seat.userPaused ? "idle_sleeping" : (runtime?.derivedAnimation ?? null);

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
          <GuildBadge size="sm" tone="neutral" variant="outline" className="font-mono">
            {seat.modelSlug}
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
          </>
        )}
      </div>
    </section>
  );
}

export function ProfileTab({ seat, runtime, child }: ProfileTabProps): ReactElement {
  const { t } = useI18n();
  const controlsId = useId();
  return (
    <div className="flex flex-col gap-3">
      <IdentityCard seat={seat} runtime={runtime} child={child} />
      {child ? null : (
        <section aria-labelledby={controlsId} className="flex flex-col gap-2 px-0.5">
          <h3 id={controlsId} className="pcr-display text-[12.5px] leading-none text-ink-soft">
            {t("inspector.controls")}
          </h3>
          <SeatModeControls seat={seat} runtime={runtime} />
        </section>
      )}
      <RuntimeDiagnostics seat={seat} runtime={runtime} />
    </div>
  );
}

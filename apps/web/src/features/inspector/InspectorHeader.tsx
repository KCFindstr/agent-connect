/** Inspector identity block: portrait, harness / model / role badges, modes, controls, diagnostics. */
import type { SeatInstance, SeatRuntimeSnapshot, SubagentSummary } from "@agc/shared-types";
import { ArrowLeft } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { ApprovalModeChip, CharacterPortraitFrame, GuildBadge, GuildButton } from "../../ui";
import { RuntimeDiagnostics } from "./RuntimeDiagnostics";
import { SeatModeControls } from "./SeatModeControls";
import { TIER_TONE } from "./tierMeta";

export interface InspectorHeaderProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  child: SubagentSummary | null;
}

export function InspectorHeader({ seat, runtime, child }: InspectorHeaderProps): ReactElement {
  const { t } = useI18n();
  const selectChild = useUiStore((state) => state.selectChild);
  const animation = seat.userPaused ? "idle_sleeping" : (runtime?.derivedAnimation ?? null);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start gap-3">
        <CharacterPortraitFrame
          family={seat.canonicalModelFamily}
          name={child ? child.nickname : seat.displayName}
          seatRole={child ? "worker" : seat.seatRole}
          roleMonogram={child ? null : seat.roleMonogram}
          animationState={animation}
          size={child ? "sm" : "md"}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <GuildBadge size="sm" tone="wood">{t(`harness.${seat.harness}`)}</GuildBadge>
            <GuildBadge size="sm" tone="neutral" variant="outline" className="font-mono">
              {seat.modelSlug}
            </GuildBadge>
            <GuildBadge size="sm" tone={seat.seatRole === "lead" ? "gold" : "sky"}>{t(`seat.role.${seat.seatRole}`)}</GuildBadge>
            {child ? null : <ApprovalModeChip mode={seat.approvalMode} size="sm" />}
          </div>
          {child ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5">
                <GuildBadge size="sm" tone={TIER_TONE[child.interactionTier]}>{t(`inspector.tier.${child.interactionTier}`)}</GuildBadge>
                <GuildBadge size="sm" tone="neutral" variant="outline">{child.roleLabel}</GuildBadge>
              </div>
              <p className="text-[12.5px] text-ink-soft">
                {child.statusLabel}
                {child.activeTool ? <code className="ms-1 font-mono text-ink-muted">· {child.activeTool}</code> : null}
              </p>
              <GuildButton size="xs" variant="ghost" leadingIcon={<ArrowLeft />} className="self-start" onClick={() => selectChild(null)}>
                {t("inspector.backToLead", { name: seat.displayName })}
              </GuildButton>
            </>
          ) : runtime?.activeOperation?.summary ? (
            <p className="text-[12.5px] text-ink-soft">{t("inspector.workingOn", { summary: runtime.activeOperation.summary })}</p>
          ) : null}
        </div>
      </div>
      {child ? null : <SeatModeControls seat={seat} runtime={runtime} />}
      <RuntimeDiagnostics seat={seat} runtime={runtime} />
    </div>
  );
}

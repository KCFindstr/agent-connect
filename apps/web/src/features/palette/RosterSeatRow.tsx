/** One roster seat: portrait, role, live state text, approvals, Focus / Inspect / Approvals, nested subagents. */
import type { SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";
import { BellRing, Crosshair, MessagesSquare } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useSeatApprovals, useUiStore } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, GuildButton, seatVisualFamily } from "../../ui";
import { TIER_TONE } from "../inspector/tierMeta";

export interface RosterSeatRowProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  onFocusSeat?: (seatId: string) => void;
}

export function RosterSeatRow({ seat, runtime, onFocusSeat }: RosterSeatRowProps): ReactElement {
  const { t } = useI18n();
  const openInspector = useUiStore((state) => state.openInspector);
  const inspect = (options: Parameters<typeof openInspector>[1]): void => {
    openInspector(seat.seatId, options);
  };
  const approvals = useSeatApprovals(seat.seatId, null);
  const state = runtime?.derivedAnimation ?? "idle_sleeping";
  const stateText = seat.userPaused ? t("seat.paused") : t(`campus.state.${state}`);
  const transport = runtime ? t(`seat.transport.${runtime.transport}`) : t("common.unknown");
  const children = runtime?.subagents ?? [];

  return (
    <li className="flex flex-col gap-1.5 rounded-2xl border-2 border-gold/50 bg-parchment-elevated p-2.5">
      <div className="flex items-center gap-2.5">
        <CharacterPortraitFrame family={seatVisualFamily(seat)} name={seat.displayName} seatRole={seat.seatRole} roleMonogram={seat.roleMonogram} animationState={runtime?.derivedAnimation ?? null} size={44} />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-1.5">
            <span className="pcr-display truncate text-[14px] text-ink">{seat.displayName}</span>
            <GuildBadge size="sm" tone={seat.seatRole === "lead" ? "gold" : "sky"} variant="outline">{t(`seat.role.${seat.seatRole}`)}</GuildBadge>
          </p>
          <p className="truncate text-[12px] text-ink-soft">
            <span className="font-bold">{stateText}</span>
            {" · "}
            {transport}
            {" · "}
            <span className="font-mono text-[11px]">{seat.modelSlug}</span>
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {onFocusSeat ? (
          <GuildButton size="xs" variant="ghost" leadingIcon={<Crosshair />} onClick={() => onFocusSeat(seat.seatId)}>
            {t("roster.focus")}
          </GuildButton>
        ) : null}
        <GuildButton data-roster-focus size="xs" variant="sky" leadingIcon={<MessagesSquare />} onClick={() => inspect({ childId: null, tab: "chat" })}>
          {t("roster.inspect")}
        </GuildButton>
        <GuildButton
          size="xs"
          variant={approvals.length > 0 ? "rose" : "ghost"}
          leadingIcon={<BellRing />}
          disabled={approvals.length === 0}
          onClick={() => inspect({ childId: null, tab: "chat", approvalId: approvals[0]?.approvalId ?? null })}
        >
          {t("roster.approvals", { count: approvals.length })}
        </GuildButton>
      </div>
      {children.length > 0 ? (
        <ul aria-label={t("roster.subagentsOf", { name: seat.displayName })} className="ms-4 flex flex-col gap-1.5 border-s-2 border-dashed border-gold/50 ps-2.5">
          {children.map((child) => (
            <li key={child.childId} className="flex items-center gap-2 text-[12px] leading-snug">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  <span className="font-extrabold text-ink">{child.nickname}</span>
                  <span className="text-ink-muted">{child.roleLabel}</span>
                  <GuildBadge size="sm" tone={TIER_TONE[child.interactionTier]} variant="outline">{t(`inspector.tier.${child.interactionTier}`)}</GuildBadge>
                  {child.pendingApprovalCount > 0 ? <GuildBadge size="sm" tone="rose">{t("hud.pendingApprovals", { count: child.pendingApprovalCount })}</GuildBadge> : null}
                </div>
                <p className="truncate text-[11.5px] leading-tight text-ink-soft" title={child.statusLabel}>
                  {child.statusLabel}
                </p>
              </div>
              <GuildButton
                data-roster-focus
                size="xs"
                variant="ghost"
                className="flex-none"
                onClick={() => inspect({ childId: child.childId, tab: "chat" })}
                aria-label={`${t("roster.inspect")}: ${child.nickname}`}
              >
                {t("roster.inspect")}
              </GuildButton>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

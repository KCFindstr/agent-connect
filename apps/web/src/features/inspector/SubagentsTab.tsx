/** Lead's party: 3-tier interaction badge, status, active tool, pending count, open-thread action. */
import type { SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";
import { MessagesSquare, Wrench } from "lucide-react";
import type { ReactElement } from "react";

import { isSubagentIdle } from "../../campus/CharacterLayer";
import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, GuildButton, cx, seatVisualFamily } from "../../ui";
import { TIER_TONE } from "./tierMeta";

export interface SubagentsTabProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  selectedChildId: string | null;
}

export function SubagentsTab({ seat, runtime, selectedChildId }: SubagentsTabProps): ReactElement {
  const { t } = useI18n();
  const selectChild = useUiStore((state) => state.selectChild);
  const children = runtime?.subagents ?? [];

  if (children.length === 0) {
    return <p className="py-10 text-center text-[13px] text-ink-muted">{t("inspector.partyEmpty")}</p>;
  }

  return (
    <ul aria-label={t("subagents.title")} className="flex flex-col gap-2">
      {children.map((child) => {
        const selected = child.childId === selectedChildId;
        const idle = isSubagentIdle(child);
        const childAnim =
          child.pendingApprovalCount > 0
            ? "awaiting_approval"
            : idle
              ? "idle_sleeping"
              : "running_turn";
        return (
          <li
            key={child.childId}
            className={cx(
              "pcr-subagent-enter flex items-start gap-3 rounded-2xl border-2 bg-parchment-elevated p-3 shadow-xs",
              selected ? "border-sky" : "border-gold/60",
            )}
          >
            <CharacterPortraitFrame
              family={seatVisualFamily(seat)}
              name={child.nickname}
              seatRole="worker"
              size={44}
              animationState={childAnim}
            />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="pcr-display text-[14px] text-ink">{child.nickname}</span>
                <GuildBadge size="sm" tone="neutral" variant="outline">{child.roleLabel}</GuildBadge>
                <GuildBadge size="sm" tone={idle ? "lavender" : "sky"} variant="soft">
                  {t(idle ? "subagents.state.idle" : "subagents.state.running")}
                </GuildBadge>
                {child.pendingApprovalCount > 0 ? (
                  <GuildBadge size="sm" tone="rose" variant="solid">{t("subagents.pending", { count: child.pendingApprovalCount })}</GuildBadge>
                ) : null}
              </div>
              <GuildBadge size="sm" tone={TIER_TONE[child.interactionTier]} className="self-start">
                {t(`inspector.tier.${child.interactionTier}`)}
              </GuildBadge>
              <p className="text-[12.5px] text-ink-soft">{child.statusLabel}</p>
              <p className="flex items-center gap-1 text-[12px] text-ink-muted">
                <Wrench size={12} aria-hidden="true" />
                {child.activeTool ? <code className="font-mono">{child.activeTool}</code> : t("subagents.idleTool")}
                <span className="ms-2">{t("subagents.depth", { depth: child.depth })}</span>
              </p>
            </div>
            <GuildButton
              size="xs"
              variant={selected ? "sky" : "ghost"}
              leadingIcon={<MessagesSquare />}
              onClick={() => selectChild(child.childId, seat.seatId)}
            >
              {t("subagents.open")}
            </GuildButton>
          </li>
        );
      })}
    </ul>
  );
}

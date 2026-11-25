/** Every pending approval & interactive question for the inspected seat (or one of its children). */
import type { SeatInstance, SeatRuntimeSnapshot } from "@agc/shared-types";
import type { ReactElement } from "react";
import { useEffect, useRef } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useRemoteApprovalPolicy, useSeatApprovals, useUiStore } from "../../stores";
import { GuildAssetIcon } from "../../ui";
import { ApprovalRequestCard } from "./approvals/ApprovalRequestCard";

export interface ApprovalsTabProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  childId: string | null;
}

export function ApprovalsTab({ seat, runtime, childId }: ApprovalsTabProps): ReactElement {
  const { t } = useI18n();
  const approvals = useSeatApprovals(seat.seatId, childId);
  const focusedApprovalId = useUiStore((state) => state.focusedApprovalId);
  const transportMode = useGuildStore((state) => state.transportMode);
  const policy = useRemoteApprovalPolicy();
  // The wide Companion Inspector is just as remote as the phone (P0-03).
  const remote = transportMode === "companion";
  const listRef = useRef<HTMLDivElement>(null);
  const childName = (id: string | null): string | null =>
    id ? (runtime?.subagents.find((child) => child.childId === id)?.nickname ?? id) : null;

  useEffect(() => {
    if (!focusedApprovalId) return;
    listRef.current?.querySelector(`[data-approval-id="${CSS.escape(focusedApprovalId)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [focusedApprovalId]);

  if (approvals.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center">
        <GuildAssetIcon name="shield" size={48} />
        <p className="text-[13px] text-ink-muted">{t("approvals.empty")}</p>
      </div>
    );
  }

  return (
    <div ref={listRef} className="flex flex-col gap-3">
      <p className="text-[12px] font-bold text-ink-muted">{t("approvals.queueCount", { count: approvals.length })}</p>
      {approvals.map((approval) => (
        <div key={approval.approvalId} data-approval-id={approval.approvalId}>
          <ApprovalRequestCard
            approval={approval}
            seatName={seat.displayName}
            childName={childName(approval.childId)}
            highlighted={approval.approvalId === focusedApprovalId}
            remote={remote}
            remotePolicy={remote ? policy : null}
          />
        </div>
      ))}
    </div>
  );
}

/**
 * Mobile approval queue. Every request goes through `ApprovalRequestCard`, which routes by tagged
 * variant (questions never render as tool approvals) and never fabricates choices. The full-command
 * gate applies on every surface; on Companion, Allow also needs the fetched view + challenge, and the
 * `RemoteApprovalPolicy` may keep Approve desktop-only. The sandbox previews the remote rules.
 */
import { ShieldHalf } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { findSeat, findSubagent, useGuildStore, usePendingApprovals } from "../../stores";
import { GuildAssetIcon, GuildBadge } from "../../ui";
import { IsolatedLabel } from "../shared/bidiSafe";
import { ApprovalRequestCard } from "../inspector/approvals/ApprovalRequestCard";
import { useApprovalSurface } from "../inspector/approvals/useApprovalSurface";

export function MobileApprovalsTab(): ReactElement {
  const { t } = useI18n();
  const approvals = usePendingApprovals();
  const snapshot = useGuildStore((state) => state.snapshot);
  const { policy, requireStepUpForHighRisk, remote, remotePolicy } = useApprovalSurface("pocket");
  const displayPolicy = policy ?? "read_and_stop_only";

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start gap-2 rounded-2xl border-2 border-sky/50 bg-sky/8 px-3 py-2">
        <ShieldHalf size={18} aria-hidden="true" className="mt-0.5 flex-none text-sky-deep" />
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-bold text-ink">
            {t("companion.remotePolicy")}
            <GuildBadge size="sm" tone="sky">
              {policy === null ? t("common.unknown") : t(`companion.remotePolicy.${displayPolicy}`)}
            </GuildBadge>
          </p>
          <p className="text-[11.5px] leading-snug text-ink-soft">{t(`settings.companion.policy.${displayPolicy}.description`)}</p>
        </div>
      </div>
      {approvals.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-12 text-center">
          <GuildAssetIcon name="shield" size={56} />
          <p className="text-[13px] text-ink-muted">{t("approvals.empty")}</p>
        </div>
      ) : (
        <>
          <p className="text-[12px] font-bold text-ink-muted">{t("approvals.queueCount", { count: approvals.length })}</p>
          <ul className="flex flex-col gap-3">
            {approvals.map((approval) => {
              const seat = findSeat(snapshot, approval.seatId);
              const child = findSubagent(snapshot, approval.seatId, approval.childId);
              const seatName = seat?.displayName ?? approval.seatId;
              return (
                <li key={approval.approvalId} className="flex flex-col gap-1">
                  <span className="ps-1 text-[11.5px] font-extrabold text-ink-soft">
                    <IsolatedLabel text={seatName} />
                  </span>
                  <ApprovalRequestCard
                    approval={approval}
                    seatName={seatName}
                    childName={child?.nickname ?? null}
                    highlighted={false}
                    remote={remote}
                    remotePolicy={remotePolicy}
                    requireStepUpForHighRisk={requireStepUpForHighRisk}
                  />
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

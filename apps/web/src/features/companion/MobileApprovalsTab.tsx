/**
 * Mobile approval queue. Every request goes through `ApprovalRequestCard`, which routes by tagged
 * variant (questions never render as tool approvals) and never fabricates choices. Companion loads the full request when its card becomes visible, and the
 * `RemoteApprovalPolicy` may keep Approve desktop-only. The sandbox previews the remote rules.
 */
import type { SeatId } from "@acr/shared-types";
import { ShieldHalf } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useRef } from "react";

import { useReducedMotion } from "../../hooks";
import { useI18n } from "../../i18n";
import { findSeat, findSubagent, useGuildStore, usePendingApprovals } from "../../stores";
import { GuildAssetIcon, GuildBadge } from "../../ui";
import { IsolatedLabel } from "../shared/bidiSafe";
import { ApprovalRequestCard } from "../inspector/approvals/ApprovalRequestCard";
import { useApprovalSurface } from "../inspector/approvals/useApprovalSurface";

export function MobileApprovalsTab(): ReactElement {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion();
  const approvals = usePendingApprovals();
  const snapshot = useGuildStore((state) => state.snapshot);
  const { policy, requireStepUpForHighRisk, remote, remotePolicy } = useApprovalSurface("pocket");
  const displayPolicy = policy ?? "read_and_stop_only";
  const cardRefs = useRef(new Map<string, HTMLLIElement>());

  const seatJumps = useMemo(() => {
    const entries = new Map<SeatId, { seatId: SeatId; seatName: string; count: number; firstApprovalId: string }>();
    for (const approval of approvals) {
      const existing = entries.get(approval.seatId);
      if (existing) {
        existing.count += 1;
      } else {
        const seat = findSeat(snapshot, approval.seatId);
        entries.set(approval.seatId, {
          seatId: approval.seatId,
          seatName: seat?.displayName ?? approval.seatId,
          count: 1,
          firstApprovalId: approval.approvalId,
        });
      }
    }
    return [...entries.values()];
  }, [approvals, snapshot]);

  const jumpToApproval = (approvalId: string): void => {
    const node = cardRefs.current.get(approvalId);
    if (!node) return;
    node.scrollIntoView({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "start",
    });
    node.focus({ preventScroll: true });
  };

  return (
    <div className="flex flex-col gap-3">
      {remote ? (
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
      ) : null}
      {approvals.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-12 text-center">
          <GuildAssetIcon name="shield" size={56} />
          <p className="text-[13px] text-ink-muted">{t("approvals.empty")}</p>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <p className="text-[12px] font-bold text-ink-muted">{t("approvals.queueCount", { count: approvals.length })}</p>
            {seatJumps.length > 1 ? (
              <div role="navigation" aria-label={t("approvals.jumpToSeat")} className="flex flex-wrap items-center gap-1">
                {seatJumps.map((entry) => (
                  <button
                    key={entry.seatId}
                    type="button"
                    onClick={() => jumpToApproval(entry.firstApprovalId)}
                    className="inline-flex items-center gap-1 rounded-full border border-gold/65 bg-parchment-elevated px-2.5 py-0.5 font-display text-[11.5px] font-extrabold text-ink shadow-xs transition-colors hover:border-gold-deep hover:bg-vellum focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
                  >
                    <IsolatedLabel text={entry.seatName} />
                    {entry.count > 1 ? <span className="pcr-tabular text-ink-muted">· {entry.count}</span> : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <ul className="flex flex-col gap-3">
            {approvals.map((approval) => {
              const seat = findSeat(snapshot, approval.seatId);
              const child = findSubagent(snapshot, approval.seatId, approval.childId);
              const seatName = seat?.displayName ?? approval.seatId;
              return (
                <li
                  key={approval.approvalId}
                  tabIndex={-1}
                  ref={(node) => {
                    if (node) cardRefs.current.set(approval.approvalId, node);
                    else cardRefs.current.delete(approval.approvalId);
                  }}
                  className="flex scroll-mt-2 flex-col gap-1 rounded-2xl focus:outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
                >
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

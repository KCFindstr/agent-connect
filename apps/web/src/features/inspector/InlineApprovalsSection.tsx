/**
 * Pending tool approvals & interactive questions embedded at the tail of a conversation, the way the
 * native CLIs ask inline. Every request still goes through `ApprovalRequestCard`, so the full-command
 * gate, submission locks, vendor choices, and remote policy apply exactly as on any other surface.
 *
 * Scrolling: a focused request (HUD seal, roster, campus) is brought into view and keeps it while it
 * is pending (the caller holds `ChatTimeline` auto-scroll); otherwise the newest request is revealed.
 */
import type { ApprovalId, ApprovalRecord, SeatId } from "@acr/shared-types";
import { BellRing } from "lucide-react";
import type { ReactElement, RefObject } from "react";
import { useEffect, useId, useRef } from "react";

import { useReducedMotion } from "../../hooks";
import { useI18n } from "../../i18n";
import { useRuntime, useSeat } from "../../stores";
import { cx } from "../../ui";
import { ApprovalRequestCard } from "./approvals/ApprovalRequestCard";
import type { ApprovalSurface } from "./approvals/useApprovalSurface";
import { useApprovalSurface } from "./approvals/useApprovalSurface";

export interface InlineApprovalsSectionProps {
  seatId: SeatId;
  /** Pending requests of the thread (a lead thread includes its subagents' requests). */
  approvals: readonly ApprovalRecord[];
  /** Pending request to reveal and highlight (`null` when none of `approvals` is focused). */
  focusedApprovalId: ApprovalId | null;
  /** Monotonic activation counter so clicking the same approval seal twice re-scrolls (P2 #4). */
  focusedNonce?: number;
  /** Pre-insertion near-bottom flag from the shared scroller so tall cards still follow bottom readers. */
  nearBottomRef?: RefObject<boolean>;
  surface: ApprovalSurface;
}

export function InlineApprovalsSection({
  seatId,
  approvals,
  focusedApprovalId,
  focusedNonce = 0,
  nearBottomRef,
  surface,
}: InlineApprovalsSectionProps): ReactElement | null {
  const { t } = useI18n();
  const titleId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const reducedMotion = useReducedMotion();
  const seat = useSeat(seatId);
  const runtime = useRuntime(seatId);
  const { remote, remotePolicy, requireStepUpForHighRisk } = useApprovalSurface(surface);
  const newestId = approvals.at(-1)?.approvalId ?? null;
  const lastRevealedNewestRef = useRef<ApprovalId | null>(newestId);

  // Explicit focus activation (HUD seal, campus shield, roster): always scroll even if clicked again.
  useEffect(() => {
    if (!focusedApprovalId) return;
    listRef.current
      ?.querySelector(`[data-approval-id="${CSS.escape(focusedApprovalId)}"]`)
      ?.scrollIntoView({ block: "end", behavior: reducedMotion ? "auto" : "smooth" });
  }, [focusedApprovalId, focusedNonce, reducedMotion]);

  // Newly arriving inline request: follow using the pre-insertion near-bottom flag so a tall card (>88px) never defeats proximity.
  useEffect(() => {
    if (!newestId || newestId === lastRevealedNewestRef.current) return;
    lastRevealedNewestRef.current = newestId;
    const wasNearBottom = nearBottomRef ? nearBottomRef.current : true;
    if (focusedApprovalId !== null || !wasNearBottom) return;
    listRef.current
      ?.querySelector(`[data-approval-id="${CSS.escape(newestId)}"]`)
      ?.scrollIntoView({ block: "end", behavior: reducedMotion ? "auto" : "smooth" });
  }, [newestId, focusedApprovalId, nearBottomRef, reducedMotion]);

  // Keep approval actions visible when the pinned footer grows (e.g. a queued-prompt strip mounts in a narrow pane).
  useEffect(() => {
    const targetId = focusedApprovalId ?? newestId;
    const list = listRef.current;
    if (!targetId || !list || typeof ResizeObserver === "undefined") return;
    const scroller = list.closest(".overflow-y-auto");
    if (!(scroller instanceof HTMLElement)) return;
    let lastHeight = scroller.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextHeight = scroller.clientHeight;
      const shrank = nextHeight < lastHeight;
      lastHeight = nextHeight;
      if (!shrank) return;
      if (focusedApprovalId === null && nearBottomRef && !nearBottomRef.current) return;
      list
        .querySelector(`[data-approval-id="${CSS.escape(targetId)}"]`)
        ?.scrollIntoView({ block: "end", behavior: "auto" });
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [focusedApprovalId, newestId, nearBottomRef]);

  if (approvals.length === 0) return null;
  const seatName = seat?.displayName ?? seatId;
  const childName = (id: string | null): string | null =>
    id ? (runtime?.subagents.find((child) => child.childId === id)?.nickname ?? id) : null;

  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-2">
      <h3
        id={titleId}
        className="flex items-center gap-1.5 rounded-full bg-linear-to-r from-amber/25 via-amber/12 to-rose/10 px-2.5 py-1.5 text-[12px] font-extrabold leading-none text-ink"
      >
        <BellRing size={13} strokeWidth={2.6} aria-hidden="true" className="flex-none text-rose-deep" />
        {t("approvals.inline.title", { count: approvals.length })}
      </h3>
      <ul ref={listRef} className="flex flex-col gap-2">
        {approvals.map((approval) => (
          // The Pocket composer is sticky inside the same scroller: keep revealed cards clear of it.
          <li key={approval.approvalId} data-approval-id={approval.approvalId} className={cx("scroll-mt-2", surface === "pocket" ? "scroll-mb-20" : "scroll-mb-2")}>
            <ApprovalRequestCard
              approval={approval}
              seatName={seatName}
              childName={childName(approval.childId)}
              highlighted={approval.approvalId === focusedApprovalId}
              remote={remote}
              remotePolicy={remotePolicy}
              requireStepUpForHighRisk={requireStepUpForHighRisk}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

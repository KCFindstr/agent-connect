/**
 * Quest chat for the lead or a subagent thread with its pending approvals & questions inline, plus the
 * routing-aware composer for the drawer footer.
 */
import type { SeatInstance, SubagentSummary } from "@acr/shared-types";
import { GitBranch, MessagesSquare, Radio } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useMemo } from "react";

import { useI18n } from "../../i18n";
import { childThreadKey, seatThreadKey } from "../../services";
import { dispatchTargetFor, useChatThread, useSeatApprovals, useUiStore } from "../../stores";
import { GuildBadge } from "../../ui";
import { ChatTimeline, useScrollerNearBottom } from "../shared/ChatTimeline";
import { ComposerBar } from "./ComposerBar";
import { InlineApprovalsSection } from "./InlineApprovalsSection";

export interface QuestChatProps {
  seat: SeatInstance;
  child: SubagentSummary | null;
}

export function QuestChatTab({ seat, child }: QuestChatProps): ReactElement {
  const childId = child ? child.childId : null;
  const { nearBottomRef, attachRef } = useScrollerNearBottom();
  const entries = useChatThread(childId ? childThreadKey(seat.seatId, childId) : seatThreadKey(seat.seatId));
  const approvals = useSeatApprovals(seat.seatId, childId);
  const requested = useUiStore((state) => state.focusedApprovalId);
  const focusNonce = useUiStore((state) => state.focusedApprovalNonce);
  const clearFocusedApproval = useUiStore((state) => state.clearFocusedApproval);
  // A focused request owns the scroll position only while it is still pending in this thread.
  const focused = requested !== null && approvals.some((approval) => approval.approvalId === requested) ? requested : null;

  useEffect(() => {
    if (requested !== null && focused === null) clearFocusedApproval();
  }, [requested, focused, clearFocusedApproval]);

  return (
    <div ref={attachRef} className="flex flex-col gap-2">
      <ChatTimeline entries={entries} holdScroll={focused !== null} nearBottomRef={nearBottomRef} />
      <InlineApprovalsSection
        seatId={seat.seatId}
        approvals={approvals}
        focusedApprovalId={focused}
        focusedNonce={focusNonce}
        nearBottomRef={nearBottomRef}
        surface="inspector"
      />
    </div>
  );
}

/**
 * Composer that switches between Lead session, Direct Native Thread, and "Steer via Lead" relay:
 * only for actions the child explicitly offers; approval-and-cancel children get no composer.
 */
export function QuestComposer({ seat, child }: QuestChatProps): ReactElement {
  const { t } = useI18n();
  const target = useMemo(() => dispatchTargetFor(seat.seatId, child), [seat.seatId, child]);
  if (!target) {
    return (
      <p role="note" className="w-full rounded-xl border-2 border-dashed border-lavender/60 px-2.5 py-1.5 text-[12px] text-ink-soft">
        {t("composer.noChildChat", { name: child?.nickname ?? "" })}
      </p>
    );
  }
  const direct = target.kind === "subagent_direct";
  const relay = target.kind === "subagent_steer_via_lead";
  const placeholder = !child
    ? t("composer.placeholder.seat", { name: seat.displayName })
    : direct
      ? t("composer.placeholder.direct", { name: child.nickname })
      : t("composer.placeholder.relay", { name: child.nickname, lead: seat.displayName });
  const modeLabel = (
    <GuildBadge
      size="sm"
      tone={direct ? "mint" : relay ? "lavender" : "gold"}
      icon={direct ? <Radio size={11} /> : relay ? <GitBranch size={11} /> : <MessagesSquare size={11} />}
    >
      {direct ? t("composer.mode.direct") : relay ? t("composer.mode.relay", { lead: seat.displayName }) : t("composer.mode.lead")}
    </GuildBadge>
  );
  return (
    <ComposerBar
      key={child?.childId ?? seat.seatId}
      target={target}
      commandSeatId={child ? null : seat.seatId}
      placeholder={placeholder}
      modeLabel={modeLabel}
      className="w-full"
    />
  );
}

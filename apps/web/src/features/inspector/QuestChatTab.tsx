/**
 * Quest chat for the lead or a subagent thread with its pending approvals & questions inline, plus the
 * routing-aware composer for the drawer footer.
 */
import type { SeatInstance, SubagentSummary } from "@acr/shared-types";
import { GitBranch, Radio } from "lucide-react";
import { FileDiff } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useEffect, useMemo } from "react";

import { useI18n } from "../../i18n";
import type { ChatEntry, ChatMessageEntry } from "../../services";
import { childThreadKey, seatThreadKey } from "../../services";
import { childSessionContextFor, dispatchTargetFor, useChatThread, useGuildStore, useRuntime, useSeatApprovals, useUiStore } from "../../stores";
import { GuildBadge, GuildButton } from "../../ui";
import { LaunchRejectionNote } from "../harness";
import { ChatTimeline, useScrollerNearBottom } from "../shared/ChatTimeline";
import { pendingTurnSince } from "../shared/workSummary";
import { ComposerBar } from "./ComposerBar";
import { ContextFillPillView, contextPercent } from "./composer/ContextFillPill";
import { UsageCard } from "./composer/UsageCard";
import { draftKey } from "./composer/drafts";
import { editResendChatMessage } from "./composer/editResendMessage";
import type { ApprovalSurface } from "./approvals/useApprovalSurface";
import { InlineApprovalsSection } from "./InlineApprovalsSection";
import { BackgroundTasksBar } from "./BackgroundTasksBar";
import { BtwStrip } from "./BtwStrip";
import { LiveTaskListBar } from "./LiveTaskListBar";
import { UndoTurnButton, useRewindPoints } from "./UndoTurn";

export interface QuestChatProps {
  seat: SeatInstance;
  child: SubagentSummary | null;
}

export function QuestChatTab({ seat, child, surface = "inspector" }: QuestChatProps & { surface?: ApprovalSurface }): ReactElement {
  const childId = child ? child.childId : null;
  const threadKey = childId ? childThreadKey(seat.seatId, childId) : seatThreadKey(seat.seatId);
  const { nearBottomRef, attachRef } = useScrollerNearBottom();
  const entries = useChatThread(threadKey);
  const runtime = useRuntime(seat.seatId);
  const pendingSubmittedAt = useGuildStore((state) => state.pendingSubmitByThread[threadKey]?.startedAt ?? null);
  const pendingSince = useMemo(
    () => pendingTurnSince(entries, runtime, childId ? { kind: "child", childId } : { kind: "seat" }, pendingSubmittedAt),
    [childId, entries, runtime, pendingSubmittedAt],
  );
  const hasOlder = useGuildStore((state) => (state.chatCursorByThread[threadKey] ?? null) !== null);
  const loadingOlder = useGuildStore((state) => state.loadingOlderByThread[threadKey] === true);
  const loadOlderChatHistory = useGuildStore((state) => state.loadOlderChatHistory);
  const submitPrompt = useGuildStore((state) => state.submitPrompt);
  const setQuotaResume = useGuildStore((state) => state.setQuotaResume);
  const canInterruptTurn = useGuildStore((state) => state.capabilities.interruptTurn);
  const target = useMemo(() => dispatchTargetFor(seat.seatId, child), [seat.seatId, child]);
  const approvals = useSeatApprovals(seat.seatId, childId);
  const requested = useUiStore((state) => state.focusedApprovalId);
  const focusNonce = useUiStore((state) => state.focusedApprovalNonce);
  const clearFocusedApproval = useUiStore((state) => state.clearFocusedApproval);
  // A focused request owns the scroll position only while it is still pending in this thread.
  const focused = requested !== null && approvals.some((approval) => approval.approvalId === requested) ? requested : null;

  useEffect(() => {
    if (requested !== null && focused === null) clearFocusedApproval();
  }, [requested, focused, clearFocusedApproval]);

  const { t } = useI18n();
  const reviewing = useGuildStore((state) => state.capabilities.diffReview);
  const openInspector = useUiStore((state) => state.openInspector);
  const { support, points } = useRewindPoints(childId ? null : seat.seatId);
  const richContext = useMemo(() => ({ projectId: seat.projectId, seatId: seat.seatId }), [seat.projectId, seat.seatId]);
  const handleLoadOlder = useCallback(() => {
    void loadOlderChatHistory(threadKey);
  }, [loadOlderChatHistory, threadKey]);
  const handleRetryMessage = useCallback(
    (entry: ChatMessageEntry) => {
      if (!target) return;
      const availableAttachments = (entry.attachments ?? []).filter((item) => item.available !== false);
      const attachmentIds = availableAttachments.map((item) => item.attachmentId);
      if (!entry.text.trim() && attachmentIds.length === 0) return;
      void submitPrompt(
        target,
        entry.text,
        attachmentIds.length > 0 ? { attachmentIds } : undefined,
        availableAttachments,
      );
    },
    [submitPrompt, target],
  );
  const handleEditResendMessage = useCallback(
    (entry: ChatMessageEntry) => {
      const hasEditablePayload =
        entry.text.trim().length > 0 || (entry.delivery === "queued" && (entry.attachments?.length ?? 0) > 0);
      if (!target || !hasEditablePayload) return;
      void editResendChatMessage(entry, draftKey("panel", target), seat.seatId);
    },
    [seat.seatId, target],
  );
  const handleSetQuotaResume = useCallback(
    (operationId: string, enabled: boolean) => setQuotaResume(seat.seatId, operationId, enabled),
    [setQuotaResume, seat.seatId],
  );
  // The lead's own thread only: undo beside a prompt the CLI can go back to, review beside its changes.
  const renderActions = useCallback(
    (entry: ChatEntry): ReactNode => {
      const turnId = entry.turnId || null;
      if (childId || turnId === null) return null;
      const point = points.get(turnId);
      if (entry.kind === "message" && entry.author === "human") return <UndoTurnButton seat={seat} point={point} support={support} />;
      if (entry.kind === "diff" && reviewing)
        return (
          <GuildButton size="xs" variant="ghost" leadingIcon={<FileDiff />} onClick={() => openInspector(seat.seatId, { tab: "artifacts", turnId })}>
            {t("changes.review")}
          </GuildButton>
        );
      return null;
    },
    [childId, points, support, seat, reviewing, openInspector, t],
  );

  return (
    <div ref={attachRef} className="flex flex-col gap-2">
      <ChatTimeline
        key={threadKey}
        entries={entries}
        holdScroll={focused !== null}
        nearBottomRef={nearBottomRef}
        renderActions={renderActions}
        richContext={richContext}
        hasOlder={hasOlder}
        loadingOlder={loadingOlder}
        onLoadOlder={handleLoadOlder}
        onRetryMessage={target ? handleRetryMessage : undefined}
        onEditResendMessage={target ? handleEditResendMessage : undefined}
        quotaResume={childId ? null : (runtime?.quotaResume ?? null)}
        onSetQuotaResume={!childId && canInterruptTurn ? handleSetQuotaResume : undefined}
        pendingSince={pendingSince}
      />
      <InlineApprovalsSection
        seatId={seat.seatId}
        approvals={approvals}
        focusedApprovalId={focused}
        focusedNonce={focusNonce}
        nearBottomRef={nearBottomRef}
        surface={surface}
      />
    </div>
  );
}

/** A subagent thread's own context fill, read only: `/compact` belongs to the lead session. */
function useChildContextPill(seat: SeatInstance, child: SubagentSummary | null): ReactElement | null {
  const runtime = useRuntime(child ? seat.seatId : null);
  const context = useGuildStore((state) => (child ? childSessionContextFor(state.ledgers, seat, runtime, child) : null));
  if (!child || !context || context.contextWindowLimit <= 0) return null;
  const { contextTokensUsed: used, contextWindowLimit: limit, fillRatio } = context;
  return (
    <ContextFillPillView
      resetKey={child.childId}
      usedTokens={used}
      limitTokens={limit}
      fillRatio={fillRatio}
      canCompact={false}
      card={<UsageCard seat={seat} context={{ fillPct: contextPercent(used, limit, fillRatio), used, limit }} />}
    />
  );
}

/**
 * Composer that switches between Lead session, Direct Native Thread, and "Steer via Lead" relay:
 * only for actions the child explicitly offers; approval-and-cancel children get no composer.
 */
export function QuestComposer({ seat, child }: QuestChatProps): ReactElement {
  const { t } = useI18n();
  const target = useMemo(() => dispatchTargetFor(seat.seatId, child), [seat.seatId, child]);
  const runtime = useRuntime(child ? null : seat.seatId);
  const taskList = runtime?.activeTaskList ?? null;
  const backgroundTasks = runtime?.backgroundTasks ?? [];
  const contextPill = useChildContextPill(seat, child);
  if (!target) {
    return (
      <div className="flex w-full min-w-0 items-center gap-2 rounded-xl border-2 border-dashed border-lavender/60 px-2.5 py-1.5">
        <p role="note" className="min-w-0 flex-1 text-[12px] text-ink-soft">
          {t("composer.noChildChat", { name: child?.nickname ?? "" })}
        </p>
        {contextPill}
      </div>
    );
  }
  const direct = target.kind === "subagent_direct";
  const relay = target.kind === "subagent_steer_via_lead";
  const placeholder = !child
    ? t("composer.placeholder.seat", { name: seat.displayName })
    : direct
      ? t("composer.placeholder.direct", { name: child.nickname })
      : t("composer.placeholder.relay", { name: child.nickname, lead: seat.displayName });
  const modeLabel =
    direct || relay ? (
      <>
        <GuildBadge size="sm" tone={direct ? "mint" : "lavender"} icon={direct ? <Radio size={11} /> : <GitBranch size={11} />}>
          {direct ? t("composer.mode.direct") : t("composer.mode.relay", { lead: seat.displayName })}
        </GuildBadge>
        {contextPill}
      </>
    ) : null;
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {child ? null : <LaunchRejectionNote seat={seat} />}
      {!child && backgroundTasks.length > 0 ? <BackgroundTasksBar seatId={seat.seatId} tasks={backgroundTasks} /> : null}
      {taskList && taskList.items.length > 0 ? <LiveTaskListBar key={taskList.turnId} taskList={taskList} /> : null}
      {child ? null : <BtwStrip seatId={seat.seatId} />}
      <ComposerBar
        key={child?.childId ?? seat.seatId}
        target={target}
        commandSeatId={child ? null : seat.seatId}
        placeholder={placeholder}
        modeLabel={modeLabel}
        className="w-full"
      />
    </div>
  );
}

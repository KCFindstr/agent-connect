/**
 * Project-Talk ("Chief of Staff") pane for the Guild Workbench: pod identity, collaboration mode +
 * same-family toggle, the pod coordination feed, the Pod Integrator queue, and the high-level goal composer.
 */
import type { ProjectId } from "@acr/shared-types";
import { PauseCircle, Play } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useMemo } from "react";

import { useI18n } from "../../i18n";
import type { ChatMessageEntry } from "../../services";
import { podThreadKey } from "../../services";
import { useChatThread, usePod, useRuntime, projectCoordinator, useGuildStore, useSeatApprovals } from "../../stores";
import { GuildBadge, GuildButton } from "../../ui";
import { ComposerBar } from "../inspector/ComposerBar";
import { InlineApprovalsSection } from "../inspector/InlineApprovalsSection";
import type { ApprovalSurface } from "../inspector/approvals/useApprovalSurface";
import { draftKey } from "../inspector/composer/drafts";
import { editResendChatMessage } from "../inspector/composer/editResendMessage";
import { ChatTimeline, useScrollerNearBottom } from "../shared/ChatTimeline";
import type { Conversation } from "../shared/conversations";
import { approvalWaitsIn } from "../shared/conversations";
import { pendingTurnSince } from "../shared/workSummary";
import { WorkbenchPaneLayout } from "../workbench/WorkbenchPaneLayout";
import { CollaborationModeSwitcher } from "./CollaborationModeSwitcher";
import { IntegratorQueueCard } from "./IntegratorQueueCard";
import { PodIdentityHeader } from "./PodIdentityHeader";

export function ProjectTalkPane({ projectId, header, surface = "inspector" }: { projectId: ProjectId; header?: ReactNode; surface?: ApprovalSurface }): ReactElement {
  const { t } = useI18n();
  const pod = usePod(projectId);
  const coordinator = useGuildStore((state) => projectCoordinator(state.snapshot, projectId));
  const coordinatorRuntime = useRuntime(coordinator?.seatId ?? null);
  const setSeatAwake = useGuildStore((state) => state.setSeatAwake);
  const threadKey = pod ? podThreadKey(pod.id) : null;
  const feed = useChatThread(threadKey);
  const pendingSubmittedAt = useGuildStore((state) => (threadKey ? (state.pendingSubmitByThread[threadKey]?.startedAt ?? null) : null));
  const { nearBottomRef, attachRef } = useScrollerNearBottom();
  const conversation = useMemo<Conversation>(() => ({ kind: "pod", projectId }), [projectId]);
  const pendingSince = useMemo(
    () => (pod ? pendingTurnSince(feed, coordinatorRuntime, conversation, pendingSubmittedAt) : null),
    [pod, feed, coordinatorRuntime, conversation, pendingSubmittedAt],
  );
  const seatRequests = useSeatApprovals(coordinator?.seatId ?? null, null);
  const activeOperation = coordinatorRuntime?.activeOperation ?? null;
  const approvals = useMemo(
    () => seatRequests.filter((approval) => approvalWaitsIn(approval, activeOperation, conversation)),
    [seatRequests, activeOperation, conversation],
  );
  const hasOlder = useGuildStore((state) => (threadKey ? (state.chatCursorByThread[threadKey] ?? null) !== null : false));
  const loadingOlder = useGuildStore((state) => (threadKey ? state.loadingOlderByThread[threadKey] === true : false));
  const loadOlderChatHistory = useGuildStore((state) => state.loadOlderChatHistory);
  const submitPrompt = useGuildStore((state) => state.submitPrompt);
  const setQuotaResume = useGuildStore((state) => state.setQuotaResume);
  const canInterruptTurn = useGuildStore((state) => state.capabilities.interruptTurn);
  const target = useMemo(() => (pod ? { kind: "project_talk" as const, projectId: pod.id } : null), [pod]);
  const richContext = useMemo(() => ({ projectId }), [projectId]);
  const handleLoadOlder = useCallback(() => {
    if (threadKey) void loadOlderChatHistory(threadKey);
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
      void editResendChatMessage(entry, draftKey("panel", target), coordinator?.seatId ?? null);
    },
    [coordinator?.seatId, target],
  );

  const handleSetQuotaResume = useCallback(
    async (operationId: string, enabled: boolean) => {
      if (coordinator) await setQuotaResume(coordinator.seatId, operationId, enabled);
    },
    [setQuotaResume, coordinator],
  );

  if (!pod || !target) return <p className="p-4 text-center text-[13px] text-ink-muted">{t("campus.noPods")}</p>;
  const coordinatorPaused = coordinator ? (coordinator.userPaused || coordinator.userAsleep === true) : false;

  return (
    <WorkbenchPaneLayout
      header={header}
      defaultScroll="bottom"
      footer={
        <div className="flex w-full min-w-0 flex-col gap-1.5">
          {coordinator && coordinatorPaused ? (
            <div role="status" className="flex flex-wrap items-center gap-2 rounded-xl border border-gold/65 bg-gold/12 px-2.5 py-1.5 text-[12px] text-ink">
              <PauseCircle size={14} aria-hidden="true" className="flex-none text-gold-deep" />
              <span className="min-w-0 flex-1 leading-snug">
                {t("projectTalk.coordinatorPaused", { name: coordinator.displayName })}
              </span>
              <GuildButton size="xs" variant="gold" leadingIcon={<Play />} onClick={() => void setSeatAwake(coordinator.seatId, true)}>
                {t("projectTalk.resumeCoordinator")}
              </GuildButton>
            </div>
          ) : null}
          <span className="pcr-display text-[12.5px] text-ink-soft">{t("projectTalk.goal")}</span>
          <ComposerBar
            key={target.projectId}
            target={target}
            commandSeatId={null}
            placeholder={t("composer.placeholder.pod", { name: coordinator?.displayName ?? pod.name })}
            modeLabel={<GuildBadge size="sm" tone="gold">{t("composer.mode.pod")}</GuildBadge>}
            className="w-full"
          />
        </div>
      }
      bodyClassName="flex flex-col gap-3"
    >
      <PodIdentityHeader pod={pod} />
      <CollaborationModeSwitcher key={pod.id} pod={pod} collapsible />
      <IntegratorQueueCard pod={pod} />
      <section ref={attachRef} className="flex min-h-0 flex-1 flex-col gap-2">
        <h3 className="pcr-display text-[13px] text-ink-soft">{t("projectTalk.feed")}</h3>
        <ChatTimeline
          entries={feed}
          nearBottomRef={nearBottomRef}
          richContext={richContext}
          hasOlder={hasOlder}
          loadingOlder={loadingOlder}
          onLoadOlder={handleLoadOlder}
          onRetryMessage={handleRetryMessage}
          onEditResendMessage={handleEditResendMessage}
          quotaResume={coordinatorRuntime?.quotaResume ?? null}
          onSetQuotaResume={coordinator && canInterruptTurn ? handleSetQuotaResume : undefined}
          pendingSince={pendingSince}
        />
        {coordinator ? (
          <InlineApprovalsSection
            seatId={coordinator.seatId}
            approvals={approvals}
            focusedApprovalId={null}
            nearBottomRef={nearBottomRef}
            surface={surface}
          />
        ) : null}
      </section>
    </WorkbenchPaneLayout>
  );
}

/**
 * Pocket chat: a pinned header that names the seat, subagent or Project Talk and switches between them, the
 * shared timeline with the thread's pending approvals & questions inline (the Approvals tab stays the
 * quick-triage queue), and the IME-safe composer pinned to the bottom.
 * Children are listed only when the snapshot carries them, and a child gets a composer only for the
 * actions it explicitly offers (no relay fallback, no inferred handles). A summary-only transport says
 * so instead of implying the squad has no subagents.
 */
import type { DispatchTarget } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useCallback, useEffect, useMemo } from "react";

import { useI18n } from "../../i18n";
import type { ChatMessageEntry } from "../../services";
import { dispatchTargetFor, findPod, findSeat, findSubagent, liveSeats, projectCoordinator, useChatThread, useChatUnreadStore, useGuildStore, useRuntime, useSeatApprovals } from "../../stores";
import type { GuildSelectOption } from "../../ui";
import { ComposerBar } from "../inspector/ComposerBar";
import { draftKey } from "../inspector/composer/drafts";
import { editResendChatMessage } from "../inspector/composer/editResendMessage";
import { InlineApprovalsSection } from "../inspector/InlineApprovalsSection";
import { BackgroundTasksBar } from "../inspector/BackgroundTasksBar";
import { BtwPanel } from "../inspector/BtwPanel";
import { LiveTaskListBar } from "../inspector/LiveTaskListBar";
import { ChatTimeline, useScrollerNearBottom } from "../shared/ChatTimeline";
import { pendingTurnSince } from "../shared/workSummary";
import { WorkbenchPaneLayout } from "../workbench/WorkbenchPaneLayout";
import { PocketChatHeader } from "./PocketChatHeader";
import type { PocketChatTarget } from "./pocketStore";
import { chatTargetKey, usePocketStore } from "./pocketStore";

function parseTarget(value: string): PocketChatTarget | null {
  const [kind, first, second] = value.split("|");
  if (kind === "seat" && first) return { kind: "seat", seatId: first };
  if (kind === "child" && first && second) return { kind: "child", seatId: first, childId: second };
  if (kind === "pod" && first) return { kind: "pod", projectId: first };
  return null;
}

function encodeTarget(target: PocketChatTarget): string {
  if (target.kind === "seat") return `seat|${target.seatId}`;
  if (target.kind === "child") return `child|${target.seatId}|${target.childId}`;
  return `pod|${target.projectId}`;
}

export function MobileChatTab(): ReactElement {
  const { nearBottomRef, attachRef } = useScrollerNearBottom();
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const chosen = usePocketStore((state) => state.chatTarget);
  const setChatTarget = usePocketStore((state) => state.setChatTarget);
  const runtimeDetail = useGuildStore((state) => state.capabilities.runtimeDetail);
  const canAskBtw = useGuildStore((state) => state.capabilities.btwQuestion);
  const seats = useMemo(() => liveSeats(snapshot), [snapshot]);

  const options = useMemo<GuildSelectOption<string>[]>(() => {
    const result: GuildSelectOption<string>[] = [];
    for (const pod of snapshot?.projects ?? []) {
      if (pod.orphanedAt !== null) continue;
      result.push({ value: encodeTarget({ kind: "pod", projectId: pod.id }), label: `◆ ${pod.name} · ${t("roster.projectTalk")}` });
      for (const seat of seats.filter((candidate) => candidate.projectId === pod.id)) {
        result.push({ value: encodeTarget({ kind: "seat", seatId: seat.seatId }), label: `${seat.displayName} · ${t(`seat.role.${seat.seatRole}`)}` });
        const runtime = snapshot?.runtimes.find((candidate) => candidate.seatId === seat.seatId);
        for (const child of runtime?.subagents ?? []) {
          result.push({ value: encodeTarget({ kind: "child", seatId: seat.seatId, childId: child.childId }), label: `   ↳ ${child.nickname} · ${child.roleLabel}` });
        }
      }
    }
    return result;
  }, [snapshot, seats, t]);

  const fallback = options[0] ? parseTarget(options[0].value) : null;
  const target = chosen && options.some((option) => option.value === encodeTarget(chosen)) ? chosen : fallback;
  const threadKey = target ? chatTargetKey(target) : null;
  useEffect(() => {
    useChatUnreadStore.getState().setPocketVisibleThread(threadKey);
    return () => {
      useChatUnreadStore.getState().setPocketVisibleThread(null);
    };
  }, [threadKey]);
  const entries = useChatThread(threadKey);
  const hasOlder = useGuildStore((state) => (threadKey ? (state.chatCursorByThread[threadKey] ?? null) !== null : false));
  const loadingOlder = useGuildStore((state) => (threadKey ? state.loadingOlderByThread[threadKey] === true : false));
  const loadOlderChatHistory = useGuildStore((state) => state.loadOlderChatHistory);
  const submitPrompt = useGuildStore((state) => state.submitPrompt);
  const approvalSeatId = target && target.kind !== "pod" ? target.seatId : null;
  const approvals = useSeatApprovals(approvalSeatId, target?.kind === "child" ? target.childId : null);
  const seatRuntime = useRuntime(target?.kind === "seat" ? target.seatId : null);
  const taskList = seatRuntime?.activeTaskList ?? null;
  const backgroundTasks = seatRuntime?.backgroundTasks ?? [];

  const composer = useMemo((): { dispatch: DispatchTarget | null; placeholder: string; commandSeatId: string | null } | null => {
    if (!target) return null;
    if (target.kind === "pod") {
      const pod = findPod(snapshot, target.projectId);
      const coordinator = projectCoordinator(snapshot, target.projectId);
      return { dispatch: { kind: "project_talk", projectId: target.projectId }, placeholder: t("composer.placeholder.pod", { name: coordinator?.displayName ?? pod?.name ?? "" }), commandSeatId: null };
    }
    const seat = findSeat(snapshot, target.seatId);
    const child = target.kind === "child" ? findSubagent(snapshot, target.seatId, target.childId) : null;
    const dispatch = dispatchTargetFor(target.seatId, child);
    const name = child?.nickname ?? seat?.displayName ?? "";
    const placeholder =
      dispatch === null
        ? t("composer.noChildChat", { name })
        : dispatch.kind === "subagent_direct"
          ? t("composer.placeholder.direct", { name })
          : dispatch.kind === "subagent_steer_via_lead"
            ? t("composer.placeholder.relay", { name, lead: seat?.displayName ?? "" })
            : t("composer.placeholder.seat", { name });
    return { dispatch, placeholder, commandSeatId: child ? null : target.seatId };
  }, [target, snapshot, t]);

  const handleLoadOlder = useCallback(() => {
    if (threadKey) void loadOlderChatHistory(threadKey);
  }, [loadOlderChatHistory, threadKey]);
  const dispatchTarget = composer?.dispatch ?? null;
  const handleRetryMessage = useCallback(
    (entry: ChatMessageEntry) => {
      if (!dispatchTarget) return;
      const availableAttachments = (entry.attachments ?? []).filter((item) => item.available !== false);
      const attachmentIds = availableAttachments.map((item) => item.attachmentId);
      if (!entry.text.trim() && attachmentIds.length === 0) return;
      void submitPrompt(
        dispatchTarget,
        entry.text,
        attachmentIds.length > 0 ? { attachmentIds } : undefined,
        availableAttachments,
      );
    },
    [dispatchTarget, submitPrompt],
  );
  const editSeatId = target?.kind === "pod"
    ? (projectCoordinator(snapshot, target.projectId)?.seatId ?? null)
    : (target?.seatId ?? null);
  const handleEditResendMessage = useCallback(
    (entry: ChatMessageEntry) => {
      const hasEditablePayload =
        entry.text.trim().length > 0 || (entry.delivery === "queued" && (entry.attachments?.length ?? 0) > 0);
      if (!dispatchTarget || !hasEditablePayload) return;
      void editResendChatMessage(entry, draftKey("quick", dispatchTarget), editSeatId);
    },
    [dispatchTarget, editSeatId],
  );

  const podCoordinator = target?.kind === "pod" ? projectCoordinator(snapshot, target.projectId) : null;
  const activeRuntime = useRuntime(
    target?.kind === "pod" ? (podCoordinator?.seatId ?? null) : (target?.seatId ?? null),
  );
  const pendingSubmittedAt = useGuildStore((state) => (threadKey ? (state.pendingSubmitByThread[threadKey]?.startedAt ?? null) : null));
  const pendingSince = useMemo(() => {
    if (!target) return null;
    if (target.kind === "seat") return pendingTurnSince(entries, activeRuntime, { kind: "seat" }, pendingSubmittedAt);
    if (target.kind === "child") return pendingTurnSince(entries, activeRuntime, { kind: "child", childId: target.childId }, pendingSubmittedAt);
    return pendingTurnSince(entries, activeRuntime, { kind: "pod", projectId: target.projectId }, pendingSubmittedAt);
  }, [target, entries, activeRuntime, pendingSubmittedAt]);

  if (!target || !composer) return <p className="py-12 text-center text-[13px] text-ink-muted">{t("chat.empty")}</p>;
  const richContext = target.kind === "pod" ? { projectId: target.projectId } : { projectId: findSeat(snapshot, target.seatId)?.projectId, seatId: target.seatId };

  const value = encodeTarget(target);

  return (
    <WorkbenchPaneLayout
      header={<PocketChatHeader target={target} value={value} options={options} onChange={(next) => setChatTarget(parseTarget(next))} />}
      footer={
        <div className="min-w-0 flex-1">
          {target.kind === "seat" && backgroundTasks.length > 0 ? <BackgroundTasksBar seatId={target.seatId} tasks={backgroundTasks} className="mb-2" /> : null}
          {taskList && taskList.items.length > 0 ? <LiveTaskListBar key={taskList.turnId} taskList={taskList} className="mb-2" /> : null}
          {target.kind === "seat" && canAskBtw ? <BtwPanel seatId={target.seatId} richContext={richContext} compact className="mb-2" /> : null}
          {composer.dispatch ? (
            <ComposerBar key={value} target={composer.dispatch} commandSeatId={composer.commandSeatId} placeholder={composer.placeholder} compact />
          ) : (
            <p role="note" className="py-1 text-[12.5px] text-ink-soft">{composer.placeholder}</p>
          )}
        </div>
      }
      defaultScroll="bottom"
    >
      <div ref={attachRef} className="flex flex-col gap-3">
        {runtimeDetail === "summary" ? <p className="text-[11.5px] text-ink-muted">{t("pocket.chatSummaryNote")}</p> : null}
        <ChatTimeline
          key={threadKey ?? "empty"}
          entries={entries}
          nearBottomRef={nearBottomRef}
          richContext={richContext}
          hasOlder={hasOlder}
          loadingOlder={loadingOlder}
          onLoadOlder={handleLoadOlder}
          onRetryMessage={dispatchTarget ? handleRetryMessage : undefined}
          onEditResendMessage={dispatchTarget ? handleEditResendMessage : undefined}
          pendingSince={pendingSince}
        />
        {approvalSeatId ? (
          <InlineApprovalsSection seatId={approvalSeatId} approvals={approvals} focusedApprovalId={null} nearBottomRef={nearBottomRef} surface="pocket" />
        ) : null}
      </div>
    </WorkbenchPaneLayout>
  );
}

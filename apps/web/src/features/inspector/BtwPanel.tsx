/**
 * The `/btw` side chat: a read-only fork of a seat's session that answers beside its running turn. The desktop
 * shows it in its own workbench tab, a phone in place of the seat's chat. Both use the chat's timeline and
 * message box, and neither touches the chat thread or the queue.
 */
import type { SeatInstance } from "@acr/shared-types";
import { Eye, GitFork, MessageCircleQuestion, RotateCcw } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useMemo } from "react";

import { useI18n } from "../../i18n";
import type { ChatEntry, ChatMessageEntry } from "../../services";
import type { BtwAskOptions, BtwEntry } from "../../stores";
import { btwDraftKey, isBtwActive, useBtwStore, useGuildStore } from "../../stores";
import { GuildBadge, GuildButton } from "../../ui";
import { ChatTimeline } from "../shared/ChatTimeline";
import { pendingTurnSince } from "../shared/workSummary";
import { WorkbenchPaneLayout } from "../workbench/WorkbenchPaneLayout";
import { ComposerBar } from "./ComposerBar";
import { DockPill } from "./DockPill";
import { btwQuestionText, seatSupportsBtw } from "./composer/composerModel";
import { editResendChatMessage } from "./composer/editResendMessage";

/** `/btw` monogram pill. */
export function BtwBadge(): ReactElement {
  return <DockPill className="border-sky/60 text-sky-deep">/btw</DockPill>;
}

/** Where the answers come from: a read-only fork of the session, or a fresh read-only session. */
export function BtwContextBadge({ forkedFromSession }: { forkedFromSession: boolean | null }): ReactElement | null {
  const { t } = useI18n();
  if (forkedFromSession === null) return null;
  return (
    <GuildBadge
      size="sm"
      tone="lavender"
      variant="outline"
      icon={forkedFromSession ? <GitFork size={11} strokeWidth={2.4} /> : <Eye size={11} strokeWidth={2.4} />}
      title={t(forkedFromSession ? "btw.context.forkTip" : "btw.context.freshTip")}
      className="min-w-0 shrink"
    >
      <span className="min-w-0 truncate">{t(forkedFromSession ? "btw.context.fork" : "btw.context.fresh")}</span>
    </GuildBadge>
  );
}

export interface BtwConversationProps {
  entry: BtwEntry;
  seat: Pick<SeatInstance, "seatId" | "projectId" | "displayName">;
  onRetry: (message: ChatMessageEntry) => void;
  onEdit: (message: ChatMessageEntry) => void;
}

/** The side chat drawn by the chat timeline: same bubbles, tool cards, running state, errors and actions. */
export function BtwConversation({ entry, seat, onRetry, onEdit }: BtwConversationProps): ReactElement {
  const { projectId, seatId, displayName } = seat;
  const active = isBtwActive(entry);
  const richContext = useMemo(() => ({ projectId, seatId }), [projectId, seatId]);
  const entries = useMemo(
    () => entry.entries.map((item): ChatEntry => (item.kind === "message" && item.author === "agent" && item.authorLabel === "" ? { ...item, authorLabel: displayName } : item)),
    [entry.entries, displayName],
  );
  // `null` runtime: the seat's own turn has no say in whether this answer is still running.
  const waiting = active && pendingTurnSince(entries, null, { kind: "seat" }, entry.startedAt) !== null;
  return (
    <ChatTimeline
      key={entry.chatSeq}
      entries={entries}
      richContext={richContext}
      pendingSince={waiting ? entry.startedAt : null}
      onRetryMessage={active ? undefined : onRetry}
      onEditResendMessage={active ? undefined : onEdit}
    />
  );
}

export interface BtwChatViewProps {
  seat: SeatInstance;
  /** `null` before the first side question (or after a session change cleared it). */
  entry: BtwEntry | null;
  canAsk: boolean;
  /** Who answers, at the start of the header. */
  lead: ReactNode;
  /** Buttons after "Start over". */
  actions: ReactNode;
}

/** The whole side chat: header, conversation and message box. */
export function BtwChatView({ seat, entry, canAsk, lead, actions }: BtwChatViewProps): ReactElement {
  const { t } = useI18n();
  const { seatId } = seat;
  const answering = isBtwActive(entry);
  const target = useMemo(() => ({ kind: "seat" as const, seatId }), [seatId]);
  const sideChat = useMemo(
    () => ({
      answering,
      ask: (question: string, options: BtwAskOptions): void => void useBtwStore.getState().askFollowUp(seatId, btwQuestionText(question), options),
      stop: (): void => void useBtwStore.getState().cancelBtw(seatId),
    }),
    [answering, seatId],
  );
  const onRetry = useCallback((message: ChatMessageEntry) => void useBtwStore.getState().retryBtw(seatId, message), [seatId]);
  const onEdit = useCallback((message: ChatMessageEntry) => void editResendChatMessage(message, btwDraftKey(seatId), seatId), [seatId]);
  const asked = entry !== null && entry.entries.length > 0;

  const header = (
    <div className="@container flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
      {lead}
      <BtwBadge />
      <BtwContextBadge forkedFromSession={entry?.forkedFromSession ?? null} />
      <div className="ms-auto flex flex-none items-center gap-1">
        {asked && canAsk ? (
          <GuildButton size="xs" variant="ghost" leadingIcon={<RotateCcw />} title={t("btw.restartTip")} aria-label={t("btw.restart")} onClick={() => useBtwStore.getState().restartBtw(seatId)}>
            <span className="hidden @[30rem]:inline">{t("btw.restart")}</span>
          </GuildButton>
        ) : null}
        {actions}
      </div>
    </div>
  );
  const footer = canAsk ? (
    <div className="flex w-full min-w-0 flex-col gap-1.5">
      {entry?.phase === "ended" ? (
        <p role="status" className="px-1 text-[11.5px] text-ink-muted">
          {t("btw.ended")}
        </p>
      ) : null}
      <ComposerBar target={target} commandSeatId={null} sideChat={sideChat} placeholder={t(asked ? "btw.placeholder.next" : "btw.placeholder.first")} autoFocus={!asked} className="w-full" />
    </div>
  ) : null;

  return (
    <WorkbenchPaneLayout header={header} footer={footer} defaultScroll="bottom">
      {asked ? (
        <BtwConversation entry={entry} seat={seat} onRetry={onRetry} onEdit={onEdit} />
      ) : (
        <div className="flex min-w-0 flex-col items-center gap-2 px-4 py-10 text-center">
          <MessageCircleQuestion size={28} aria-hidden="true" className="text-sky-deep/70" />
          <p className="max-w-[40ch] text-[13px] leading-snug text-ink-soft">
            {t(canAsk ? "btw.tab.empty" : "workbench.pane.unavailable", { name: seat.displayName })}
          </p>
        </div>
      )}
    </WorkbenchPaneLayout>
  );
}

export function useCanAskBtw(harness: SeatInstance["harness"] | undefined): boolean {
  return useGuildStore((state) => state.capabilities.btwQuestion) && seatSupportsBtw(harness);
}

/**
 * The `/btw` side chat: a read-only fork of a seat's session that answers beside its running turn. The desktop
 * shows it in its own workbench tab, a phone in place of the seat's chat. Both use the chat's timeline and
 * message box, and neither touches the chat thread or the queue.
 */
import { MAX_BTW_MENTIONS } from "@acr/shared-types";
import type { SeatInstance } from "@acr/shared-types";
import { AtSign, Eye, GitFork, MessageCircleQuestion, Plus, RotateCcw, X } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useEffect, useMemo } from "react";

import { useI18n } from "../../i18n";
import type { ChatEntry, ChatMessageEntry } from "../../services";
import type { BtwAskOptions, BtwEntry } from "../../stores";
import { isBtwActive, openBtw, useBtwStore, useGuildStore, useUiStore } from "../../stores";
import { GuildBadge, GuildButton, pushToast } from "../../ui";
import { requestComposerFocus } from "../review/composerFocus";
import { ChatTimeline } from "../shared/ChatTimeline";
import { pendingTurnSince } from "../shared/workSummary";
import { WorkbenchPaneLayout } from "../workbench/WorkbenchPaneLayout";
import { ComposerBar } from "./ComposerBar";
import { DockPill } from "./DockPill";
import { btwQuestionText, seatSupportsBtw } from "./composer/composerModel";
import { addDraftBtwMention, btwDraftKey, draftKey } from "./composer/drafts";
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
      key={entry.btwId}
      entries={entries}
      richContext={richContext}
      pendingSince={waiting ? entry.startedAt : null}
      onRetryMessage={active ? undefined : onRetry}
      onEditResendMessage={active ? undefined : onEdit}
    />
  );
}

/** Adds the side chat to the message box of its agent's chat, and goes there. */
function mentionInChat({ btwId, seatId, title }: BtwEntry, fallback: string): boolean {
  const draft = draftKey("panel", { kind: "seat", seatId });
  if (!addDraftBtwMention(draft, { btwId, title: title || fallback })) return false;
  useUiStore.getState().openWorkbenchTab({ kind: "seat_chat", seatId, title: seatId }, { preview: false });
  requestComposerFocus(draft);
  return true;
}

export interface BtwChatViewProps {
  btwId: string;
  seat: SeatInstance;
  /** Who answers, at the start of the header. */
  lead: ReactNode;
  /** Buttons before the one that closes the side chat. */
  actions?: ReactNode;
}

/** The whole side chat: header, conversation and message box. */
export function BtwChatView({ btwId, seat, lead, actions }: BtwChatViewProps): ReactElement {
  const { t } = useI18n();
  const { seatId } = seat;
  const entry = useBtwStore((state) => state.byId[btwId] ?? null);
  const listed = useBtwStore((state) => state.listed);
  const canAsk = useCanAskBtw(seat.harness);
  const answering = isBtwActive(entry);
  const unread = entry !== null && !entry.loaded && entry.loadError === null;
  useEffect(() => {
    if (unread) void useBtwStore.getState().loadBtw(btwId);
  }, [btwId, unread]);
  const target = useMemo(() => ({ kind: "seat" as const, seatId }), [seatId]);
  const sideChat = useMemo(
    () => ({
      btwId,
      answering,
      ask: (question: string, options: BtwAskOptions): void => void useBtwStore.getState().askBtw(btwId, btwQuestionText(question), options),
      stop: (): void => void useBtwStore.getState().cancelBtw(btwId),
    }),
    [answering, btwId],
  );
  const onRetry = useCallback((message: ChatMessageEntry) => void useBtwStore.getState().retryBtw(btwId, message), [btwId]);
  const onEdit = useCallback((message: ChatMessageEntry) => void editResendChatMessage(message, btwDraftKey(btwId), seatId), [btwId, seatId]);
  const asked = entry !== null && entry.phase !== "idle";

  const mention = (): void => {
    if (entry && !mentionInChat(entry, t("btw.title"))) pushToast({ tone: "warning", title: t("btw.mention.limit", { count: MAX_BTW_MENTIONS }) });
  };
  const header = (
    <div className="@container flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
      {lead}
      <BtwBadge />
      <BtwContextBadge forkedFromSession={entry?.forkedFromSession ?? null} />
      <div className="ms-auto flex flex-none items-center gap-1">
        {asked && entry.saved ? (
          <GuildButton size="xs" variant="ghost" leadingIcon={<AtSign />} title={t("btw.mentionTip")} onClick={mention}>
            {t("btw.mention")}
          </GuildButton>
        ) : null}
        {asked && canAsk ? (
          <GuildButton size="xs" variant="ghost" iconOnly title={t("btw.newTip")} aria-label={t("btw.new")} onClick={() => openBtw(useBtwStore.getState().emptyBtw(seatId))}>
            <Plus />
          </GuildButton>
        ) : null}
        {actions}
        {entry ? (
          <GuildButton size="xs" variant="ghost" iconOnly title={t("btw.dismiss")} aria-label={t("btw.dismiss")} onClick={() => useBtwStore.getState().confirmClose(btwId)}>
            <X />
          </GuildButton>
        ) : null}
      </div>
    </div>
  );
  const footer =
    canAsk && entry ? (
      <ComposerBar target={target} commandSeatId={null} sideChat={sideChat} placeholder={t(asked ? "btw.placeholder.next" : "btw.placeholder.first")} autoFocus={!asked} className="w-full" />
    ) : null;

  let body: ReactNode;
  if (entry?.loadError) {
    body = (
      <>
        <p className="max-w-[40ch] text-[13px] leading-snug break-words text-ink-soft">{entry.loadError}</p>
        <GuildButton size="sm" variant="ghost" leadingIcon={<RotateCcw />} onClick={() => void useBtwStore.getState().loadBtw(btwId)}>{t("common.retry")}</GuildButton>
      </>
    );
  } else {
    const note = entry === null ? t(listed ? "btw.error.closed" : "common.loading") : asked ? t("common.loading") : t(canAsk ? "btw.tab.empty" : "workbench.pane.unavailable", { name: seat.displayName });
    body = <p role="status" className="max-w-[40ch] text-[13px] leading-snug text-ink-soft">{note}</p>;
  }
  return (
    <WorkbenchPaneLayout header={header} footer={footer} defaultScroll="bottom">
      {asked && entry.entries.length > 0 ? (
        <BtwConversation entry={entry} seat={seat} onRetry={onRetry} onEdit={onEdit} />
      ) : (
        <div className="flex min-w-0 flex-col items-center gap-2 px-4 py-10 text-center">
          <MessageCircleQuestion size={28} aria-hidden="true" className="text-sky-deep/70" />
          {body}
        </div>
      )}
    </WorkbenchPaneLayout>
  );
}

export function useCanAskBtw(harness: SeatInstance["harness"] | undefined): boolean {
  return useGuildStore((state) => state.capabilities.btwQuestion) && seatSupportsBtw(harness);
}

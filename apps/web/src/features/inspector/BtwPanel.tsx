/**
 * `/btw` side-question surfaces. On the desktop a side question opens in its own workbench tab
 * (`BtwTabPane`); the Pocket Companion has no tab bar, so it keeps this compact card above its composer.
 * Both draw the question and its answer with the chat's own timeline while the seat's turn keeps running,
 * and never touch the chat thread or the queue. The pieces below are shared by both.
 */
import type { SeatId } from "@acr/shared-types";
import { Eye, GitFork, MessageCircleQuestion, SendHorizontal, Square, X } from "lucide-react";
import type { FormEvent, KeyboardEvent, ReactElement } from "react";
import { useCallback, useId, useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import type { ChatEntry, ChatMessageEntry } from "../../services";
import type { BtwEntry } from "../../stores";
import { isBtwActive, useBtwStore, useSeat } from "../../stores";
import { GuildBadge, cx } from "../../ui";
import { ChatTimeline } from "../shared/ChatTimeline";
import type { MarkdownRichContext } from "../shared/MarkdownLite";
import { pendingTurnSince } from "../shared/workSummary";
import { DockPill } from "./DockPill";

export const BTW_HEADER_BTN_CLASS =
  "inline-flex h-6 flex-none cursor-pointer items-center gap-1 rounded-pill px-2 text-[11px] font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky disabled:cursor-not-allowed disabled:opacity-55";

/** `/btw` monogram pill. */
export function BtwBadge(): ReactElement {
  return <DockPill className="border-sky/60 text-sky-deep">/btw</DockPill>;
}

/** Where the answer comes from: a read-only fork of the session, or a fresh read-only session. */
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

export interface BtwAskFormProps {
  onAsk: (question: string) => void;
  /** Optional controlled draft so unsent follow-ups survive switching tabs. */
  value?: string;
  onChange?: (value: string) => void;
  autoFocus?: boolean;
  /** Typing stays open, but Send waits until the running answer settles. */
  busy?: boolean;
  /** Roomier field for the workbench tab. */
  size?: "sm" | "md";
}

/** One-line ask field: a new side question replaces the current one. */
export function BtwAskForm({ onAsk, value, onChange, autoFocus = false, busy = false, size = "sm" }: BtwAskFormProps): ReactElement {
  const { t } = useI18n();
  const inputId = useId();
  const [localDraft, setLocalDraft] = useState("");
  const controlled = value !== undefined && onChange !== undefined;
  const draft = controlled ? value : localDraft;
  const setDraft = controlled ? onChange : setLocalDraft;
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const question = draft.trim();
    if (question === "" || busy) return;
    setDraft("");
    onAsk(question);
  };
  const tall = size === "md";
  return (
    <form onSubmit={submit} className="flex w-full min-w-0 items-center gap-1.5">
      <label htmlFor={inputId} className="sr-only">
        {t("btw.ask.placeholder")}
      </label>
      <input
        id={inputId}
        type="text"
        value={draft}
        autoFocus={autoFocus}
        autoComplete="off"
        placeholder={t("btw.ask.placeholder")}
        onChange={(event) => setDraft(event.target.value)}
        className={cx(
          "min-w-0 flex-1 rounded-pill border-[1.5px] border-gold/60 bg-parchment px-3 text-ink outline-none placeholder:text-ink-muted focus-visible:border-gold-deep focus-visible:ring-2 focus-visible:ring-sky/40",
          tall ? "h-9 text-[13px]" : "h-7 text-[12px]",
        )}
      />
      <button
        type="submit"
        title={t("btw.ask.send")}
        disabled={draft.trim() === "" || busy}
        className={cx(BTW_HEADER_BTN_CLASS, "border-[1.5px] border-sky/60 bg-vellum text-sky-deep hover:border-sky-deep hover:bg-sky/15", tall ? "h-9 px-3 text-[12px]" : "h-7")}
      >
        <SendHorizontal size={tall ? 13 : 12} aria-hidden="true" />
        <span>{t("btw.ask.send")}</span>
      </button>
    </form>
  );
}

export interface BtwConversationProps {
  entry: BtwEntry;
  /** The answering seat's name, shown over its replies like a regular chat turn. */
  seatName: string;
  richContext?: MarkdownRichContext;
  /** Unsent text in the ask field, which "Edit & resend" must not replace. */
  draft?: string;
  onDraftChange?: (value: string) => void;
  onAsk: (question: string) => void;
}

/** The side question drawn by the chat timeline: same bubbles, tool cards, running state, errors and actions. */
export function BtwConversation({ entry, seatName, richContext, draft = "", onDraftChange, onAsk }: BtwConversationProps): ReactElement | null {
  const active = isBtwActive(entry);
  const entries = useMemo(
    () => entry.entries.map((item): ChatEntry => (item.kind === "message" && item.author === "agent" && item.authorLabel === "" ? { ...item, authorLabel: seatName } : item)),
    [entry.entries, seatName],
  );
  // `null` runtime: the seat's own turn has no say in whether this answer is still running.
  const waiting = active && pendingTurnSince(entries, null, { kind: "seat" }, entry.startedAt) !== null;
  const askAgain = useCallback((message: ChatMessageEntry) => onAsk(message.text), [onAsk]);
  const editQuestion = useCallback((message: ChatMessageEntry) => onDraftChange?.(message.text), [onDraftChange]);
  if (entries.length === 0) return null;
  return (
    <ChatTimeline
      key={entry.requestSeq}
      entries={entries}
      richContext={richContext}
      pendingSince={waiting ? entry.startedAt : null}
      onRetryMessage={active ? undefined : askAgain}
      onEditResendMessage={active || !onDraftChange || draft.trim() !== "" ? undefined : editQuestion}
    />
  );
}

export interface BtwCardProps {
  entry: BtwEntry;
  /** The answering seat's name over the answer bubble. */
  seatName: string;
  richContext?: MarkdownRichContext;
  /** Phone layout: a shorter answer column so the composer stays in reach. */
  compact?: boolean;
  className?: string;
  draft?: string;
  onDraftChange?: (value: string) => void;
  onAsk: (question: string) => void;
  onStop: () => void;
  onDismiss: () => void;
}

/** Compact presentational card (takes the side question as props so it renders on its own). */
export function BtwCard({ entry, seatName, richContext, compact = false, className, draft, onDraftChange, onAsk, onStop, onDismiss }: BtwCardProps): ReactElement {
  const { t } = useI18n();
  const active = isBtwActive(entry);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    onDismiss();
  };

  return (
    <section
      aria-label={t("btw.title")}
      onKeyDown={onKeyDown}
      className={cx(
        "relative w-full min-w-0 overflow-hidden rounded-xl border border-sky/50 bg-parchment-elevated/90 font-sans text-[12px] text-ink shadow-xs",
        className,
      )}
    >
      <header className="flex min-w-0 items-center gap-1.5 px-2 py-1">
        <MessageCircleQuestion size={14} aria-hidden="true" className="flex-none text-sky-deep" />
        <BtwBadge />
        <BtwContextBadge forkedFromSession={entry.forkedFromSession} />
        <span className="min-w-0 flex-1" />
        {active ? (
          <button type="button" title={t("btw.stop")} onClick={onStop} className={cx(BTW_HEADER_BTN_CLASS, "text-rose-deep hover:bg-rose/15")}>
            <Square size={10} aria-hidden="true" className="fill-current" />
            <span>{t("btw.stop")}</span>
          </button>
        ) : null}
        <button
          type="button"
          title={t("btw.dismiss")}
          aria-label={t("btw.dismiss")}
          onClick={onDismiss}
          className={cx(BTW_HEADER_BTN_CLASS, "w-6 justify-center px-0 text-ink-muted hover:bg-rose/20 hover:text-rose-deep")}
        >
          <X size={12} strokeWidth={2.6} aria-hidden="true" />
        </button>
      </header>
      <div className="flex min-w-0 flex-col gap-1.5 border-t border-sky/30 px-2 py-1.5">
        {entry.entries.length > 0 ? (
          <div className={cx("pcr-scroll overflow-x-hidden overflow-y-auto pe-1 pt-0.5", compact ? "max-h-[min(14rem,35vh)]" : "max-h-56")}>
            <BtwConversation entry={entry} seatName={seatName} richContext={richContext} draft={draft} onDraftChange={onDraftChange} onAsk={onAsk} />
          </div>
        ) : null}
        {active ? null : <BtwAskForm onAsk={onAsk} value={draft} onChange={onDraftChange} autoFocus={entry.phase === "idle"} />}
      </div>
    </section>
  );
}

export interface BtwPanelProps {
  seatId: SeatId;
  richContext?: MarkdownRichContext;
  compact?: boolean;
  className?: string;
}

/** The seat's compact `/btw` card (Pocket Companion), or nothing when no side question is open. */
export function BtwPanel({ seatId, richContext, compact, className }: BtwPanelProps): ReactElement | null {
  const seatName = useSeat(seatId)?.displayName ?? "";
  const entry = useBtwStore((state) => state.bySeat[seatId] ?? null);
  const draft = useBtwStore((state) => state.draftBySeat[seatId] ?? "");
  const onDraftChange = useCallback((value: string) => useBtwStore.getState().setDraft(seatId, value), [seatId]);
  const onAsk = useCallback((question: string) => void useBtwStore.getState().startBtw(seatId, question), [seatId]);
  const onStop = useCallback(() => void useBtwStore.getState().cancelBtw(seatId), [seatId]);
  const onDismiss = useCallback(() => useBtwStore.getState().dismissBtw(seatId), [seatId]);
  if (!entry || !entry.open) return null;
  return (
    <BtwCard
      key={entry.requestSeq}
      entry={entry}
      seatName={seatName}
      richContext={richContext}
      compact={compact}
      className={className}
      draft={draft}
      onDraftChange={onDraftChange}
      onAsk={onAsk}
      onStop={onStop}
      onDismiss={onDismiss}
    />
  );
}

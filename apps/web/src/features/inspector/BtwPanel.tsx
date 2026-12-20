/**
 * `/btw` side-question surfaces. On the desktop a side question opens in its own workbench tab
 * (`BtwTabPane`); the Pocket Companion has no tab bar, so it keeps this compact card above its composer.
 * Both stream the answer of a read-only fork (or a fresh read-only session) while the seat's own turn
 * keeps running, and never touch the chat timeline or the queue. The pieces below are shared by both.
 */
import type { SeatId } from "@acr/shared-types";
import { Check, Copy, Eye, GitFork, Loader2, MessageCircleQuestion, SendHorizontal, Square, TriangleAlert, X } from "lucide-react";
import type { FormEvent, KeyboardEvent, ReactElement } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import type { BtwEntry } from "../../stores";
import { isBtwActive, useBtwStore, useGuildStore, useSeat } from "../../stores";
import { GuildBadge, cx } from "../../ui";
import { showManualCopy, writeClipboardText } from "../shared/clipboard";
import type { MarkdownRichContext } from "../shared/MarkdownLite";
import { MarkdownLite } from "../shared/MarkdownLite";

export const BTW_HEADER_BTN_CLASS =
  "inline-flex h-6 flex-none cursor-pointer items-center gap-1 rounded-full px-2 text-[11px] font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky disabled:cursor-not-allowed disabled:opacity-55";

/** Copies the answer and reports `copied` for a moment (falls back to the manual-copy dialog). */
export function useCopyAnswer(text: string): { copied: boolean; copy: () => Promise<void> } {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);
  const copy = useCallback(async (): Promise<void> => {
    try {
      await writeClipboardText(text);
    } catch {
      showManualCopy(text);
      return;
    }
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setCopied(false);
      timer.current = null;
    }, 1500);
  }, [text]);
  return { copied, copy };
}

/** `/btw` monogram pill. */
export function BtwBadge(): ReactElement {
  return (
    <span className="flex-none rounded-full border border-sky/60 bg-vellum px-1.5 text-[11px] leading-[1.15rem] font-extrabold text-sky-deep">
      /btw
    </span>
  );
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

/** Running, cancelled, or failed; a settled answer shows no badge. */
export function BtwStatusBadge({ phase }: { phase: BtwEntry["phase"] }): ReactElement | null {
  const { t } = useI18n();
  if (phase === "starting" || phase === "streaming") {
    return (
      <GuildBadge size="sm" tone="sky" icon={<Loader2 size={11} strokeWidth={2.6} className="pcr-spin" />} className="flex-none">
        {t(phase === "starting" ? "btw.status.starting" : "btw.status.streaming")}
      </GuildBadge>
    );
  }
  if (phase === "cancelled") {
    return (
      <GuildBadge size="sm" tone="neutral" variant="outline" className="flex-none">
        {t("btw.status.cancelled")}
      </GuildBadge>
    );
  }
  if (phase === "failed") {
    return (
      <GuildBadge size="sm" tone="rose" icon={<TriangleAlert size={11} strokeWidth={2.6} />} className="flex-none">
        {t("btw.status.failed")}
      </GuildBadge>
    );
  }
  return null;
}

/** The read-only tools the side question used (`Read src/config.ts`). */
export function BtwToolChips({ activities }: { activities: readonly string[] }): ReactElement | null {
  const { t } = useI18n();
  if (activities.length === 0) return null;
  return (
    <ul aria-label={t("btw.tools")} className="flex min-w-0 flex-wrap gap-1">
      {activities.map((activity) => (
        <li
          key={activity}
          title={activity}
          className="inline-flex h-5 max-w-full min-w-0 items-center rounded-full border border-gold/50 bg-vellum px-2 text-[11px] font-semibold text-ink-soft"
        >
          <span className="min-w-0 truncate">{activity}</span>
        </li>
      ))}
    </ul>
  );
}

export function BtwErrorCallout({ error }: { error: string | null }): ReactElement {
  const { t } = useI18n();
  return (
    <p role="alert" className="flex min-w-0 items-start gap-1.5 rounded-lg border border-rose/45 bg-rose/10 px-2 py-1 text-[12px] leading-snug text-rose-deep">
      <TriangleAlert size={13} aria-hidden="true" className="mt-px flex-none" />
      <span className="min-w-0 break-words">{error ?? t("btw.error.generic")}</span>
    </p>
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
          "min-w-0 flex-1 rounded-full border-[1.5px] border-gold/60 bg-parchment px-3 text-ink outline-none placeholder:text-ink-muted focus-visible:border-gold-deep focus-visible:ring-2 focus-visible:ring-sky/40",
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

const BUBBLE_HEADER_CLASS = "flex min-w-0 max-w-full items-center gap-1 px-1 text-[10.5px] leading-none font-bold text-ink-muted";

export interface BtwConversationProps {
  entry: BtwEntry;
  /** The answering seat's name, shown over its bubble like a regular chat turn. */
  seatName: string;
  richContext?: MarkdownRichContext;
  /** Phone card: slightly smaller type. */
  compact?: boolean;
  className?: string;
}

/**
 * The side question and its answer as regular chat bubbles: the question in the right-aligned user bubble, the
 * tools it used and the streamed answer in the left-aligned assistant bubble. The `role="log"` wrapper lets
 * the Modern and Cyberpunk themes style these bubbles exactly like the conversation's.
 */
export function BtwConversation({ entry, seatName, richContext, compact = false, className }: BtwConversationProps): ReactElement | null {
  const { t } = useI18n();
  const preferredUserName = useGuildStore((state) => state.settings?.preferredUserName?.trim() || "");
  const active = isBtwActive(entry);
  const hasText = entry.text.length > 0;
  const failed = entry.phase === "failed";
  const showAnswer = hasText || active || failed || entry.toolActivities.length > 0;
  if (!entry.question && !showAnswer) return null;
  const typeScale = compact ? "text-[12.5px] leading-[1.45]" : undefined;
  return (
    <div role="log" aria-label={t("btw.title")} className={cx("flex min-w-0 flex-col", compact ? "gap-2" : "gap-2.5", className)}>
      {entry.question ? (
        <div className="flex max-w-[92%] flex-col items-end gap-1 self-end">
          <div className={cx(BUBBLE_HEADER_CLASS, "justify-end")}>
            <span className="truncate">{preferredUserName || t("chat.guildMaster")}</span>
          </div>
          <div className="max-w-full rounded-2xl rounded-br-md border-2 border-sky/60 bg-sky/10 px-2.5 py-1.5 shadow-xs">
            <p className={cx("whitespace-pre-wrap break-words text-ink", typeScale ?? "text-[13px] leading-[1.45]")}>{entry.question}</p>
          </div>
        </div>
      ) : null}
      {showAnswer ? (
        <div aria-busy={active} className="flex max-w-[92%] min-w-0 flex-col items-start gap-1 self-start">
          <div className={BUBBLE_HEADER_CLASS}>
            <span className="truncate">{seatName}</span>
          </div>
          <BtwToolChips activities={entry.toolActivities} />
          {hasText || active ? (
            <div className="max-w-full min-w-0 rounded-2xl rounded-bl-md border-2 border-gold/50 bg-parchment-elevated px-2.5 py-1.5 shadow-xs">
              {hasText ? (
                <MarkdownLite text={entry.text} className={typeScale} richContext={richContext} />
              ) : (
                <p role="status" className="flex items-center gap-1.5 text-[12.5px] text-ink-muted">
                  <Loader2 size={13} aria-hidden="true" className="pcr-spin flex-none text-sky-deep" />
                  {t(entry.phase === "starting" ? "btw.status.starting" : "btw.status.streaming")}
                </p>
              )}
            </div>
          ) : null}
          {failed ? <BtwErrorCallout error={entry.error} /> : null}
        </div>
      ) : null}
    </div>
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
  const { copied, copy } = useCopyAnswer(entry.text);
  const active = isBtwActive(entry);
  const hasText = entry.text.length > 0;
  const hasConversation = entry.question.length > 0 || hasText || active || entry.phase === "failed" || entry.toolActivities.length > 0;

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
        <BtwStatusBadge phase={entry.phase} />
        {active ? (
          <button type="button" title={t("btw.stop")} onClick={onStop} className={cx(BTW_HEADER_BTN_CLASS, "text-rose-deep hover:bg-rose/15")}>
            <Square size={10} aria-hidden="true" className="fill-current" />
            <span>{t("btw.stop")}</span>
          </button>
        ) : null}
        {hasText ? (
          <button
            type="button"
            title={copied ? t("common.copied") : t("btw.copy")}
            aria-label={copied ? t("common.copied") : t("btw.copy")}
            onClick={() => void copy()}
            className={cx(BTW_HEADER_BTN_CLASS, "w-6 justify-center px-0", copied ? "text-mint-deep" : "text-ink-soft hover:bg-vellum hover:text-ink")}
          >
            {copied ? <Check size={12} strokeWidth={2.6} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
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
        {hasConversation ? (
          <BtwConversation
            entry={entry}
            seatName={seatName}
            richContext={richContext}
            compact
            className={cx("pcr-scroll overflow-y-auto pe-1 pt-0.5", compact ? "max-h-[min(14rem,35vh)]" : "max-h-56")}
          />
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

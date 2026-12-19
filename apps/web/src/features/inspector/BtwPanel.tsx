/**
 * `/btw` side-question card, pinned right above the seat composer. It streams the answer of a read-only
 * fork (or a fresh read-only session) while the seat's own turn keeps running, and never touches the chat
 * timeline or the queue. Stop, copy and dismiss live in the header; once the answer settles, another side
 * question can be asked from the card itself. Escape inside the card dismisses it.
 */
import type { SeatId } from "@acr/shared-types";
import { Check, Copy, Eye, GitFork, Loader2, MessageCircleQuestion, SendHorizontal, Square, TriangleAlert, X } from "lucide-react";
import type { FormEvent, KeyboardEvent, ReactElement } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import type { BtwEntry } from "../../stores";
import { isBtwActive, useBtwStore } from "../../stores";
import { GuildBadge, cx } from "../../ui";
import { showManualCopy, writeClipboardText } from "../shared/clipboard";
import type { MarkdownRichContext } from "../shared/MarkdownLite";
import { MarkdownLite } from "../shared/MarkdownLite";

const HEADER_BTN_CLASS =
  "inline-flex h-6 flex-none cursor-pointer items-center gap-1 rounded-full px-2 text-[11px] font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky disabled:cursor-not-allowed disabled:opacity-55";

export interface BtwCardProps {
  entry: BtwEntry;
  richContext?: MarkdownRichContext;
  /** Phone layout: a shorter answer column so the composer stays in reach. */
  compact?: boolean;
  className?: string;
  onAsk: (question: string) => void;
  onStop: () => void;
  onDismiss: () => void;
}

/** Presentational card (kept free of the store so it renders on its own). */
export function BtwCard({ entry, richContext, compact = false, className, onAsk, onStop, onDismiss }: BtwCardProps): ReactElement {
  const { t } = useI18n();
  const inputId = useId();
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyTimer.current !== null) clearTimeout(copyTimer.current);
  }, []);

  const active = isBtwActive(entry);
  const canAsk = !active;
  const hasText = entry.text.length > 0;

  const copy = useCallback(async (): Promise<void> => {
    try {
      await writeClipboardText(entry.text);
    } catch {
      showManualCopy(entry.text);
      return;
    }
    setCopied(true);
    if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => {
      setCopied(false);
      copyTimer.current = null;
    }, 1500);
  }, [entry.text]);

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const question = draft.trim();
    if (question === "") return;
    setDraft("");
    onAsk(question);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    onDismiss();
  };

  const statusBadge = active ? (
    <GuildBadge size="sm" tone="sky" icon={<Loader2 size={11} strokeWidth={2.6} className="pcr-spin" />} className="flex-none">
      {t(entry.phase === "starting" ? "btw.status.starting" : "btw.status.streaming")}
    </GuildBadge>
  ) : entry.phase === "cancelled" ? (
    <GuildBadge size="sm" tone="neutral" variant="outline" className="flex-none">
      {t("btw.status.cancelled")}
    </GuildBadge>
  ) : entry.phase === "failed" ? (
    <GuildBadge size="sm" tone="rose" icon={<TriangleAlert size={11} strokeWidth={2.6} />} className="flex-none">
      {t("btw.status.failed")}
    </GuildBadge>
  ) : null;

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
        <span className="flex-none rounded-full border border-sky/60 bg-vellum px-1.5 text-[11px] leading-[1.15rem] font-extrabold text-sky-deep">
          /btw
        </span>
        {entry.forkedFromSession === null ? null : (
          <GuildBadge
            size="sm"
            tone="lavender"
            variant="outline"
            icon={entry.forkedFromSession ? <GitFork size={11} strokeWidth={2.4} /> : <Eye size={11} strokeWidth={2.4} />}
            title={t(entry.forkedFromSession ? "btw.context.forkTip" : "btw.context.freshTip")}
            className="min-w-0 shrink"
          >
            <span className="min-w-0 truncate">{t(entry.forkedFromSession ? "btw.context.fork" : "btw.context.fresh")}</span>
          </GuildBadge>
        )}
        <span className="min-w-0 flex-1" />
        {statusBadge}
        {active ? (
          <button type="button" title={t("btw.stop")} onClick={onStop} className={cx(HEADER_BTN_CLASS, "text-rose-deep hover:bg-rose/15")}>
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
            className={cx(HEADER_BTN_CLASS, "w-6 justify-center px-0", copied ? "text-mint-deep" : "text-ink-soft hover:bg-vellum hover:text-ink")}
          >
            {copied ? <Check size={12} strokeWidth={2.6} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          </button>
        ) : null}
        <button
          type="button"
          title={t("btw.dismiss")}
          aria-label={t("btw.dismiss")}
          onClick={onDismiss}
          className={cx(HEADER_BTN_CLASS, "w-6 justify-center px-0 text-ink-muted hover:bg-rose/20 hover:text-rose-deep")}
        >
          <X size={12} strokeWidth={2.6} aria-hidden="true" />
        </button>
      </header>
      <div className="flex min-w-0 flex-col gap-1.5 border-t border-sky/30 px-2 py-1.5">
        {entry.question ? (
          <p title={entry.question} className="line-clamp-2 min-w-0 break-words border-s-2 border-sky/50 ps-2 text-[12px] leading-snug text-ink-soft italic">
            {entry.question}
          </p>
        ) : null}
        {entry.toolActivities.length > 0 ? (
          <ul aria-label={t("btw.tools")} className="flex min-w-0 flex-wrap gap-1">
            {entry.toolActivities.map((activity) => (
              <li
                key={activity}
                title={activity}
                className="inline-flex h-5 max-w-full min-w-0 items-center rounded-full border border-gold/50 bg-vellum px-2 text-[11px] font-semibold text-ink-soft"
              >
                <span className="min-w-0 truncate">{activity}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {hasText ? (
          <div aria-busy={active} className={cx("pcr-scroll min-w-0 overflow-y-auto pe-1", compact ? "max-h-[min(14rem,35vh)]" : "max-h-56")}>
            <MarkdownLite text={entry.text} className="text-[12.5px] leading-[1.45]" richContext={richContext} />
          </div>
        ) : null}
        {entry.phase === "failed" ? (
          <p role="alert" className="flex min-w-0 items-start gap-1.5 rounded-lg border border-rose/45 bg-rose/10 px-2 py-1 text-[12px] leading-snug text-rose-deep">
            <TriangleAlert size={13} aria-hidden="true" className="mt-px flex-none" />
            <span className="min-w-0 break-words">{entry.error ?? t("btw.error.generic")}</span>
          </p>
        ) : null}
        {canAsk ? (
          <form onSubmit={submit} className="flex min-w-0 items-center gap-1.5">
            <label htmlFor={inputId} className="sr-only">
              {t("btw.ask.placeholder")}
            </label>
            <input
              id={inputId}
              type="text"
              value={draft}
              autoFocus={entry.phase === "idle"}
              autoComplete="off"
              placeholder={t("btw.ask.placeholder")}
              onChange={(event) => setDraft(event.target.value)}
              className="h-7 min-w-0 flex-1 rounded-full border-[1.5px] border-gold/60 bg-parchment px-3 text-[12px] text-ink outline-none placeholder:text-ink-muted focus-visible:border-gold-deep focus-visible:ring-2 focus-visible:ring-sky/40"
            />
            <button
              type="submit"
              title={t("btw.ask.send")}
              disabled={draft.trim() === ""}
              className={cx(HEADER_BTN_CLASS, "h-7 border-[1.5px] border-sky/60 bg-vellum text-sky-deep hover:border-sky-deep hover:bg-sky/15")}
            >
              <SendHorizontal size={12} aria-hidden="true" />
              <span>{t("btw.ask.send")}</span>
            </button>
          </form>
        ) : null}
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

/** The seat's `/btw` card, or nothing when no side question is open. */
export function BtwPanel({ seatId, richContext, compact, className }: BtwPanelProps): ReactElement | null {
  const entry = useBtwStore((state) => state.bySeat[seatId] ?? null);
  const onAsk = useCallback((question: string) => void useBtwStore.getState().startBtw(seatId, question), [seatId]);
  const onStop = useCallback(() => void useBtwStore.getState().cancelBtw(seatId), [seatId]);
  const onDismiss = useCallback(() => useBtwStore.getState().dismissBtw(seatId), [seatId]);
  if (!entry || !entry.open) return null;
  return (
    <BtwCard
      key={entry.requestSeq}
      entry={entry}
      richContext={richContext}
      compact={compact}
      className={className}
      onAsk={onAsk}
      onStop={onStop}
      onDismiss={onDismiss}
    />
  );
}

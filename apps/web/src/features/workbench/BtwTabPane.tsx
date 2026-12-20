/**
 * A seat's `/btw` side question in its own workbench tab: the quoted question, the read-only tools it used,
 * the full streamed answer, and a docked field for the next side question. The conversation tab keeps all
 * of its height. Closing the tab cancels and clears the side question (see `btwTabSync`).
 */
import type { SeatInstance } from "@acr/shared-types";
import { Check, Copy, Loader2, MessageCircleQuestion, MessageSquare, Square, X } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useMemo } from "react";

import { useI18n } from "../../i18n";
import type { BtwEntry } from "../../stores";
import { isBtwActive, useBtwStore, useGuildStore, useSeat, useUiStore } from "../../stores";
import { CharacterPortraitFrame, GuildButton, cx } from "../../ui";
import { BtwAskForm, BtwBadge, BtwContextBadge, BtwErrorCallout, BtwStatusBadge, BtwToolChips, useCopyAnswer } from "../inspector/BtwPanel";
import { seatSupportsBtw } from "../inspector/composer/composerModel";
import type { MarkdownRichContext } from "../shared/MarkdownLite";
import { MarkdownLite } from "../shared/MarkdownLite";
import { WorkbenchPaneLayout } from "./WorkbenchPaneLayout";
import type { WorkbenchTab } from "./workbenchTypes";

export interface BtwTabViewProps {
  seat: SeatInstance;
  /** `null` before the first side question (or after a session change cleared it). */
  entry: BtwEntry | null;
  canAsk: boolean;
  richContext?: MarkdownRichContext;
  draft?: string;
  onDraftChange?: (value: string) => void;
  onAsk: (question: string) => void;
  onStop: () => void;
  onOpenConversation: () => void;
  onClose: () => void;
}

/** Presentational tab body (kept free of the stores so it renders on its own). */
export function BtwTabView({ seat, entry, canAsk, richContext, draft, onDraftChange, onAsk, onStop, onOpenConversation, onClose }: BtwTabViewProps): ReactElement {
  const { t } = useI18n();
  const text = entry?.text ?? "";
  const { copied, copy } = useCopyAnswer(text);
  const active = isBtwActive(entry);
  const hasText = text.length > 0;
  const question = entry?.question ?? "";

  const header = (
    <div className="@container flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
      <span title={seat.displayName} className="inline-flex max-w-full min-w-0 shrink items-center gap-1.5 rounded-full border border-gold/50 bg-parchment-elevated py-0.5 ps-0.5 pe-2">
        <CharacterPortraitFrame family={seat.canonicalModelFamily} name={seat.displayName} seatRole={seat.seatRole} size={20} showCrown={false} framed={false} className="flex-none" />
        <span className="min-w-0 truncate text-[12.5px] font-extrabold text-ink">{seat.displayName}</span>
      </span>
      <BtwBadge />
      <BtwContextBadge forkedFromSession={entry?.forkedFromSession ?? null} />
      <div className="ms-auto flex flex-none items-center gap-1">
        {entry ? <BtwStatusBadge phase={entry.phase} /> : null}
        {active ? (
          <GuildButton size="xs" variant="ghost" leadingIcon={<Square className="fill-current" />} title={t("btw.stop")} onClick={onStop} className="text-rose-deep">
            {t("btw.stop")}
          </GuildButton>
        ) : null}
        <GuildButton size="xs" variant="ghost" leadingIcon={<MessageSquare />} title={t("btw.openConversation")} aria-label={t("btw.openConversation")} onClick={onOpenConversation}>
          <span className="hidden @[34rem]:inline">{t("btw.openConversation")}</span>
        </GuildButton>
        {hasText ? (
          <GuildButton
            size="xs"
            variant="ghost"
            iconOnly
            title={copied ? t("common.copied") : t("btw.copy")}
            aria-label={copied ? t("common.copied") : t("btw.copy")}
            onClick={() => void copy()}
            className={cx(copied && "text-mint-deep")}
          >
            {copied ? <Check /> : <Copy />}
          </GuildButton>
        ) : null}
        <GuildButton size="xs" variant="ghost" iconOnly title={t("btw.dismiss")} aria-label={t("btw.dismiss")} onClick={onClose}>
          <X />
        </GuildButton>
      </div>
    </div>
  );

  const footer = canAsk ? (
    <BtwAskForm onAsk={onAsk} value={draft} onChange={onDraftChange} busy={active} autoFocus={!entry || entry.phase === "idle"} size="md" />
  ) : null;

  return (
    <WorkbenchPaneLayout header={header} footer={footer}>
      <section aria-label={t("btw.title")} className="flex min-w-0 flex-col gap-3 font-sans text-ink">
        {question ? (
          <blockquote className="min-w-0 whitespace-pre-wrap break-words rounded-e-lg border-s-[3px] border-sky/60 bg-sky/8 px-3 py-2 text-[13px] leading-snug text-ink-soft italic">
            {question}
          </blockquote>
        ) : null}
        {entry ? <BtwToolChips activities={entry.toolActivities} /> : null}
        {hasText ? (
          <div aria-busy={active} className="min-w-0">
            <MarkdownLite text={text} className="text-[13.5px] leading-[1.55]" richContext={richContext} />
          </div>
        ) : active ? (
          <p role="status" className="flex items-center gap-2 text-[12.5px] text-ink-muted">
            <Loader2 size={14} aria-hidden="true" className="pcr-spin flex-none text-sky-deep" />
            {t(entry?.phase === "starting" ? "btw.status.starting" : "btw.status.streaming")}
          </p>
        ) : null}
        {entry?.phase === "failed" ? <BtwErrorCallout error={entry.error} /> : null}
        {!question && !hasText && !active ? (
          <div className="flex min-w-0 flex-col items-center gap-2 px-4 py-10 text-center">
            <MessageCircleQuestion size={28} aria-hidden="true" className="text-sky-deep/70" />
            <p className="max-w-[40ch] text-[13px] leading-snug text-ink-soft">
              {t(canAsk ? "btw.tab.empty" : "workbench.pane.unavailable", { name: seat.displayName })}
            </p>
          </div>
        ) : null}
      </section>
    </WorkbenchPaneLayout>
  );
}

export interface BtwTabPaneProps {
  groupId: string;
  tab: WorkbenchTab;
}

export function BtwTabPane({ groupId, tab }: BtwTabPaneProps): ReactElement {
  const { t } = useI18n();
  const seatId = tab.seatId ?? null;
  const seat = useSeat(seatId);
  const entry = useBtwStore((state) => (seatId ? (state.bySeat[seatId] ?? null) : null));
  const draft = useBtwStore((state) => (seatId ? (state.draftBySeat[seatId] ?? "") : ""));
  const canAsk = useGuildStore((state) => state.capabilities.btwQuestion) && seatSupportsBtw(seat?.harness);
  const richContext = useMemo(() => (seat ? { projectId: seat.projectId, seatId: seat.seatId } : undefined), [seat]);

  const onDraftChange = useCallback((value: string) => {
    if (seatId) useBtwStore.getState().setDraft(seatId, value);
  }, [seatId]);
  const onAsk = useCallback((question: string) => {
    if (seatId) void useBtwStore.getState().startBtw(seatId, question);
  }, [seatId]);
  const onStop = useCallback(() => {
    if (seatId) void useBtwStore.getState().cancelBtw(seatId);
  }, [seatId]);
  const onClose = useCallback(() => useUiStore.getState().closeWorkbenchTab(groupId, tab.id), [groupId, tab.id]);
  const onOpenConversation = useCallback(() => {
    if (seat) useUiStore.getState().openWorkbenchTab({ kind: "seat_chat", seatId: seat.seatId, title: seat.displayName }, { preview: false });
  }, [seat]);

  if (!seat) return <p role="status" className="p-4 text-center text-[13px] text-ink-muted">{t("workbench.pane.unavailable")}</p>;
  return (
    <BtwTabView
      seat={seat}
      entry={entry}
      canAsk={canAsk}
      richContext={richContext}
      draft={draft}
      onDraftChange={onDraftChange}
      onAsk={onAsk}
      onStop={onStop}
      onOpenConversation={onOpenConversation}
      onClose={onClose}
    />
  );
}

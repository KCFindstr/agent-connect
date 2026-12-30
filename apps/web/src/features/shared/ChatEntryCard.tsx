/** One chat timeline entry: messages, thinking, collapsible tool calls & diffs, inter-agent cards, command results. */
import type { QuotaResume } from "@acr/shared-types";
import { AlertCircle, ArrowDownLeft, ArrowUpRight, Check, Clock, Copy, ListChecks, Pencil, RotateCcw, RotateCw, Terminal, Wrench } from "lucide-react";
import type { ReactElement, ReactNode, RefObject } from "react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import type {
  ChatAgentExchangeEntry,
  ChatCommandResultEntry,
  ChatDiffEntry,
  ChatEntry,
  ChatMessageEntry,
  ChatScheduledWakeEntry,
  ChatTone,
  ChatToolCallEntry,
} from "../../services";
import { findSeat, useGuildStore, useUserName } from "../../stores";
import { useDevicePref } from "../../stores/devicePrefs";
import type { JewelTone } from "../../ui";
import { GuildBadge, cx, seatVisualFamily, toneClass } from "../../ui";
import { diffReviewKey } from "../review/reviewDraftStore";
import { openRichTarget } from "../workbench/openRichTarget";
import { BidiSafeText } from "./bidiSafe";
import { Collapsible } from "./Collapsible";
import type { DiffReviewTarget } from "./DiffBlock";
import { DiffBlock, DiffStatCounts, diffStats } from "./DiffBlock";
import { useFormatters } from "./format";
import type { MarkdownRichContext } from "./MarkdownLite";
import { MarkdownLite } from "./MarkdownLite";
import { QuotaResumeNotice } from "./QuotaResumeNotice";
import { AgentChip } from "./RichChips";
import { PreviewButton } from "./PreviewButton";
import { pathBasename } from "./richMedia";
import { SentFiles } from "./SentFiles";
import { SentRefs } from "./SentRefs";
import { ToolCallCard } from "./ToolCallCard";
import { filePreviewTarget } from "./toolPreview";
import { useCanOpenRichTargets } from "./useCanOpenRichTargets";
import { useNow } from "./useNow";
import { ActivityView, LiveElapsed, LiveLabel, ThinkingView } from "./WorkViews";
import type { WorkEntry } from "./workSummary";
import { writeClipboardText } from "./clipboard";
import { countWork, describeWork, formatElapsed, liveStatus, liveStatusText } from "./workSummary";

const RESULT_TONE: Readonly<Record<ChatTone, JewelTone>> = { info: "sky", success: "mint", warning: "gold", danger: "rose" };

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await writeClipboardText(text);
    return true;
  } catch {
    return false;
  }
}

export const MESSAGE_ACTION_BTN_CLASS =
  "inline-flex cursor-pointer items-center gap-1 rounded-md border border-gold/40 bg-parchment-elevated/90 px-1.5 py-0.5 text-[10px] font-bold text-ink-soft transition-colors hover:border-gold hover:bg-vellum hover:text-ink";

export const MESSAGE_ACTION_BTN_DISABLED_CLASS =
  "inline-flex cursor-default items-center gap-1 rounded-md border border-gold/30 bg-parchment-elevated/60 px-1.5 py-0.5 text-[10px] font-bold text-ink-soft opacity-45";

/** Keeps itself current: message cards only draw again when the message changes. */
function RelativeTime({ at }: { at: string }): ReactElement {
  const { relative } = useFormatters();
  useNow(30_000);
  return <>{relative(at)}</>;
}

/** Without a mouse, a tap on a message shows its buttons until another place is tapped (`.pcr-quiet-host`). */
function useTapActive(): { ref: RefObject<HTMLDivElement | null>; onClick: () => void; "data-active": boolean } {
  const ref = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);
  useEffect(() => {
    if (!active) return undefined;
    // A scroll ends in `pointercancel`, so it leaves the buttons.
    const onPointerUp = (event: PointerEvent): void => {
      if (!(event.target instanceof Node && ref.current?.contains(event.target))) setActive(false);
    };
    document.addEventListener("pointerup", onPointerUp, true);
    return () => document.removeEventListener("pointerup", onPointerUp, true);
  }, [active]);
  return { ref, onClick: () => setActive(true), "data-active": active };
}

type DeliveryState = NonNullable<ChatMessageEntry["delivery"]>;

/** Where a message is on its way to the agent: the same words and look for prompts and companion messages. */
function DeliveryLabel({ state, className }: { state: DeliveryState; className?: string }): ReactElement {
  const { t } = useI18n();
  return (
    <span className={cx("text-[10.5px] leading-none font-bold", state === "failed" ? "text-rose-deep" : "text-ink-muted", className)}>
      {t(`chat.delivery.${state}`)}
    </span>
  );
}

function MessageView({
  entry,
  actions,
  richContext,
  hideHeader = false,
  onRetryMessage,
  onEditResendMessage,
  quotaResume = null,
  onSetQuotaResume,
  quotaResumeNowMs,
}: {
  entry: ChatMessageEntry;
  actions?: ReactNode;
  richContext?: MarkdownRichContext;
  hideHeader?: boolean;
  onRetryMessage?: (entry: ChatMessageEntry) => void;
  onEditResendMessage?: (entry: ChatMessageEntry) => void;
  quotaResume?: QuotaResume | null;
  onSetQuotaResume?: (operationId: string, enabled: boolean) => Promise<void>;
  quotaResumeNowMs?: number;
}): ReactElement {
  const { t } = useI18n();
  const userName = useUserName();
  const tapActive = useTapActive();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    const ok = await copyTextToClipboard(entry.text);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1500);
  }, [entry.text]);

  const activeQuotaResume =
    quotaResume && entry.turnId && quotaResume.turnId === entry.turnId ? quotaResume : null;

  if (entry.author === "system") {
    if (entry.id.startsWith("turn-error-")) {
      return (
        <div
          {...tapActive}
          role="alert"
          className="pcr-quiet-host flex max-w-[92%] flex-col gap-2 self-start rounded-2xl border-2 border-rose/50 bg-rose/10 px-3 py-2 text-rose-deep shadow-xs"
        >
          <div className="flex items-start gap-2">
            <AlertCircle size={14} aria-hidden="true" className="mt-0.5 flex-none" />
            <div className="min-w-0 flex-1 break-words">
              <MarkdownLite text={entry.text} className="text-[12px] leading-snug" richContext={richContext} />
            </div>
            {entry.text.trim().length > 0 ? (
              <button
                type="button"
                onClick={() => void handleCopy()}
                aria-label={copied ? t("chat.message.copied") : t("chat.message.copy")}
                title={copied ? t("chat.message.copied") : t("chat.message.copy")}
                data-shown={copied || undefined}
                className={cx(
                  "pcr-quiet inline-flex flex-none cursor-pointer items-center rounded-md border px-1.5 py-0.5 text-[10px] font-bold",
                  copied ? "border-mint/60 bg-mint/15 text-mint-deep" : "border-rose/40 bg-parchment-elevated/90 text-rose-deep hover:border-rose",
                )}
              >
                {copied ? <Check size={11} strokeWidth={2.5} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
              </button>
            ) : null}
          </div>
          {activeQuotaResume ? (
            <QuotaResumeNotice
              quotaResume={activeQuotaResume}
              seatId={entry.seatId ?? richContext?.seatId}
              onToggle={onSetQuotaResume}
              embedded
              nowMs={quotaResumeNowMs}
            />
          ) : null}
        </div>
      );
    }
    return (
      <div className="mx-auto max-w-[92%] rounded-pill bg-vellum px-2.5 py-0.5 text-center text-ink-soft">
        <MarkdownLite text={entry.text} className="text-[11.5px] leading-snug" richContext={richContext} />
      </div>
    );
  }
  const human = entry.author === "human";
  const childPrompt = entry.id.startsWith("child-prompt-");
  const rightAligned = human || childPrompt;
  const attachments = entry.attachments ?? [];
  const canCopy = entry.text.trim().length > 0;
  const canRetry =
    human &&
    Boolean(onRetryMessage) &&
    (entry.delivery === "failed" ||
      entry.delivery === "canceled" ||
      entry.delivery === "unknown" ||
      entry.turnStatus === "failed" ||
      entry.turnStatus === "interrupted");
  const canEditResend =
    human &&
    Boolean(onEditResendMessage) &&
    (entry.text.trim().length > 0 || (entry.delivery === "queued" && attachments.length > 0)) &&
    entry.delivery !== "sending";
  const hasToolbar = canCopy || canRetry || canEditResend || Boolean(actions);
  const showHeader = !hideHeader;
  /** The one button of an agent's message without a header stands in the free space next to the bubble. */
  const besideBubble = !showHeader && !rightAligned;

  const quietToolbar = hasToolbar ? (
    <span data-shown={copied || undefined} className="pcr-quiet inline-flex items-center gap-1">
      {canCopy ? (
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label={copied ? t("chat.message.copied") : t("chat.message.copy")}
          title={copied ? t("chat.message.copied") : t("chat.message.copy")}
          className={cx(
            "inline-flex cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-bold transition-colors",
            copied
              ? "border-mint/60 bg-mint/15 text-mint-deep"
              : "border-gold/40 bg-parchment-elevated/90 text-ink-soft hover:border-gold hover:bg-vellum hover:text-ink",
          )}
        >
          {copied ? <Check size={11} strokeWidth={2.5} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
          {copied && !besideBubble ? <span>{t("chat.message.copied")}</span> : null}
        </button>
      ) : null}
      {canRetry && onRetryMessage ? (
        <button
          type="button"
          onClick={() => onRetryMessage(entry)}
          aria-label={t("chat.message.retry")}
          title={t("chat.message.retry")}
          className={MESSAGE_ACTION_BTN_CLASS}
        >
          <RotateCcw size={11} aria-hidden="true" />
        </button>
      ) : null}
      {canEditResend && onEditResendMessage ? (
        <button
          type="button"
          onClick={() => onEditResendMessage(entry)}
          aria-label={t(entry.delivery === "queued" ? "composer.queue.edit" : "chat.message.editResend")}
          title={t(entry.delivery === "queued" ? "composer.queue.edit" : "chat.message.editResend")}
          className={MESSAGE_ACTION_BTN_CLASS}
        >
          <Pencil size={11} aria-hidden="true" />
        </button>
      ) : null}
      {actions}
    </span>
  ) : null;

  return (
    <div {...tapActive} className={cx("pcr-quiet-host relative flex max-w-[92%] flex-col gap-1", rightAligned ? "self-end items-end" : "self-start items-start")}>
      {showHeader ? (
        <div className={cx("flex flex-wrap items-center gap-1 px-1 text-[10.5px] leading-none font-bold text-ink-muted", rightAligned && "justify-end")}>
          {rightAligned ? quietToolbar : null}
          <span>
            {human ? userName : entry.authorLabel} · <RelativeTime at={entry.createdAt} />
          </span>
          {!rightAligned ? quietToolbar : null}
        </div>
      ) : quietToolbar ? (
        <div className={cx("absolute z-10", besideBubble ? "start-full top-2 flex ps-1" : "-top-2.5 start-2")}>{quietToolbar}</div>
      ) : null}
      {entry.text.trim() === "" && attachments.length > 0 ? null : (
        <div
          className={cx(
            "max-w-full rounded-2xl border-2 px-2.5 py-1.5 shadow-xs",
            rightAligned ? "rounded-br-md border-sky/60 bg-sky/10" : "rounded-bl-md border-gold/50 bg-parchment-elevated",
          )}
        >
          <MarkdownLite text={entry.text} richContext={richContext} {...(human ? { typed: { command: entry.isCommand, files: entry.fileMentions, everyProject: true } } : {})} />
        </div>
      )}
      <SentFiles attachments={attachments} className={rightAligned ? "justify-end" : undefined} />
      <SentRefs refs={entry} projectId={richContext?.projectId} />
      {human && entry.delivery && entry.delivery !== "delivered" ? <DeliveryLabel state={entry.delivery} className="px-1" /> : null}
      {activeQuotaResume ? (
        <QuotaResumeNotice
          quotaResume={activeQuotaResume}
          seatId={entry.seatId ?? richContext?.seatId}
          onToggle={onSetQuotaResume}
          nowMs={quotaResumeNowMs}
        />
      ) : null}
    </div>
  );
}

function ToolCallView({ entry, nested, richContext }: { entry: ChatToolCallEntry; nested: boolean; richContext?: MarkdownRichContext }): ReactElement {
  return <ToolCallCard entry={entry} compact={nested} richContext={richContext} />;
}

const PEER_SLOT = "\u0000";

function DiffView({ entry, actions, richContext }: { entry: ChatDiffEntry; actions?: ReactNode; richContext?: MarkdownRichContext }): ReactElement {
  const { t } = useI18n();
  const expandDiffs = useDevicePref("chat.expandDiffs");
  const projectId = richContext?.projectId;
  // Only diffs with a known project and file can take review comments; anywhere else stays read-only.
  const reviewTarget: DiffReviewTarget | undefined =
    projectId !== undefined && entry.filePath !== ""
      ? { reviewKey: diffReviewKey(entry.seatId, entry.turnId ?? entry.id, entry.filePath), title: pathBasename(entry.filePath), relPath: entry.filePath, projectId }
      : undefined;
  const stats = diffStats(entry.unifiedDiff);
  const title = entry.filePath || t("chat.diff.changes");
  const fileCountLabel =
    stats.files !== null && (entry.filePath === "" || stats.files > 1)
      ? t(stats.files === 1 ? "changes.files.one" : "changes.files", { count: stats.files })
      : null;
  const oneFile = entry.filePath !== "" && (stats.files ?? 1) === 1 && !entry.unifiedDiff.includes("\n+++ /dev/null");
  const preview = oneFile ? <PreviewButton target={filePreviewTarget(entry.filePath)} richContext={richContext} /> : null;
  if (stats.isSummaryOnly) {
    return (
      <div className="flex w-fit max-w-full flex-wrap items-center gap-x-2 gap-y-1 self-start rounded-xl border-2 border-gold/60 bg-parchment-elevated px-2.5 py-1.5 shadow-xs">
        <span className="min-w-0 truncate font-mono text-[11.5px] font-bold text-ink">{title}</span>
        {fileCountLabel ? (
          <span className="flex-none text-[11.5px] font-semibold text-ink-muted">· {fileCountLabel}</span>
        ) : null}
        <DiffStatCounts added={stats.added} removed={stats.removed} className="flex-none" />
        {preview}
        {actions ? <div className="ms-1 flex flex-none items-center">{actions}</div> : null}
      </div>
    );
  }
  return (
    <Collapsible
      defaultOpen={expandDiffs}
      action={preview}
      header={
        <>
          <span className="min-w-0 truncate font-mono text-[11.5px] font-bold text-ink">{title}</span>
          {fileCountLabel ? (
            <span className="flex-none text-[11.5px] font-semibold text-ink-muted">· {fileCountLabel}</span>
          ) : null}
          <DiffStatCounts added={stats.added} removed={stats.removed} className="flex-none" />
        </>
      }
    >
      <DiffBlock unifiedDiff={entry.unifiedDiff} reviewTarget={reviewTarget} />
      {actions ? <div className="flex justify-end">{actions}</div> : null}
    </Collapsible>
  );
}

function ExchangePeer({ seatId, label }: { seatId: string; label: string }): ReactElement {
  const { t } = useI18n();
  const seat = useGuildStore((state) => findSeat(state.snapshot, seatId));
  const interactive = useCanOpenRichTargets();
  return (
    <AgentChip
      label={<BidiSafeText text={seat?.displayName ?? label} />}
      modelFamily={seat ? seatVisualFamily(seat) : null}
      interactive={interactive && seat !== null}
      onOpen={
        seat
          ? (event) => {
              void openRichTarget(
                { kind: "agent", seatId: seat.seatId },
                {
                  openBeside: event.shiftKey,
                  projectId: seat.projectId,
                  title: seat.displayName,
                },
              );
            }
          : undefined
      }
      title={
        seat
          ? `${t("richOutput.link.openAgent", { name: seat.displayName })}\n${t("richOutput.link.shiftClickBeside")}`
          : undefined
      }
    />
  );
}

interface ExchangeViewProps {
  entry: ChatAgentExchangeEntry;
  copies: readonly ChatAgentExchangeEntry[];
  richContext?: MarkdownRichContext;
}

function ExchangeView({ entry, copies, richContext }: ExchangeViewProps): ReactElement {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const outgoing = entry.direction === "to";
  const peerSeatId = outgoing ? entry.toSeatId : entry.fromSeatId;
  const userName = useUserName();
  const DirectionIcon = outgoing ? ArrowUpRight : ArrowDownLeft;
  const bodyRef = useRef<HTMLDivElement>(null);
  // Offer the toggle only when the 3-line clamp actually hides text at the current width.
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || expanded) return;
    const measure = (): void => setOverflows(body.scrollHeight > body.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [entry.text, expanded]);
  const collapsible = expanded || overflows;
  // An incoming card that is here has arrived, like a prompt; only a waiting or failed one says so.
  const recipients = [entry, ...copies];
  const states = new Set(recipients.map((card) => (outgoing || card.delivery !== "delivered" ? card.delivery : undefined)));
  const shared = states.size === 1 ? [...states][0] : undefined;
  const ownState = (card: ChatAgentExchangeEntry): ReactElement | null =>
    states.size > 1 && card.delivery ? <DeliveryLabel state={card.delivery} className="me-1" /> : null;
  const templateKey = outgoing ? "chat.exchange.to" : "chat.exchange.from";
  const peerHeader = (() => {
    if (peerSeatId === "human") {
      return <span>{t(templateKey, { name: userName })}</span>;
    }
    const [prefix = "", suffix = ""] = t(templateKey, { name: PEER_SLOT }).split(PEER_SLOT);
    return (
      <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
        {prefix.trim() ? <span>{prefix.trim()}</span> : null}
        <ExchangePeer seatId={peerSeatId} label={entry.peerLabel} />
        {ownState(entry)}
        {copies.map((copy) => (
          <Fragment key={copy.id}>
            <ExchangePeer seatId={copy.toSeatId} label={copy.peerLabel} />
            {ownState(copy)}
          </Fragment>
        ))}
        {suffix.trim() ? <span>{suffix.trim()}</span> : null}
      </span>
    );
  })();
  return (
    <div className={cx("w-fit max-w-[92%] self-start rounded-xl border-2 border-lavender/60 bg-lavender/10 px-2.5 py-1.5", toneClass("lavender"))}>
      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11.5px] leading-none font-extrabold text-lavender-deep">
        <DirectionIcon size={14} strokeWidth={2.4} aria-hidden="true" className={cx("flex-none", outgoing ? "text-sky-deep" : "text-lavender-deep")} />
        {peerHeader}
        <GuildBadge size="sm" tone="lavender" variant="outline" className="ms-1">
          {t(`projectTalk.mode.${entry.mode}`)}
        </GuildBadge>
        {shared ? <DeliveryLabel state={shared} /> : null}
      </div>
      <div
        ref={bodyRef}
        className={cx(!expanded && "max-h-[4.75em] overflow-hidden")}
        style={
          !expanded && overflows
            ? {
                maskImage: "linear-gradient(to bottom, #000 62%, transparent 100%)",
                WebkitMaskImage: "linear-gradient(to bottom, #000 62%, transparent 100%)",
              }
            : undefined
        }
      >
        <MarkdownLite text={entry.text} richContext={richContext} />
      </div>
      {collapsible ? (
        <button
          type="button"
          className="mt-1 inline-flex cursor-pointer items-center gap-1 text-[11.5px] font-bold text-lavender-deep hover:underline"
          onClick={() => setExpanded((open) => !open)}
        >
          {t(expanded ? "chat.exchange.collapse" : "chat.exchange.expand")}
        </button>
      ) : null}
    </div>
  );
}

function PlanView({ text, richContext }: { text: string; richContext?: MarkdownRichContext }): ReactElement {
  const { t } = useI18n();
  return (
    <div className={cx("w-fit max-w-[92%] self-start rounded-xl border-2 border-lavender/60 bg-lavender/10 px-2.5 py-1.5", toneClass("lavender"))}>
      <div className="mb-1 flex items-center gap-1.5 text-[11.5px] leading-none font-extrabold text-lavender-deep">
        <ListChecks size={13} aria-hidden="true" className="flex-none" />
        {t("chat.plan.title")}
      </div>
      <MarkdownLite text={text} richContext={richContext} />
    </div>
  );
}

function CommandResultView({ entry }: { entry: ChatCommandResultEntry }): ReactElement {
  const tone = RESULT_TONE[entry.tone];
  return (
    <div className={cx("flex w-fit max-w-full items-start gap-1.5 self-start rounded-xl border-2 border-[var(--tone)] bg-parchment-elevated px-2.5 py-1.5", toneClass(tone))}>
      <Terminal size={14} aria-hidden="true" className="mt-px flex-none text-[var(--tone-deep)]" />
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <code className="font-mono text-[11.5px] font-bold text-ink">{entry.commandLabel}</code>
        <p className="text-[12.5px] leading-snug text-ink-soft">{entry.text}</p>
      </div>
    </div>
  );
}

/**
 * One collapsed row for a stretch of tool calls (and the thinking between them). Closed, it reads
 * like "Read 3 files, ran 2 commands"; while the turn runs it shows what is happening now.
 */
const NO_SUPPRESSED_TOOL_IDS: ReadonlySet<string> = new Set();

export function WorkGroupCard({ entries, endedAt, live, summary = null, richContext }: { entries: readonly WorkEntry[]; endedAt: string | null; live: boolean; summary?: string | null; richContext?: MarkdownRichContext }): ReactElement {
  const { t } = useI18n();
  const expandTools = useDevicePref("chat.expandTools");
  // `entries` were already filtered by `timelineItems`, so any retained legacy peer-message tool
  // calls should be counted normally instead of producing an empty group header.
  const counts = countWork(entries, NO_SUPPRESSED_TOOL_IDS);
  const status = live ? liveStatus(entries, summary) : null;
  const failed = entries.filter((entry) => entry.kind === "tool_call" && entry.status === "failed").length;
  const first = entries[0];
  const last = entries.at(-1);
  const finishAt = endedAt ?? (last?.updatedAt ?? null);
  const tookMs = first && finishAt ? Date.parse(finishAt) - Date.parse(first.createdAt) : NaN;
  return (
    <Collapsible
      defaultOpen={expandTools}
      header={
        <>
          <Wrench size={13} aria-hidden="true" className={cx("flex-none text-oak", live && "animate-pulse")} />
          <LiveLabel live={live} className="text-[12px] font-bold text-ink">
            {status ? liveStatusText(status, t) : describeWork(counts, false, t)}
          </LiveLabel>
          {failed > 0 ? (
            <GuildBadge
              size="sm"
              tone="rose"
              className="-my-1 min-h-0 flex-none px-1.5 py-0.5 text-[10px] leading-none"
            >
              {t("chat.work.failed", { count: failed })}
            </GuildBadge>
          ) : null}
          {live && first ? (
            <LiveElapsed since={first.createdAt} />
          ) : Number.isFinite(tookMs) && tookMs >= 1000 ? (
            <span className="flex-none font-mono text-[11px] tabular-nums text-ink-muted">{formatElapsed(tookMs)}</span>
          ) : null}
        </>
      }
    >
      {entries.map((entry, index) => {
        const next = entries[index + 1];
        return (
          <ChatEntryCard
            key={entry.id}
            entry={entry}
            richContext={richContext}
            endedAt={next ? next.createdAt : endedAt}
            live={live && index === entries.length - 1}
            nested
          />
        );
      })}
    </Collapsible>
  );
}

function ScheduledWakeView({ entry }: { entry: ChatScheduledWakeEntry }): ReactElement {
  const { t } = useI18n();
  const promptLabel = entry.promptKey
    ? t(`autoWake.prompt.builtin.${entry.promptKey}`)
    : t("autoWake.prompt.custom");
  return (
    <div className="mx-auto inline-flex max-w-[92%] items-center gap-1.5 rounded-pill bg-vellum px-2.5 py-0.5 text-center text-[11.5px] text-ink-soft">
      <Clock size={12} strokeWidth={2.2} aria-hidden="true" className="flex-none text-ink-muted" />
      <span>{t("chat.scheduledWake", { prompt: promptLabel })}</span>
    </div>
  );
}

function QuotaResumeView(): ReactElement {
  const { t } = useI18n();
  return (
    <div className="mx-auto inline-flex max-w-[92%] items-center gap-1.5 rounded-pill bg-vellum px-2.5 py-0.5 text-center text-[11.5px] text-ink-soft">
      <RotateCw size={12} strokeWidth={2.2} aria-hidden="true" className="flex-none text-ink-muted" />
      <span>{t("chat.quotaResume")}</span>
    </div>
  );
}

export interface ChatEntryCardProps {
  entry: ChatEntry;
  /** The same Whiteboard post to other agents (`exchangeCopies`). */
  copies?: readonly ChatAgentExchangeEntry[];
  actions?: ReactNode;
  /** Project / seat the thread belongs to (live chips, workspace path links). */
  richContext?: MarkdownRichContext;
  /** When the next entry of the same turn began (how long thinking took). */
  endedAt?: string | null;
  /** This is the running tail of a streaming turn. */
  live?: boolean;
  /** Hide the repeated author + timestamp header for consecutive messages from the same speaker. */
  hideHeader?: boolean;
  /** Rendered inside a work group, so pills take the most compact style. */
  nested?: boolean;
  onRetryMessage?: (entry: ChatMessageEntry) => void;
  onEditResendMessage?: (entry: ChatMessageEntry) => void;
  /** Pending auto-resume after a usage-limit stop, shown only when `turnId` matches this card. */
  quotaResume?: QuotaResume | null;
  onSetQuotaResume?: (operationId: string, enabled: boolean) => Promise<void>;
  /** Deterministic clock override for tests. */
  quotaResumeNowMs?: number;
}

export function ChatEntryCard({
  entry,
  copies = [],
  actions,
  richContext,
  endedAt = null,
  live = false,
  hideHeader = false,
  nested = false,
  onRetryMessage,
  onEditResendMessage,
  quotaResume = null,
  onSetQuotaResume,
  quotaResumeNowMs,
}: ChatEntryCardProps): ReactElement {
  if (richContext && "seatId" in entry && entry.seatId) {
    richContext = { ...richContext, seatId: entry.seatId };
  }
  switch (entry.kind) {
    case "thinking":
      return <ThinkingView entry={entry} endedAt={endedAt} live={live} richContext={richContext} />;
    case "activity":
      return <ActivityView entry={entry} live={live} />;
    case "status":
      return <></>;
    case "scheduled_wake":
      return <ScheduledWakeView entry={entry} />;
    case "quota_resume":
      return <QuotaResumeView />;
    case "message":
      return (
        <MessageView
          entry={entry}
          actions={actions}
          richContext={richContext}
          hideHeader={hideHeader}
          onRetryMessage={onRetryMessage}
          onEditResendMessage={onEditResendMessage}
          quotaResume={quotaResume}
          onSetQuotaResume={onSetQuotaResume}
          quotaResumeNowMs={quotaResumeNowMs}
        />
      );
    case "tool_call":
      return <ToolCallView entry={entry} nested={nested} richContext={richContext} />;
    case "diff":
      return <DiffView entry={entry} actions={actions} richContext={richContext} />;
    case "agent_exchange":
      return <ExchangeView entry={entry} copies={copies} richContext={richContext} />;
    case "plan":
      return <PlanView text={entry.text} richContext={richContext} />;
    case "command_result":
      return <CommandResultView entry={entry} />;
  }
}

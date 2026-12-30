/**
 * Shared IME-safe composer (Inspector chat, Project Talk goals, HUD quick prompt, Pocket chat) with the
 * native `/` Command Registry, the `@mention` live spotlight picker, a mention chip, and
 * optional starter-template chips that prefill the draft.
 * The field auto-expands with its content: 2 rows up to ~6 in the drawers, 1 row up to ~4 when `compact`.
 * Below it: files, the agent's model and approval mode. Above it: the queue. With nothing typed, the send button stops
 * this conversation's running turn. In a seat's own chat, an empty field can show a suggested next prompt.
 */
import type { DispatchTarget, QuickPromptTemplate, SeatId } from "@acr/shared-types";
import { ArchiveRestore, ListPlus, MessageCircleQuestion, Paperclip, SendHorizontal, Sparkles, Square, Type } from "lucide-react";
import type { DragEvent, ReactElement, ReactNode } from "react";
import { useId, useState } from "react";

import { useI18n } from "../../i18n";
import { projectCoordinator, useGuildStore, useSeat, useUiStore } from "../../stores";
import { GuildButton, cx } from "../../ui";
import { CaretMenu } from "../shared/CaretMenu";
import { CliRestartNotice } from "../shared/CliRestartNotice";
import { ArtifactSuggestions } from "./composer/ArtifactSuggestions";
import { DraftFiles } from "./composer/AttachmentStrip";
import { CommandSuggestions } from "./composer/CommandSuggestions";
import { CompletionSuggestions } from "./composer/CompletionSuggestions";
import { COMPOSER_CHIP_ACTION_CLASS, ComposerChip } from "./composer/ComposerChip";
import { ComposerToolbar } from "./composer/ComposerToolbar";
import { DraftHighlights } from "./composer/DraftHighlights";
import { DraftContextStrip } from "./composer/DraftContextStrip";
import { MentionSuggestions } from "./composer/MentionSuggestions";
import { PromptPredictionLayer } from "./composer/PromptPredictionLayer";
import { QueuedPrompts, useQueuedPrompts } from "./composer/QueuedPrompts";
import { useAutosizeTextarea } from "./composer/useAutosizeTextarea";
import type { SideChatComposer } from "./composer/useComposer";
import { useComposer } from "./composer/useComposer";
import { usePromptPrediction } from "./composer/usePromptPrediction";

const STASH_PREVIEW_MAX_CHARS = 36;

function formatStashPreview(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > STASH_PREVIEW_MAX_CHARS ? `${collapsed.slice(0, STASH_PREVIEW_MAX_CHARS)}...` : collapsed;
}

export interface ComposerBarProps {
  target: DispatchTarget;
  commandSeatId: SeatId | null;
  placeholder: string;
  /** Routing chip (lead session / direct native thread / relay / Chief of Staff). */
  modeLabel?: ReactNode;
  /** Starter chips; clicking one replaces the draft (review it, then send). */
  starters?: readonly QuickPromptTemplate[];
  compact?: boolean;
  autoFocus?: boolean;
  onSubmitted?: () => void;
  onEscape?: () => boolean;
  /** A `/btw` side question was opened for this seat. */
  onBtw?: (seatId: SeatId) => void;
  /** Sends go to this `/btw` side chat: no queue, and the seat's model, mode and checkout are not shown. */
  sideChat?: SideChatComposer;
  className?: string;
}

export function ComposerBar({
  target,
  commandSeatId,
  placeholder,
  modeLabel,
  starters = [],
  compact = false,
  autoFocus = false,
  onSubmitted,
  onEscape,
  onBtw,
  sideChat,
  className,
}: ComposerBarProps): ReactElement {
  const { t } = useI18n();
  const enterToSend = useUiStore((state) => state.enterToSend);
  const listId = useId();
  const composer = useComposer({ target, commandSeatId, surface: compact ? "quick" : "panel", sideChat, onSubmitted, onEscape, onBtw });
  const { suggestions, activeIndex } = composer;
  const open = suggestions !== null;
  const seatId = target.kind === "seat" && !sideChat ? target.seatId : null;
  const seat = useSeat(seatId);
  /** The agent whose CLI gets the message. A side chat has a CLI of its own. */
  const receiverId = useGuildStore((state) => {
    if (sideChat) return null;
    if (target.kind === "project_talk") return projectCoordinator(state.snapshot, target.projectId)?.seatId ?? null;
    return target.kind === "seat" ? target.seatId : target.parentSeatId;
  });
  const queued = useQueuedPrompts(seatId);
  const prediction = usePromptPrediction(target, composer, queued.length === 0);
  const predictionId = `${listId}-prediction`;
  const [dragging, setDragging] = useState(false);
  const { attachments } = composer;
  const stop = !compact && composer.empty ? composer.stop : null;
  const stopping = stop !== null;
  // `/btw` never waits in the queue: it runs at once beside the turn, so it never reads "Queue".
  const SendIcon = stopping ? Square : composer.wouldAskBtw ? MessageCircleQuestion : composer.running ? ListPlus : SendHorizontal;
  const sendLabel = stopping
    ? t(sideChat ? "btw.stop" : "inspector.interrupt")
    : composer.wouldAskBtw
      ? t("btw.composer.send")
      : composer.running
        ? t("composer.queue.add")
        : t(enterToSend ? "composer.send.enter" : "composer.send.ctrlEnter");
  const hasFiles = (event: DragEvent): boolean => attachments.supported && event.dataTransfer.types.includes("Files");
  useAutosizeTextarea(composer.textareaRef, composer.value);

  return (
    <div
      className={cx("relative flex flex-col gap-1.5", className)}
      onDragOver={(event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
      }}
      onDrop={(event) => {
        setDragging(false);
        if (!hasFiles(event)) return;
        event.preventDefault();
        attachments.drop([...event.dataTransfer.files]);
      }}
    >
      {suggestions ? (
        <CaretMenu input={composer.textareaRef}>
          {suggestions.kind === "command" ? (
            <CommandSuggestions
              listId={listId}
              items={suggestions.items}
              catalog={suggestions.catalog}
              activeIndex={activeIndex}
              onHover={composer.setActiveIndex}
              onPick={composer.acceptCommand}
              onSendPlain={composer.sendPlain}
            />
          ) : null}
          {suggestions.kind === "completion" ? (
            <CompletionSuggestions
              listId={listId}
              items={suggestions.items}
              activeIndex={activeIndex}
              onHover={composer.setActiveIndex}
              onPick={composer.acceptCompletion}
            />
          ) : null}
          {suggestions.kind === "artifact" ? (
            <ArtifactSuggestions
              listId={listId}
              items={suggestions.items}
              activeIndex={activeIndex}
              onHover={composer.setActiveIndex}
              onPick={composer.acceptArtifact}
            />
          ) : null}
          {suggestions.kind === "mention" ? (
            <MentionSuggestions
              listId={listId}
              items={suggestions.items}
              btws={suggestions.btws}
              artifacts={suggestions.artifacts}
              files={suggestions.files}
              truncated={suggestions.truncated}
              activeIndex={activeIndex}
              onHover={(index, hovered) => {
                composer.setActiveIndex(index);
                composer.previewMention(hovered);
              }}
              onPick={composer.acceptMention}
              onPickBtw={composer.acceptBtw}
              onPickArtifact={composer.acceptArtifact}
              onPickFile={composer.acceptFile}
            />
          ) : null}
        </CaretMenu>
      ) : null}
      {!compact && modeLabel ? <div className="flex min-w-0 items-center gap-1.5">{modeLabel}</div> : null}
      {starters.length > 0 ? (
        <div role="group" aria-label={t("composer.starters")} className="flex min-w-0 flex-wrap items-center gap-1.5 px-0.5">
          <Sparkles size={14} strokeWidth={2.2} aria-hidden="true" className="flex-none text-gold-deep" />
          {starters.map((starter) => (
            <button
              key={starter.id}
              type="button"
              title={starter.prompt}
              disabled={composer.busy}
              // Pointer picks never steal focus from the textarea, so an in-flight IME composition survives.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => composer.prefill(starter.prompt)}
              className={cx(
                "inline-flex h-7 max-w-full min-w-0 items-center rounded-pill border-[1.5px] border-gold/60 bg-parchment-elevated px-3 text-[12px] leading-none font-bold text-ink-soft transition-colors",
                "hover:border-gold-deep hover:bg-vellum hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky",
                "disabled:cursor-not-allowed disabled:opacity-55",
              )}
            >
              <span className="truncate">{starter.label}</span>
            </button>
          ))}
        </div>
      ) : null}
      {receiverId === null ? null : <CliRestartNotice key={receiverId} seatId={receiverId} waiting={queued.some(({ held }) => held === "cli_restart")} />}
      {seatId === null ? null : <QueuedPrompts prompts={queued} running={composer.running} options={composer.promptOptions} fieldRef={composer.textareaRef} />}
      <DraftContextStrip draftKey={composer.draftKey} context={composer.draftContext} projectId={composer.projectId} />
      {composer.blockedByReviewLimit ? (
        <div className="flex flex-wrap items-center gap-2 px-0.5">
          <p className="text-xs text-ink-soft">{t("review.composer.batchLimit")}</p>
          {composer.firstBatchCount > 0 ? (
            <GuildButton size="xs" variant="sky" disabled={composer.busy} onClick={composer.submitFirstBatch}>
              {t("review.composer.firstBatch", { count: composer.firstBatchCount })}
            </GuildButton>
          ) : null}
        </div>
      ) : null}
      <DraftFiles files={attachments.files} options={composer.promptOptions} onRemove={attachments.remove} />
      {composer.stashedDraft !== null ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 px-0.5">
          <ComposerChip removeLabel={t("composer.stash.discard")} onRemove={composer.discardStashedDraft}>
            <button
              type="button"
              title={composer.stashedDraft}
              onMouseDown={(event) => event.preventDefault()}
              onClick={composer.restoreStashedDraft}
              className={COMPOSER_CHIP_ACTION_CLASS}
            >
              <ArchiveRestore size={13} aria-hidden="true" className="flex-none text-gold-deep" />
              <span className="flex-none">{t("composer.stash.restore")}</span>
              <span className="min-w-0 truncate font-normal text-ink-muted">
                {formatStashPreview(composer.stashedDraft)}
              </span>
            </button>
          </ComposerChip>
        </div>
      ) : null}
      <div className="flex items-end gap-2">
        {compact && attachments.supported ? (
          <GuildButton size="sm" variant="ghost" iconOnly aria-label={t("composer.files.add")} title={t("composer.files.add")} onClick={attachments.pick}>
            <Paperclip />
          </GuildButton>
        ) : null}
        <div className="relative min-w-0 flex-1">
          <textarea
            ref={composer.textareaRef}
            {...composer.inputProps}
            onKeyDown={(event) => {
              if (!prediction?.onKeyDown(event)) composer.inputProps.onKeyDown(event);
            }}
            rows={compact ? 1 : 2}
            autoFocus={autoFocus}
            placeholder={placeholder}
            aria-label={t("composer.label")}
            aria-describedby={prediction ? predictionId : undefined}
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            aria-activedescendant={composer.suggestionCount > 0 ? `${listId}-${activeIndex}` : undefined}
            className={cx(
              "pcr-scroll block w-full resize-none rounded-2xl border-2 border-gold bg-parchment-elevated px-3 py-2 text-[14px] leading-normal text-ink shadow-xs outline-none",
              prediction ? "placeholder:text-transparent" : "placeholder:text-ink-muted",
              "focus-visible:border-gold-deep focus-visible:ring-[3px] focus-visible:ring-sky/40",
              compact ? "max-h-[6.5rem]" : "min-h-[3.75rem] max-h-[10.5rem]",
              dragging && "border-sky ring-[3px] ring-sky/40",
            )}
          />
          {composer.highlights.length > 0 && (
            <DraftHighlights input={composer.textareaRef} text={composer.value} highlights={composer.highlights} />
          )}
          {prediction ? (
            <PromptPredictionLayer
              key={prediction.text}
              input={composer.textareaRef}
              text={prediction.text}
              describeId={predictionId}
              onAccept={prediction.accept}
            />
          ) : null}
        </div>
        <GuildButton
          variant={stopping ? "rose" : "sky"}
          size={compact ? "sm" : "md"}
          iconOnly
          aria-label={sendLabel}
          title={sendLabel}
          loading={composer.busy}
          disabled={!stopping && !composer.canSend}
          onClick={stop ?? composer.submit}
        >
          <SendIcon fill={stopping ? "currentColor" : "none"} />
        </GuildButton>
      </div>
      {dragging ? (
        <p role="status" className="px-1 text-[12px] font-bold text-sky-deep">
          {t("composer.files.drop")}
        </p>
      ) : null}
      {compact ? null : (
        <ComposerToolbar
          seat={seat}
          hasInput={!composer.empty || composer.draftContext.artifactMentions.length + composer.draftContext.btwMentions.length > 0}
          onPickFiles={attachments.supported ? attachments.pick : null}
          onPrefillCompact={seat ? () => composer.prefill("/compact") : null}
        />
      )}
      {(composer.wouldInvokeCommand || composer.wouldAskBtw) && suggestions?.kind !== "command" ? (
        // The plain-text escape stays reachable for the whole draft, arguments included (P1-07).
        <div className="flex flex-wrap items-center gap-1.5 px-1 leading-none">
          <span className="text-[11px] font-bold text-ink-muted">{t(composer.wouldAskBtw ? "btw.composer.hint" : "composer.willInvoke")}</span>
          <GuildButton size="xs" variant="ghost" leadingIcon={<Type />} disabled={composer.busy} onMouseDown={(event) => event.preventDefault()} onClick={composer.sendPlain}>
            {t("composer.sendPlain")}
          </GuildButton>
        </div>
      ) : null}
    </div>
  );
}

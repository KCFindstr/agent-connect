/**
 * Shared IME-safe composer (Inspector chat, Project Talk goals, HUD quick prompt, Pocket chat) with the
 * native `/` Command Registry, the `@mention` live spotlight picker, a "Direct to @Target" chip, and
 * optional starter-template chips that prefill the draft.
 * The field auto-expands with its content: 2 rows up to ~6 in the drawers, 1 row up to ~4 when `compact`.
 */
import type { DispatchTarget, QuickPromptTemplate, SeatId } from "@acr/shared-types";
import { AtSign, SendHorizontal, Sparkles, Type } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId } from "react";

import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { GuildBadge, GuildButton, cx } from "../../ui";
import { CommandSuggestions } from "./composer/CommandSuggestions";
import { CompletionSuggestions } from "./composer/CompletionSuggestions";
import { MentionSuggestions } from "./composer/MentionSuggestions";
import { useAutosizeTextarea } from "./composer/useAutosizeTextarea";
import { useComposer } from "./composer/useComposer";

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
  className,
}: ComposerBarProps): ReactElement {
  const { t } = useI18n();
  const enterToSend = useUiStore((state) => state.enterToSend);
  const composerHint = t(enterToSend ? "composer.hint" : "composer.hint.ctrlEnter");
  const listId = useId();
  const composer = useComposer({ target, commandSeatId, onSubmitted, onEscape });
  const { suggestions, activeIndex } = composer;
  const open = suggestions !== null;
  useAutosizeTextarea(composer.textareaRef, composer.value);

  return (
    <div className={cx("relative flex flex-col gap-1.5", className)}>
      {suggestions?.kind === "command" ? (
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
      {suggestions?.kind === "completion" ? (
        <CompletionSuggestions
          listId={listId}
          items={suggestions.items}
          activeIndex={activeIndex}
          onHover={composer.setActiveIndex}
          onPick={composer.acceptCompletion}
        />
      ) : null}
      {suggestions?.kind === "mention" ? (
        <MentionSuggestions
          listId={listId}
          items={suggestions.items}
          activeIndex={activeIndex}
          onHover={(index, seatId) => {
            composer.setActiveIndex(index);
            composer.previewMention(seatId);
          }}
          onPick={composer.acceptMention}
        />
      ) : null}
      {compact ? null : (
        <div className="flex min-w-0 items-center gap-1.5">
          {modeLabel}
          {composer.directTarget ? (
            <GuildBadge size="sm" tone="lavender" icon={<AtSign size={11} strokeWidth={3} />}>
              {t("composer.directTo", { name: composer.directTarget.handle })}
            </GuildBadge>
          ) : null}
          <span title={composerHint} className="ms-auto min-w-0 truncate ps-1 text-[10.5px] leading-none text-ink-muted">
            {composerHint}
          </span>
        </div>
      )}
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
                "inline-flex h-7 max-w-full min-w-0 items-center rounded-full border-[1.5px] border-gold/60 bg-parchment-elevated px-3 text-[12px] leading-none font-bold text-ink-soft transition-colors",
                "hover:border-gold-deep hover:bg-vellum hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky",
                "disabled:cursor-not-allowed disabled:opacity-55",
              )}
            >
              <span className="truncate">{starter.label}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex items-end gap-2">
        <textarea
          ref={composer.textareaRef}
          {...composer.inputProps}
          rows={compact ? 1 : 2}
          autoFocus={autoFocus}
          placeholder={placeholder}
          aria-label={t("composer.label")}
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && (suggestions?.items.length ?? 0) > 0 ? `${listId}-${activeIndex}` : undefined}
          className={cx(
            "pcr-scroll min-w-0 flex-1 resize-none rounded-2xl border-2 border-gold bg-parchment-elevated px-3 py-2 text-[14px] leading-normal text-ink shadow-xs outline-none",
            "placeholder:text-ink-muted focus-visible:border-gold-deep focus-visible:ring-[3px] focus-visible:ring-sky/40",
            compact ? "max-h-[6.5rem]" : "min-h-[3.75rem] max-h-[10.5rem]",
          )}
        />
        <GuildButton
          variant="sky"
          size={compact ? "sm" : "md"}
          iconOnly
          aria-label={t("composer.send")}
          loading={composer.busy}
          disabled={!composer.value.trim()}
          onClick={composer.submit}
        >
          <SendHorizontal />
        </GuildButton>
      </div>
      {composer.wouldInvokeCommand && suggestions?.kind !== "command" ? (
        // The plain-text escape stays reachable for the whole draft, arguments included (P1-07).
        <div className="flex flex-wrap items-center gap-1.5 px-1 leading-none">
          <span className="text-[11px] font-bold text-ink-muted">{t("composer.willInvoke")}</span>
          <GuildButton size="xs" variant="ghost" leadingIcon={<Type />} disabled={composer.busy} onMouseDown={(event) => event.preventDefault()} onClick={composer.sendPlain}>
            {t("composer.sendPlain")}
          </GuildButton>
        </div>
      ) : null}
    </div>
  );
}

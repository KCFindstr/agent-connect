/**
 * Shared IME-safe composer (Inspector chat, Project Talk goals, HUD quick prompt) with the native
 * `/` Command Registry, the `@mention` live spotlight picker, and a "Direct to @Target" chip.
 */
import type { DispatchTarget, SeatId } from "@agc/shared-types";
import { AtSign, SendHorizontal, Type } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId } from "react";

import { useI18n } from "../../i18n";
import { GuildBadge, GuildButton, cx } from "../../ui";
import { CommandSuggestions } from "./composer/CommandSuggestions";
import { CompletionSuggestions } from "./composer/CompletionSuggestions";
import { MentionSuggestions } from "./composer/MentionSuggestions";
import { useComposer } from "./composer/useComposer";

export interface ComposerBarProps {
  target: DispatchTarget;
  commandSeatId: SeatId | null;
  placeholder: string;
  /** Routing chip (lead session / direct native thread / relay / Chief of Staff). */
  modeLabel?: ReactNode;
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
  compact = false,
  autoFocus = false,
  onSubmitted,
  onEscape,
  className,
}: ComposerBarProps): ReactElement {
  const { t } = useI18n();
  const listId = useId();
  const composer = useComposer({ target, commandSeatId, onSubmitted, onEscape });
  const { suggestions, activeIndex } = composer;
  const open = suggestions !== null;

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
      {(modeLabel || composer.directTarget) && !compact ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {modeLabel}
          {composer.directTarget ? (
            <GuildBadge size="sm" tone="lavender" icon={<AtSign size={12} strokeWidth={3} />}>
              {t("composer.directTo", { name: composer.directTarget.handle })}
            </GuildBadge>
          ) : null}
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
            "pcr-scroll min-w-0 flex-1 resize-none rounded-2xl border-2 border-gold bg-parchment-elevated px-3 py-2 text-[14px] text-ink shadow-xs outline-none",
            "placeholder:text-ink-muted focus-visible:border-gold-deep focus-visible:ring-[3px] focus-visible:ring-sky/40",
            compact ? "max-h-28" : "max-h-48 min-h-[3.25rem]",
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
        <div className="flex flex-wrap items-center gap-1.5 px-1">
          <span className="text-[11px] font-bold text-ink-muted">{t("composer.willInvoke")}</span>
          <GuildButton size="xs" variant="ghost" leadingIcon={<Type />} disabled={composer.busy} onMouseDown={(event) => event.preventDefault()} onClick={composer.sendPlain}>
            {t("composer.sendPlain")}
          </GuildButton>
        </div>
      ) : null}
      {compact ? null : <p className="px-1 text-[11px] text-ink-muted">{t("composer.hint")}</p>}
    </div>
  );
}

import {
  AUTO_WAKE_MAX_PROMPT_CHARS,
  type AutoWakePrompt,
  type WakePromptTemplate,
} from "@acr/shared-types";
import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { GuildButton, cx } from "../../ui";
import { WAKE_PROMPT_PLACEHOLDERS } from "./autoWakeModel";

export interface WakePromptEditorProps {
  /** The effective prompt currently displayed (builtin or custom). */
  prompt: AutoWakePrompt;
  /** Localized built-in prompt templates for previewing built-in text. */
  templates: readonly WakePromptTemplate[];
  disabled?: boolean;
  /** Whether a "Reset to default" action should be shown (e.g. when custom or overriding). */
  canReset: boolean;
  onSaveCustom: (text: string) => void;
  onReset: () => void;
}

function textForPrompt(prompt: AutoWakePrompt, templates: readonly WakePromptTemplate[]): string {
  if (prompt.kind === "custom") return prompt.text;
  return templates.find((tpl) => tpl.key === prompt.key)?.prompt ?? templates[0]?.prompt ?? "";
}

export function WakePromptEditor({
  prompt,
  templates,
  disabled = false,
  canReset,
  onSaveCustom,
  onReset,
}: WakePromptEditorProps): ReactElement {
  const { t } = useI18n();
  const committed = textForPrompt(prompt, templates);
  const [draft, setDraft] = useState(committed);
  const ime = useImeGuard();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setDraft(committed);
  }, [committed, prompt.kind, prompt.kind === "builtin" ? prompt.key : "custom"]);

  const charCount = Array.from(draft).length;
  const tooLong = charCount > AUTO_WAKE_MAX_PROMPT_CHARS;
  const blank = draft.trim().length === 0;
  const dirty = draft !== committed;

  const insertPlaceholder = (token: string): void => {
    if (disabled) return;
    const el = textareaRef.current;
    if (!el) {
      setDraft((prev) => `${prev}${token}`);
      return;
    }
    const start = el.selectionStart ?? draft.length;
    const end = el.selectionEnd ?? start;
    const next = `${draft.slice(0, start)}${token}${draft.slice(end)}`;
    setDraft(next);
    window.requestAnimationFrame(() => {
      el.focus();
      const caret = start + token.length;
      el.setSelectionRange(caret, caret);
    });
  };

  const commit = (): void => {
    if (disabled || !dirty || blank || tooLong) return;
    onSaveCustom(draft);
  };

  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-gold/45 bg-vellum/60 p-2.5">
      <textarea
        ref={textareaRef}
        rows={3}
        disabled={disabled}
        value={draft}
        {...ime.compositionHandlers}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (ime.isComposing(event)) return;
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            commit();
          }
        }}
        placeholder={t("autoWake.prompt.placeholder")}
        aria-label={t("autoWake.prompt.label")}
        className={cx(
          "w-full resize-y rounded-lg border bg-parchment px-2.5 py-1.5 text-[12.5px] leading-snug text-ink outline-none transition-colors",
          "focus:border-lavender-deep",
          tooLong ? "border-rose" : "border-gold/60",
          disabled && "cursor-not-allowed opacity-60",
        )}
      />
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-[11px] text-ink-muted">{t("autoWake.prompt.placeholders")}</span>
        {WAKE_PROMPT_PLACEHOLDERS.map((token) => (
          <button
            key={token}
            type="button"
            disabled={disabled}
            onClick={() => insertPlaceholder(token)}
            className={cx(
              "rounded-md border border-gold/45 bg-parchment px-1.5 py-0.5 font-mono text-[11px] text-ink-soft transition-colors",
              disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:border-lavender hover:text-ink",
            )}
          >
            {token}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <span className={cx("text-[11px] tabular-nums", tooLong ? "text-rose-deep" : "text-ink-muted")}>
          {charCount} / {AUTO_WAKE_MAX_PROMPT_CHARS}
        </span>
        <div className="flex items-center gap-1.5">
          {canReset ? (
            <GuildButton size="xs" variant="ghost" disabled={disabled} onClick={onReset}>
              {t("autoWake.prompt.reset")}
            </GuildButton>
          ) : null}
          {dirty ? (
            <GuildButton size="xs" variant="gold" disabled={disabled || blank || tooLong} onClick={commit}>
              {t("common.save")}
            </GuildButton>
          ) : null}
        </div>
      </div>
    </div>
  );
}

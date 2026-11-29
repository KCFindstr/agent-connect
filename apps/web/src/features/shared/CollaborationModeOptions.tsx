/** The three explicit Project-Pod collaboration modes, each with its description, as a radio group. */
import type { CollaborationMode } from "@acr/shared-types";
import type { FocusEvent, KeyboardEvent, ReactElement } from "react";
import { useEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { COLLABORATION_MODE_VISUALS, ShapeGlyph, cx, toneClass } from "../../ui";
import { COLLABORATION_MODES } from "./podIdentityPalette";

export interface CollaborationModeOptionsProps {
  value: CollaborationMode;
  onChange: (mode: CollaborationMode) => void;
  disabled?: boolean;
  /** When false, Arrow keys only move roving focus and Space/Enter/click commits `onChange` (for live daemon mutations). */
  commitOnArrow?: boolean;
}

export function CollaborationModeOptions({
  value,
  onChange,
  disabled = false,
  commitOnArrow = true,
}: CollaborationModeOptionsProps): ReactElement {
  const { t } = useI18n();
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const [rovingMode, setRovingMode] = useState<CollaborationMode>(value);

  useEffect(() => {
    setRovingMode(value);
  }, [value]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (disabled) return;
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const nextIndex = (index + step + COLLABORATION_MODES.length) % COLLABORATION_MODES.length;
    const nextMode = COLLABORATION_MODES[nextIndex];
    if (nextMode) {
      setRovingMode(nextMode);
      if (commitOnArrow) onChange(nextMode);
      refs.current[nextIndex]?.focus();
    }
  };

  const onGroupBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setRovingMode(value);
    }
  };

  const activeTabMode = commitOnArrow ? value : rovingMode;

  return (
    <div
      role="radiogroup"
      aria-label={t("collaborationMode.label")}
      aria-disabled={disabled || undefined}
      onBlur={onGroupBlur}
      className="flex flex-col gap-1.5"
    >
      {COLLABORATION_MODES.map((mode, index) => {
        const visual = COLLABORATION_MODE_VISUALS[mode];
        const selected = value === mode;
        return (
          <button
            key={mode}
            ref={(el) => {
              refs.current[index] = el;
            }}
            type="button"
            role="radio"
            tabIndex={mode === activeTabMode ? 0 : -1}
            aria-checked={selected}
            disabled={disabled}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={() => {
              setRovingMode(mode);
              if (!selected) onChange(mode);
            }}
            className={cx(
              "flex items-start gap-2.5 rounded-2xl border-2 px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60",
              toneClass(visual.tone),
              selected ? "border-[var(--tone)] bg-[var(--tone)]/12" : "border-gold/40 bg-parchment-elevated enabled:hover:bg-vellum",
            )}
          >
            <ShapeGlyph shape={visual.shape} size={18} className="mt-0.5 flex-none" />
            <span className="min-w-0">
              <span className="pcr-display block text-[13.5px] text-ink">{t(visual.labelKey)}</span>
              <span className="block text-[12px] leading-snug text-ink-muted">{t(visual.descriptionKey)}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

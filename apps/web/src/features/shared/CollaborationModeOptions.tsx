/** The three explicit Project-Pod collaboration modes, each with its description, as a radio group. */
import type { CollaborationMode } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { COLLABORATION_MODE_VISUALS, ShapeGlyph, cx, toneClass } from "../../ui";
import { COLLABORATION_MODES } from "./podIdentityPalette";

export interface CollaborationModeOptionsProps {
  value: CollaborationMode;
  onChange: (mode: CollaborationMode) => void;
  disabled?: boolean;
}

export function CollaborationModeOptions({ value, onChange, disabled = false }: CollaborationModeOptionsProps): ReactElement {
  const { t } = useI18n();
  return (
    <div role="radiogroup" aria-label={t("collaborationMode.label")} aria-disabled={disabled || undefined} className="flex flex-col gap-1.5">
      {COLLABORATION_MODES.map((mode) => {
        const visual = COLLABORATION_MODE_VISUALS[mode];
        const selected = value === mode;
        return (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => {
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

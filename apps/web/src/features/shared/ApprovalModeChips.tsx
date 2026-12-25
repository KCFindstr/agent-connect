/** The approval modes as a row of chips: one radio group, a tip on each blocked mode, and a hover preview. */
import type { ApprovalMode } from "@acr/shared-types";
import type { ReactElement } from "react";

import type { TranslationKey } from "../../i18n";
import { useI18n } from "../../i18n";
import { APPROVAL_MODE_VISUALS, ShapeGlyph, cx, toneClass } from "../../ui";

export interface ApprovalModeChipsProps {
  modes: readonly ApprovalMode[];
  value: ApprovalMode;
  label: string;
  describedBy?: string;
  disabled?: boolean;
  blockFor: (mode: ApprovalMode) => TranslationKey | null;
  onChoose: (mode: ApprovalMode) => void;
  onPreview: (mode: ApprovalMode | null) => void;
}

export function ApprovalModeChips({ modes, value, label, describedBy, disabled = false, blockFor, onChoose, onPreview }: ApprovalModeChipsProps): ReactElement {
  const { t } = useI18n();
  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-describedby={describedBy}
      aria-disabled={disabled || undefined}
      onPointerLeave={() => onPreview(null)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onPreview(null);
      }}
      data-touch-hover=""
      className="flex min-w-0 flex-wrap gap-1.5"
    >
      {modes.map((mode) => {
        const visual = APPROVAL_MODE_VISUALS[mode];
        const selected = value === mode;
        const block = blockFor(mode);
        const off = disabled || block !== null;
        return (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-disabled={off}
            disabled={off}
            onPointerEnter={() => onPreview(mode)}
            onFocus={() => onPreview(mode)}
            title={block ? t(block) : undefined}
            onClick={() => onChoose(mode)}
            className={cx(
              "pcr-badge",
              toneClass(visual.tone),
              selected ? "pcr-badge--solid pcr-text-outline" : "pcr-badge--outline",
              mode === "full_control" && selected && "pcr-chip-hazard",
              off && "cursor-not-allowed opacity-50",
            )}
          >
            {/* A solid chip is filled with the tone, so its glyph takes the label colour to stay visible. */}
            <ShapeGlyph shape={visual.shape} size={12} fill={selected ? "currentColor" : undefined} />
            {t(visual.labelKey)}
          </button>
        );
      })}
    </div>
  );
}

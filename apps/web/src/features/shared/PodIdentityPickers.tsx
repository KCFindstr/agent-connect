/** Accent-swatch and shape-glyph radio groups for a Project Pod's identity. */
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { ShapeKind } from "../../ui";
import { ShapeGlyph, cx, parseShapeGlyph } from "../../ui";
import { POD_ACCENTS, POD_SHAPES, sameAccent } from "./podIdentityPalette";

interface PickerProps<T> {
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
}

export function AccentSwatchPicker({ value, onChange, disabled = false }: PickerProps<string>): ReactElement {
  const { t } = useI18n();
  return (
    <fieldset className="flex flex-col gap-1.5" disabled={disabled}>
      <legend className="pcr-display mb-1 text-[13px] text-ink-soft">{t("projectSetup.accent")}</legend>
      <div role="radiogroup" aria-label={t("projectSetup.accent")} className="flex flex-wrap gap-2">
        {POD_ACCENTS.map((swatch) => {
          const selected = sameAccent(value, swatch.hex);
          const label = t(`projectSetup.color.${swatch.id}`);
          return (
            <button
              key={swatch.id}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={label}
              title={label}
              onClick={() => onChange(swatch.hex)}
              style={{ backgroundColor: swatch.hex }}
              className={cx(
                "size-8 rounded-full border-[3px] shadow-sm transition-transform disabled:cursor-not-allowed disabled:opacity-55",
                selected ? "scale-110 border-ink" : "border-parchment-elevated enabled:hover:scale-105",
              )}
            />
          );
        })}
      </div>
    </fieldset>
  );
}

export function ShapeGlyphPicker({ value, accent, onChange, disabled = false }: PickerProps<string> & { accent: string }): ReactElement {
  const { t } = useI18n();
  const current: ShapeKind | null = parseShapeGlyph(value);
  return (
    <fieldset className="flex flex-col gap-1.5" disabled={disabled}>
      <legend className="pcr-display mb-1 text-[13px] text-ink-soft">{t("projectSetup.shape")}</legend>
      <div role="radiogroup" aria-label={t("projectSetup.shape")} className="grid grid-cols-3 gap-2 sm:grid-cols-6">
        {POD_SHAPES.map((kind) => {
          const selected = current === kind;
          return (
            <button
              key={kind}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(kind)}
              className={cx(
                "flex flex-col items-center justify-center gap-1 rounded-2xl border-2 px-1 py-2 text-center text-[11.5px] font-bold disabled:cursor-not-allowed disabled:opacity-55",
                selected ? "border-sky bg-sky/12 text-ink" : "border-gold/40 bg-parchment-elevated text-ink-soft enabled:hover:bg-vellum",
              )}
            >
              <ShapeGlyph shape={kind} size={26} fill={accent} />
              {t(`projectSetup.shape.${kind}`)}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

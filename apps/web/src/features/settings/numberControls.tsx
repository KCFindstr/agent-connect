/** Numbers: − and + around the value, a slider for amounts one sets by feel, and a bar cut into zones. */
import type { SettingSpec } from "@acr/shared-types";
import { AArrowDown, AArrowUp, Minus, Plus, Volume1, Volume2 } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { clampSettingNumber, normalizeSettingValue, stepSettingNumber } from "../../stores";
import { GuildSlider, GuildZones, cx, toneClass } from "../../ui";
import type { ControlProps } from "./settingControls";
import { ZONES, lookOf } from "./settingLooks";
import { noneText, unitText, valueText } from "./settingText";
import { useSaveOnLeave, useSettled } from "./useSettled";

interface StepperFrameProps {
  less: ReactNode;
  more: ReactNode;
  canLess: boolean;
  canMore: boolean;
  disabled: boolean;
  onStep: (direction: 1 | -1) => void;
  children: ReactNode;
}

function StepperFrame({ less, more, canLess, canMore, disabled, onStep, children }: StepperFrameProps): ReactElement {
  const { t } = useI18n();
  return (
    <div className="pcr-stepper" data-disabled={disabled || undefined}>
      <button type="button" className="pcr-stepper-btn" aria-label={t("setting.less")} disabled={disabled || !canLess} onClick={() => onStep(-1)}>
        {less}
      </button>
      {children}
      <button type="button" className="pcr-stepper-btn" aria-label={t("setting.more")} disabled={disabled || !canMore} onClick={() => onStep(1)}>
        {more}
      </button>
    </div>
  );
}

function numberOf(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

/** Where a number starts once “no limit” and the like is taken back. */
function startOf(spec: SettingSpec): number {
  return numberOf(spec.default) ?? spec.min ?? 0;
}

interface NumberInputProps {
  id?: string;
  label?: string;
  spec: SettingSpec;
  value: number | null;
  unit: string | null;
  disabled: boolean;
  onSave: (value: number) => void;
}

function NumberInput({ id, label, spec, value, unit, disabled, onSave }: NumberInputProps): ReactElement {
  const { t } = useI18n();
  const [typed, setTyped] = useState<string | null>(null);
  const shown = typed ?? (value === null ? "" : String(value));
  const none = value === null ? noneText(t, spec.key) : "";
  const finish = useSaveOnLeave(typed ?? "", () => {
    const next = typed === null || typed.trim() === "" ? Number.NaN : Number(typed);
    setTyped(null);
    if (Number.isFinite(next)) onSave(clampSettingNumber(spec, next));
  });
  return (
    <label className="pcr-stepper-value">
      <input
        id={id}
        inputMode="decimal"
        autoComplete="off"
        aria-label={label}
        value={shown}
        placeholder={none}
        disabled={disabled}
        onChange={(event) => setTyped(event.target.value)}
        onBlur={finish}
        onKeyDown={(event) => {
          if (event.key === "Enter") finish();
          const direction = event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : null;
          if (direction === null) return;
          event.preventDefault();
          setTyped(null);
          onSave(stepSettingNumber(spec, value ?? startOf(spec), direction));
        }}
        style={{ width: `${Math.max(2, shown.length || [...none].length * 2) + 1}ch` }}
      />
      {unit === null || shown === "" ? null : <span className="pcr-stepper-unit">{unit}</span>}
    </label>
  );
}

function StepperControl({ id, binding }: ControlProps): ReactElement {
  const { t } = useI18n();
  const { spec, disabled } = binding;
  const [value, change] = useSettled(numberOf(binding.value), binding.set);
  const unit = unitText(t, spec.key);
  const from = value ?? startOf(spec);
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
      {spec.nullable ? (
        <button
          type="button"
          aria-pressed={value === null}
          disabled={disabled}
          onClick={() => change(value === null ? startOf(spec) : null)}
          className={cx("pcr-badge", toneClass(value === null ? "gold" : "neutral"), value === null ? "pcr-badge--solid" : "pcr-badge--outline")}
        >
          {noneText(t, spec.key)}
        </button>
      ) : null}
      <StepperFrame
        less={<Minus size={14} strokeWidth={2.8} aria-hidden="true" />}
        more={<Plus size={14} strokeWidth={2.8} aria-hidden="true" />}
        canLess={value === null || spec.min === undefined || value > spec.min}
        canMore={value === null || spec.max === undefined || value < spec.max}
        disabled={disabled}
        onStep={(direction) => change(value === null ? from : stepSettingNumber(spec, from, direction))}
      >
        <NumberInput id={id} spec={spec} value={value} unit={unit} disabled={disabled} onSave={change} />
      </StepperFrame>
    </div>
  );
}

/** A number to type, without − and +. */
export function NumberField({ icon, title, className, ...input }: NumberInputProps & { icon?: ReactNode; title?: string; className?: string }): ReactElement {
  return (
    <div className={cx("pcr-stepper", className)} title={title} data-disabled={input.disabled || undefined}>
      {icon}
      <NumberInput {...input} />
    </div>
  );
}

/** A number that names something, such as a port: typed, never stepped. */
function PlainNumberControl({ id, binding }: ControlProps): ReactElement {
  return <NumberField id={id} spec={binding.spec} value={numberOf(binding.value)} unit={null} disabled={binding.disabled} onSave={binding.set} />;
}

function SliderControl({ binding }: ControlProps): ReactElement {
  const { t } = useI18n();
  const { spec, label, disabled } = binding;
  const [value, change] = useSettled(numberOf(binding.value) ?? startOf(spec), binding.set);
  const text = (shown: number): string => valueText(t, spec.key, shown);
  const loud = spec.key.endsWith("olume");
  return (
    <div className="flex w-72 max-w-full min-w-0 items-center gap-2.5">
      {loud ? <Volume1 size={16} aria-hidden="true" className="flex-none text-ink-muted" /> : null}
      <GuildSlider aria-label={label} min={spec.min ?? 0} max={spec.max ?? 100} step={spec.step} value={value} formatValue={text} disabled={disabled} onChange={(next) => change(clampSettingNumber(spec, next))} tone="sky" className="flex-1" />
      {loud ? <Volume2 size={16} aria-hidden="true" className="flex-none text-ink-muted" /> : null}
      <span className="pcr-tabular min-w-14 flex-none text-end text-[13px] font-extrabold text-ink">{text(value)}</span>
    </div>
  );
}

export function LadderControl({ id, binding }: ControlProps): ReactElement {
  const { spec, value, disabled, label, set, choices = spec.choices ?? [], choiceLabel } = binding;
  const at = choices.indexOf(String(value));
  const text = choiceLabel?.(String(value)) ?? String(value);
  return (
    <StepperFrame
      less={<AArrowDown size={17} aria-hidden="true" />}
      more={<AArrowUp size={17} aria-hidden="true" />}
      canLess={at > 0}
      canMore={at < choices.length - 1}
      disabled={disabled}
      onStep={(direction) => {
        const next = choices[at + direction];
        if (next !== undefined) set(next);
      }}
    >
      <output id={id} aria-label={label} className="pcr-stepper-value pcr-tabular min-w-16 justify-center">{text}</output>
    </StepperFrame>
  );
}

export function ZonesControl({ binding }: ControlProps): ReactElement | null {
  const { t } = useI18n();
  const { spec, label, disabled } = binding;
  const [stored, change] = useSettled(Array.isArray(binding.value) ? binding.value.map(Number) : [], (next) => {
    const known = normalizeSettingValue(spec, next);
    if (known !== undefined) binding.set(known);
  });
  const zones = ZONES[spec.key];
  if (zones === undefined) return null;
  const clock = spec.key === "appearance.moodHours";
  return (
    <GuildZones
      values={[...stored].sort((a, b) => a - b)}
      onChange={change}
      zones={zones}
      min={spec.min ?? 0}
      // The day ends an hour after its last whole hour.
      max={clock ? 24 : (spec.max ?? 100)}
      formatValue={(value) => (clock ? `${value}:00` : t("common.percent", { value }))}
      handleLabel={(index) => t("setting.numbers.part", { name: label, index: index + 1 })}
      disabled={disabled}
    />
  );
}

export function NumberControl(props: ControlProps): ReactElement {
  const look = lookOf(props.binding.spec.key);
  if (look === "slider") return <SliderControl {...props} />;
  return look === "plain" ? <PlainNumberControl {...props} /> : <StepperControl {...props} />;
}

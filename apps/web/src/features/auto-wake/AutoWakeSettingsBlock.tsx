import {
  AUTO_WAKE_MAX_INTERVAL_MINUTES,
  AUTO_WAKE_MIN_INTERVAL_MINUTES,
  DEFAULT_AUTO_WAKE_SETTINGS,
  type AutoWakeActiveHours,
  type AutoWakeAudience,
  type AutoWakeOverride,
  type AutoWakePrompt,
  type AutoWakeSettings,
  type BuiltinWakePrompt,
  type ProjectPod,
  type SeatInstance,
} from "@acr/shared-types";
import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";

import type { TranslationKey, TranslationParams } from "../../i18n";
import { useI18n } from "../../i18n";

type Translate = (key: TranslationKey, params?: TranslationParams) => string;
import { GuildButton, GuildSelect, GuildToggle } from "../../ui";
import { ActiveHoursFields } from "./ActiveHoursFields";
import {
  AUTO_WAKE_PRESET_MINUTES,
  BUILTIN_WAKE_PROMPT_KEYS,
  DEFAULT_ACTIVE_HOURS,
  clampIntervalMinutes,
  cleanAutoWakeOverride,
  estimateProjectTurnsPerHour,
  formatMinuteOfDay,
  resolveAutoWake,
} from "./autoWakeResolve";
import { useWakePrompts } from "./useWakePrompts";
import { WakePromptEditor } from "./WakePromptEditor";

const INHERIT = "__inherit__";
const OFF = "__off__";
const CUSTOM = "__custom__";
const ANY_TIME = "__any__";
const WINDOW = "__window__";

export function formatIntervalLabel(minutes: number | null, t: Translate): string {
  if (minutes === null) return t("autoWake.interval.off");
  if (minutes === 60) return t("autoWake.interval.hours", { count: 1 });
  if (minutes % 60 === 0 && minutes >= 60) return t("autoWake.interval.hours", { count: minutes / 60 });
  return t("autoWake.interval.minutes", { count: minutes });
}

export function formatPromptShortLabel(prompt: AutoWakePrompt, t: Translate): string {
  return prompt.kind === "builtin" ? t(`autoWake.prompt.builtin.${prompt.key}`) : t("autoWake.prompt.custom");
}

function intervalSelectValue(value: number | null | undefined, isOverride: boolean): string {
  if (isOverride && value === undefined) return INHERIT;
  if (value === null || value === undefined) return OFF;
  if ((AUTO_WAKE_PRESET_MINUTES as readonly number[]).includes(value)) return String(value);
  return CUSTOM;
}

export interface GuildAutoWakeFieldsProps {
  value: AutoWakeSettings;
  disabled?: boolean;
  onChange: (next: AutoWakeSettings) => void;
}

export function GuildAutoWakeFields({ value, disabled = false, onChange }: GuildAutoWakeFieldsProps): ReactElement {
  const { t, locale } = useI18n();
  const templates = useWakePrompts(locale);
  const [customMode, setCustomMode] = useState(
    typeof value.intervalMinutes === "number" &&
      !(AUTO_WAKE_PRESET_MINUTES as readonly number[]).includes(value.intervalMinutes),
  );
  const [customMinutes, setCustomMinutes] = useState(String(value.intervalMinutes ?? 45));
  const customInputRef = useRef<HTMLInputElement>(null);
  const prevIntervalRef = useRef<number | null>(value.intervalMinutes);

  useEffect(() => {
    if (prevIntervalRef.current === value.intervalMinutes) return;
    prevIntervalRef.current = value.intervalMinutes;
    const isCustom =
      typeof value.intervalMinutes === "number" &&
      !(AUTO_WAKE_PRESET_MINUTES as readonly number[]).includes(value.intervalMinutes);
    setCustomMode(isCustom);
    if (typeof value.intervalMinutes === "number") setCustomMinutes(String(value.intervalMinutes));
  }, [value.intervalMinutes]);

  const intervalVal = customMode ? CUSTOM : intervalSelectValue(value.intervalMinutes, false);
  const enabled = typeof value.intervalMinutes === "number" || customMode;
  const promptVal = value.prompt.kind === "builtin" ? value.prompt.key : CUSTOM;
  const activeHoursVal = value.activeHours ? WINDOW : ANY_TIME;

  const commitCustomInterval = (): void => {
    const parsed = clampIntervalMinutes(Number(customMinutes));
    setCustomMinutes(String(parsed));
    if (parsed !== value.intervalMinutes) onChange({ ...value, intervalMinutes: parsed });
  };

  return (
    <div className="flex flex-col gap-2.5">
      <div className={enabled ? "grid min-w-0 gap-2.5 sm:grid-cols-2" : "flex flex-col gap-1.5"}>
        <div className="flex flex-col gap-1.5">
          <GuildSelect<string>
            label={t("autoWake.interval.label")}
            description={t("autoWake.interval.guildHint")}
            value={intervalVal}
            disabled={disabled}
            options={[
              { value: OFF, label: t("autoWake.interval.off") },
              ...AUTO_WAKE_PRESET_MINUTES.map((m) => ({ value: String(m), label: formatIntervalLabel(m, t) })),
              { value: CUSTOM, label: t("autoWake.interval.custom") },
            ]}
            onChange={(next) => {
              if (next === OFF) {
                setCustomMode(false);
                onChange({ ...value, intervalMinutes: null });
              } else if (next === CUSTOM) {
                setCustomMode(true);
                const seed = clampIntervalMinutes(Number(customMinutes) || value.intervalMinutes || 45);
                setCustomMinutes(String(seed));
                if (typeof requestAnimationFrame === "function") {
                  requestAnimationFrame(() => {
                    customInputRef.current?.focus();
                    customInputRef.current?.select();
                  });
                }
              } else {
                setCustomMode(false);
                onChange({ ...value, intervalMinutes: Number(next) });
              }
            }}
          />
          {customMode ? (
            <div className="flex items-center gap-1.5">
              <input
                ref={customInputRef}
                type="number"
                min={AUTO_WAKE_MIN_INTERVAL_MINUTES}
                max={AUTO_WAKE_MAX_INTERVAL_MINUTES}
                disabled={disabled}
                value={customMinutes}
                onChange={(event) => setCustomMinutes(event.target.value)}
                onBlur={commitCustomInterval}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitCustomInterval();
                }}
                aria-label={t("autoWake.interval.customMinutes")}
                className="w-24 rounded-lg border border-line bg-parchment px-2 py-1 text-[12px] tabular-nums text-ink outline-none focus:border-lavender-deep"
              />
              <span className="text-[12px] text-ink-muted">{t("autoWake.interval.minutesUnit")}</span>
              <GuildButton size="xs" variant="ghost" disabled={disabled} onClick={commitCustomInterval}>
                {t("common.apply")}
              </GuildButton>
            </div>
          ) : null}
        </div>
        {enabled ? (
          <GuildSelect<AutoWakeAudience>
            label={t("autoWake.audience.label")}
            description={t("autoWake.audience.hint")}
            value={value.audience}
            disabled={disabled}
            options={[
              { value: "living", label: t("autoWake.audience.living") },
              { value: "living_and_work_focused", label: t("autoWake.audience.living_and_work_focused") },
            ]}
            onChange={(audience) => onChange({ ...value, audience })}
          />
        ) : null}
      </div>

      {enabled ? (
        <>
          <div className="flex flex-col gap-1.5">
            <GuildSelect<string>
              label={t("autoWake.prompt.label")}
              value={promptVal}
              disabled={disabled}
              options={[
                ...BUILTIN_WAKE_PROMPT_KEYS.map((key) => ({ value: key, label: t(`autoWake.prompt.builtin.${key}`) })),
                { value: CUSTOM, label: t("autoWake.prompt.custom") },
              ]}
              onChange={(next) => {
                if (next === CUSTOM) {
                  const builtinKey = value.prompt.kind === "builtin" ? value.prompt.key : null;
                  const seed =
                    value.prompt.kind === "custom"
                      ? value.prompt.text
                      : (templates.find((tpl) => tpl.key === builtinKey)?.prompt ?? templates[0]?.prompt ?? "");
                  onChange({ ...value, prompt: { kind: "custom", text: seed } });
                } else {
                  onChange({ ...value, prompt: { kind: "builtin", key: next as BuiltinWakePrompt } });
                }
              }}
            />
            <WakePromptEditor
              prompt={value.prompt}
              templates={templates}
              disabled={disabled}
              canReset={value.prompt.kind === "custom"}
              onSaveCustom={(text) => onChange({ ...value, prompt: { kind: "custom", text } })}
              onReset={() => onChange({ ...value, prompt: DEFAULT_AUTO_WAKE_SETTINGS.prompt })}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <GuildSelect<string>
              label={t("autoWake.activeHours.label")}
              value={activeHoursVal}
              disabled={disabled}
              options={[
                { value: ANY_TIME, label: t("autoWake.activeHours.anyTime") },
                { value: WINDOW, label: t("autoWake.activeHours.dailyWindow") },
              ]}
              onChange={(next) => {
                if (next === ANY_TIME) {
                  onChange({ ...value, activeHours: null });
                } else {
                  onChange({ ...value, activeHours: value.activeHours ?? DEFAULT_ACTIVE_HOURS });
                }
              }}
            />
            {value.activeHours ? (
              <ActiveHoursFields
                value={value.activeHours}
                disabled={disabled}
                onChange={(activeHours) => onChange({ ...value, activeHours })}
              />
            ) : null}
          </div>

          <GuildToggle
            tone="lavender"
            checked={value.skipWhenQuiet}
            disabled={disabled}
            label={t("autoWake.skipWhenQuiet.label")}
            description={t("autoWake.skipWhenQuiet.description")}
            onChange={(skipWhenQuiet) => onChange({ ...value, skipWhenQuiet })}
          />
        </>
      ) : null}
    </div>
  );
}

export interface ProjectAutoWakeFieldsProps {
  pod: ProjectPod;
  guild: AutoWakeSettings;
  seats: readonly SeatInstance[];
  disabled?: boolean;
  onChange: (next: AutoWakeOverride | null) => void;
}

export function ProjectAutoWakeFields({
  pod,
  guild,
  seats,
  disabled = false,
  onChange,
}: ProjectAutoWakeFieldsProps): ReactElement {
  const { t, locale } = useI18n();
  const templates = useWakePrompts(locale);
  const override = pod.autoWake ?? {};
  const resolved = resolveAutoWake(guild, pod.autoWake, null);
  const [customMode, setCustomMode] = useState(
    override.intervalMinutes !== undefined &&
      override.intervalMinutes !== null &&
      !(AUTO_WAKE_PRESET_MINUTES as readonly number[]).includes(override.intervalMinutes),
  );
  const [customMinutes, setCustomMinutes] = useState(String(resolved.intervalMinutes ?? 45));
  const customInputRef = useRef<HTMLInputElement>(null);
  const prevPodIdRef = useRef(pod.id);
  const prevIntervalRef = useRef<number | null | undefined>(override.intervalMinutes);

  useEffect(() => {
    const podChanged = prevPodIdRef.current !== pod.id;
    const intervalChanged = prevIntervalRef.current !== override.intervalMinutes;
    if (!podChanged && !intervalChanged) return;
    prevPodIdRef.current = pod.id;
    prevIntervalRef.current = override.intervalMinutes;
    const isCustom =
      override.intervalMinutes !== undefined &&
      override.intervalMinutes !== null &&
      !(AUTO_WAKE_PRESET_MINUTES as readonly number[]).includes(override.intervalMinutes);
    setCustomMode(isCustom);
    if (override.intervalMinutes !== undefined && override.intervalMinutes !== null) {
      setCustomMinutes(String(override.intervalMinutes));
    } else if (podChanged) {
      setCustomMinutes(String(resolved.intervalMinutes ?? 45));
    }
  }, [pod.id, override.intervalMinutes, resolved.intervalMinutes]);

  const patch = (next: Partial<AutoWakeOverride>): void => {
    onChange(cleanAutoWakeOverride({ ...override, ...next }));
  };

  const turnsPerHour = estimateProjectTurnsPerHour(guild, pod, seats);
  const intervalDescription =
    turnsPerHour > 0
      ? t("autoWake.interval.turnsEstimate", { count: turnsPerHour })
      : t("autoWake.interval.offHint");

  const intervalVal = customMode ? CUSTOM : intervalSelectValue(override.intervalMinutes, true);
  const enabled = typeof resolved.intervalMinutes === "number" || customMode;
  const promptVal =
    override.prompt === undefined
      ? INHERIT
      : override.prompt.kind === "builtin"
        ? override.prompt.key
        : CUSTOM;
  const audienceVal = override.audience ?? INHERIT;
  const activeHoursVal =
    override.activeHours === undefined ? INHERIT : override.activeHours === null ? ANY_TIME : WINDOW;
  const quietVal =
    override.skipWhenQuiet === undefined ? INHERIT : override.skipWhenQuiet ? "on" : "off";

  const guildActiveHoursLabel = guild.activeHours
    ? `${formatMinuteOfDay(guild.activeHours.startMinute)}-${formatMinuteOfDay(guild.activeHours.endMinute)}`
    : t("autoWake.activeHours.anyTime");

  const commitCustomInterval = (): void => {
    const parsed = clampIntervalMinutes(Number(customMinutes));
    setCustomMinutes(String(parsed));
    if (parsed !== override.intervalMinutes) patch({ intervalMinutes: parsed });
  };

  return (
    <div className="flex flex-col gap-2.5 border-t border-line/60 pt-3">
      <div className="flex flex-col gap-1.5">
        <GuildSelect<string>
          label={t("autoWake.interval.label")}
          description={intervalDescription}
          value={intervalVal}
          disabled={disabled}
          options={[
            {
              value: INHERIT,
              label: t("autoWake.inherit.guildWithValue", { value: formatIntervalLabel(guild.intervalMinutes, t) }),
            },
            { value: OFF, label: t("autoWake.interval.off") },
            ...AUTO_WAKE_PRESET_MINUTES.map((m) => ({ value: String(m), label: formatIntervalLabel(m, t) })),
            { value: CUSTOM, label: t("autoWake.interval.custom") },
          ]}
          onChange={(next) => {
            if (next === INHERIT) {
              setCustomMode(false);
              patch({ intervalMinutes: undefined });
            } else if (next === OFF) {
              setCustomMode(false);
              patch({ intervalMinutes: null });
            } else if (next === CUSTOM) {
              setCustomMode(true);
              const seed = clampIntervalMinutes(Number(customMinutes) || resolved.intervalMinutes || 45);
              setCustomMinutes(String(seed));
              if (typeof requestAnimationFrame === "function") {
                requestAnimationFrame(() => {
                  customInputRef.current?.focus();
                  customInputRef.current?.select();
                });
              }
            } else {
              setCustomMode(false);
              patch({ intervalMinutes: Number(next) });
            }
          }}
        />
        {customMode ? (
          <div className="flex items-center gap-1.5">
            <input
              ref={customInputRef}
              type="number"
              min={AUTO_WAKE_MIN_INTERVAL_MINUTES}
              max={AUTO_WAKE_MAX_INTERVAL_MINUTES}
              disabled={disabled}
              value={customMinutes}
              onChange={(event) => setCustomMinutes(event.target.value)}
              onBlur={commitCustomInterval}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitCustomInterval();
              }}
              aria-label={t("autoWake.interval.customMinutes")}
              className="w-24 rounded-lg border border-line bg-parchment px-2 py-1 text-[12px] tabular-nums text-ink outline-none focus:border-lavender-deep"
            />
            <span className="text-[12px] text-ink-muted">{t("autoWake.interval.minutesUnit")}</span>
            <GuildButton size="xs" variant="ghost" disabled={disabled} onClick={commitCustomInterval}>
              {t("common.apply")}
            </GuildButton>
          </div>
        ) : null}
      </div>

      {enabled ? (
        <>
          <div className="flex flex-col gap-1.5">
            <GuildSelect<string>
              label={t("autoWake.prompt.label")}
              value={promptVal}
              disabled={disabled}
              options={[
                {
                  value: INHERIT,
                  label: t("autoWake.inherit.guildWithValue", { value: formatPromptShortLabel(guild.prompt, t) }),
                },
                ...BUILTIN_WAKE_PROMPT_KEYS.map((key) => ({ value: key, label: t(`autoWake.prompt.builtin.${key}`) })),
                { value: CUSTOM, label: t("autoWake.prompt.custom") },
              ]}
              onChange={(next) => {
                if (next === INHERIT) {
                  patch({ prompt: undefined });
                } else if (next === CUSTOM) {
                  const builtinKey = resolved.prompt.kind === "builtin" ? resolved.prompt.key : null;
                  const seed =
                    resolved.prompt.kind === "custom"
                      ? resolved.prompt.text
                      : (templates.find((tpl) => tpl.key === builtinKey)?.prompt ?? templates[0]?.prompt ?? "");
                  patch({ prompt: { kind: "custom", text: seed } });
                } else {
                  patch({ prompt: { kind: "builtin", key: next as BuiltinWakePrompt } });
                }
              }}
            />
            {override.prompt !== undefined ? (
              <WakePromptEditor
                prompt={override.prompt}
                templates={templates}
                disabled={disabled}
                canReset={true}
                onSaveCustom={(text) => patch({ prompt: { kind: "custom", text } })}
                onReset={() => patch({ prompt: undefined })}
              />
            ) : null}
          </div>

          <GuildSelect<string>
            label={t("autoWake.audience.label")}
            value={audienceVal}
            disabled={disabled}
            options={[
              {
                value: INHERIT,
                label: t("autoWake.inherit.guildWithValue", { value: t(`autoWake.audience.${guild.audience}`) }),
              },
              { value: "living", label: t("autoWake.audience.living") },
              { value: "living_and_work_focused", label: t("autoWake.audience.living_and_work_focused") },
            ]}
            onChange={(next) =>
              patch({ audience: next === INHERIT ? undefined : (next as AutoWakeAudience) })
            }
          />

          <div className="flex flex-col gap-1.5">
            <GuildSelect<string>
              label={t("autoWake.activeHours.label")}
              value={activeHoursVal}
              disabled={disabled}
              options={[
                {
                  value: INHERIT,
                  label: t("autoWake.inherit.guildWithValue", { value: guildActiveHoursLabel }),
                },
                { value: ANY_TIME, label: t("autoWake.activeHours.anyTime") },
                { value: WINDOW, label: t("autoWake.activeHours.dailyWindow") },
              ]}
              onChange={(next) => {
                if (next === INHERIT) {
                  patch({ activeHours: undefined });
                } else if (next === ANY_TIME) {
                  patch({ activeHours: null });
                } else {
                  const seed: AutoWakeActiveHours = resolved.activeHours ?? DEFAULT_ACTIVE_HOURS;
                  patch({ activeHours: seed });
                }
              }}
            />
            {override.activeHours ? (
              <ActiveHoursFields
                value={override.activeHours}
                disabled={disabled}
                onChange={(activeHours) => patch({ activeHours })}
              />
            ) : null}
          </div>

          <GuildSelect<string>
            label={t("autoWake.skipWhenQuiet.label")}
            description={t("autoWake.skipWhenQuiet.description")}
            value={quietVal}
            disabled={disabled}
            options={[
              {
                value: INHERIT,
                label: t("autoWake.inherit.guildWithValue", {
                  value: t(guild.skipWhenQuiet ? "autoWake.toggle.on" : "autoWake.toggle.off"),
                }),
              },
              { value: "on", label: t("autoWake.toggle.on") },
              { value: "off", label: t("autoWake.toggle.off") },
            ]}
            onChange={(next) =>
              patch({ skipWhenQuiet: next === INHERIT ? undefined : next === "on" })
            }
          />
        </>
      ) : null}
    </div>
  );
}

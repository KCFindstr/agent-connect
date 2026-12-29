/** The agent's own auto-wake card in its Profile: Off is one row; On shows schedule, next wake, and options. */
import {
  AUTO_WAKE_MAX_CRON_CHARS,
  DEFAULT_SEAT_AUTO_WAKE,
  type AutoWakeActiveHours,
  type AutoWakeSchedule,
  type BuiltinWakePrompt,
  type ProjectPod,
  type SeatAutoWake,
  type SeatInstance,
  type SeatRuntimeSnapshot,
} from "@acr/shared-types";
import { AlarmClock, ChevronRight } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useMemo, useState } from "react";

import type { TranslationKey, TranslationParams } from "../../i18n";
import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { guildNumber } from "../../stores/settingSpecsStore";
import { GuildSelect, GuildToggle, cx } from "../../ui";
import { ActiveHoursFields } from "./ActiveHoursFields";
import {
  AUTO_WAKE_PRESETS,
  BUILTIN_WAKE_PROMPT_KEYS,
  CRON_EXAMPLES,
  DEFAULT_ACTIVE_HOURS,
  INTERVAL_UNITS,
  activeHoursFit,
  autoWakeSuppression,
  enabledAutoWake,
  formatMinuteOfDay,
  formatWakeTime,
  intervalToMinutes,
  normalizeSeatAutoWake,
  presetChoice,
  presetOf,
  previewNextWake,
  relativeWake,
  splitIntervalMinutes,
  suggestActiveHours,
  type AutoWakePresetId,
  type IntervalUnit,
} from "./autoWakeModel";
import { normalizeCronExpression, validateCron, type CronError } from "./cron";
import { useWakePrompts } from "./useWakePrompts";
import { WakePromptEditor } from "./WakePromptEditor";

const CUSTOM = "__custom__";

export interface SeatAutoWakeCardProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  disabled: boolean;
}

/** Store-connected card: every edit shows at once and reverts only if the daemon refuses it. */
export function SeatAutoWakeCard({ seat, runtime, disabled }: SeatAutoWakeCardProps): ReactElement {
  const project = useGuildStore((state) => state.snapshot?.projects.find((pod) => pod.id === seat.projectId) ?? null);
  const setSeatAutoWake = useGuildStore((state) => state.setSeatAutoWake);
  const defaultMinutes = useGuildStore((state) => guildNumber(state.settings, "autoWake.defaultMinutes", 120));
  return (
    <AutoWakeCard
      seat={seat}
      project={project}
      runtime={runtime}
      disabled={disabled}
      defaultMinutes={defaultMinutes}
      onChange={(next) => void setSeatAutoWake(seat.seatId, next)}
    />
  );
}

export interface AutoWakeCardProps {
  seat: SeatInstance;
  project: ProjectPod | null;
  runtime: SeatRuntimeSnapshot | null;
  disabled?: boolean;
  /** Interval of an agent that wakes on its own for the first time. */
  defaultMinutes?: number;
  onChange: (next: SeatAutoWake) => void;
  /** Fixed clock (tests); the live card ticks on its own. */
  nowMs?: number;
}

export function AutoWakeCard({ seat, project, runtime, disabled = false, defaultMinutes, onChange, nowMs }: AutoWakeCardProps): ReactElement {
  const { t } = useI18n();
  const config = normalizeSeatAutoWake(seat.autoWake);
  const on = config?.enabled === true;
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-gold/45 bg-vellum/60 px-2.5 py-2">
      <GuildToggle
        size="sm"
        tone="lavender"
        checked={on}
        disabled={disabled}
        label={
          <span className="flex items-center gap-1.5 text-[13px]">
            <AlarmClock size={14} aria-hidden="true" className="text-lavender-deep" />
            {t("autoWake.title")}
          </span>
        }
        onChange={(next) => onChange(next ? enabledAutoWake(config, defaultMinutes) : { ...(config ?? DEFAULT_SEAT_AUTO_WAKE), enabled: false })}
      />
      {on && config ? (
        <AutoWakeBody
          key={seat.seatId}
          seat={seat}
          project={project}
          runtime={runtime}
          config={config}
          disabled={disabled}
          onChange={onChange}
          nowMs={nowMs}
        />
      ) : null}
    </div>
  );
}

function useMinuteNow(fixed: number | undefined): number {
  const [now, setNow] = useState(() => fixed ?? Date.now());
  useEffect(() => {
    if (fixed !== undefined) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [fixed]);
  return fixed ?? now;
}

interface AutoWakeBodyProps {
  seat: SeatInstance;
  project: ProjectPod | null;
  runtime: SeatRuntimeSnapshot | null;
  config: SeatAutoWake;
  disabled: boolean;
  onChange: (next: SeatAutoWake) => void;
  nowMs: number | undefined;
}

function AutoWakeBody({ seat, project, runtime, config, disabled, onChange, nowMs }: AutoWakeBodyProps): ReactElement {
  const { t, locale } = useI18n();
  const now = useMinuteNow(nowMs);
  const [customMode, setCustomMode] = useState<"interval" | "cron" | null>(null);
  // The daemon's value from before a local schedule edit; the local preview stands in until a fresh one arrives.
  const [staleRuntime, setStaleRuntime] = useState<string | null | undefined>(undefined);
  const liveNext = runtime?.nextScheduledWakeAt ?? null;

  useEffect(() => {
    if (staleRuntime !== undefined && liveNext !== staleRuntime) setStaleRuntime(undefined);
  }, [liveNext, staleRuntime]);

  const save = (patch: Partial<SeatAutoWake>): void => {
    if (patch.schedule !== undefined || patch.activeHours !== undefined) setStaleRuntime(liveNext);
    onChange({ ...config, ...patch });
  };

  // A preset the saved active hours would never let run stays local (with an error) until the hours fit it.
  const [scheduleDraft, setScheduleDraft] = useState<AutoWakeSchedule | null>(null);
  const schedule = scheduleDraft ?? config.schedule;
  const selected: AutoWakePresetId =
    customMode === "interval" ? "customInterval" : customMode === "cron" ? "customCron" : presetOf(schedule);
  const cronPending = selected === "customCron" && config.schedule.kind !== "cron";

  const choosePreset = (id: AutoWakePresetId): void => {
    const choice = presetChoice(config, id);
    setCustomMode(choice.customMode);
    setScheduleDraft(choice.draft);
    if (choice.save) save({ schedule: choice.save });
  };

  /** Active hours edits: a pending preset goes out with them once they fit it. */
  const saveHours = (activeHours: AutoWakeActiveHours | null): void => {
    const pending = scheduleDraft;
    setScheduleDraft(null);
    save(pending ? { activeHours, schedule: pending } : { activeHours });
  };

  const preview = (() => {
    if (scheduleDraft) return { tone: "warn" as const, text: t("autoWake.cron.error.never_matches") };
    const suppression = autoWakeSuppression(seat, project, runtime);
    if (suppression) return { tone: "muted" as const, text: t(`autoWake.suppressed.${suppression}`) };
    if (cronPending) return null;
    const liveMs = liveNext && staleRuntime === undefined ? Date.parse(liveNext) : Number.NaN;
    const nextMs = Number.isFinite(liveMs) && liveMs > now ? liveMs : previewNextWake(config, { seatId: seat.seatId, nowMs: now });
    if (nextMs === null) return { tone: "warn" as const, text: t("autoWake.cron.error.never_matches") };
    const relative = relativeWake(nextMs, now);
    return {
      tone: "next" as const,
      text: t("autoWake.next", {
        time: formatWakeTime(nextMs, now, locale),
        relative: t(`autoWake.next.in.${relative.unit}`, { count: relative.count }),
      }),
    };
  })();

  return (
    <div className="flex flex-col gap-2">
      <GuildSelect<AutoWakePresetId>
        size="sm"
        aria-label={t("autoWake.schedule.label")}
        value={selected}
        disabled={disabled}
        options={AUTO_WAKE_PRESETS.map((preset) => ({ value: preset.id, label: t(`autoWake.preset.${preset.id}`) }))}
        onChange={choosePreset}
      />
      {selected === "customInterval" && config.schedule.kind === "interval" ? (
        <IntervalFields
          minutes={config.schedule.minutes}
          disabled={disabled}
          onCommit={(minutes) => save({ schedule: { kind: "interval", minutes } })}
        />
      ) : null}
      {selected === "customCron" ? (
        <CronFields
          expression={config.schedule.kind === "cron" ? config.schedule.expression : ""}
          activeHours={config.activeHours}
          disabled={disabled}
          onCommit={(expression) => save({ schedule: { kind: "cron", expression } })}
        />
      ) : null}
      {preview ? (
        <p
          className={cx(
            "text-[12px] leading-snug",
            preview.tone === "next" ? "text-ink-soft tabular-nums" : preview.tone === "warn" ? "text-rose-deep" : "text-ink-muted",
          )}
        >
          {preview.text}
        </p>
      ) : null}
      <AutoWakeOptions config={config} schedule={schedule} disabled={disabled} save={save} saveHours={saveHours} />
    </div>
  );
}

interface IntervalFieldsProps {
  minutes: number;
  disabled: boolean;
  onCommit: (minutes: number) => void;
}

function IntervalFields({ minutes, disabled, onCommit }: IntervalFieldsProps): ReactElement {
  const { t } = useI18n();
  const shown = splitIntervalMinutes(minutes);
  const [draft, setDraft] = useState(String(shown.value));
  const [unit, setUnit] = useState<IntervalUnit>(shown.unit);
  const inputId = useId();

  useEffect(() => {
    const next = splitIntervalMinutes(minutes);
    setDraft(String(next.value));
    setUnit(next.unit);
  }, [minutes]);

  const commit = (raw: string, nextUnit: IntervalUnit): void => {
    const value = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(value)) {
      const reset = splitIntervalMinutes(minutes);
      setDraft(String(reset.value));
      setUnit(reset.unit);
      return;
    }
    const total = intervalToMinutes(value, nextUnit);
    const display = splitIntervalMinutes(total);
    setDraft(String(display.value));
    setUnit(display.unit);
    if (total !== minutes) onCommit(total);
  };

  return (
    <div className="flex items-center gap-1.5">
      <label htmlFor={inputId} className="text-[12px] text-ink-soft">
        {t("autoWake.interval.every")}
      </label>
      <input
        id={inputId}
        type="number"
        min={1}
        step={1}
        inputMode="numeric"
        disabled={disabled}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => commit(draft, unit)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit(draft, unit);
        }}
        aria-label={t("autoWake.interval.value")}
        className="w-16 rounded-lg border border-gold/60 bg-parchment px-2 py-0.5 text-[12px] tabular-nums text-ink outline-none focus:border-lavender-deep disabled:cursor-not-allowed disabled:opacity-60"
      />
      <GuildSelect<IntervalUnit>
        size="sm"
        aria-label={t("autoWake.interval.unit")}
        value={unit}
        disabled={disabled}
        options={INTERVAL_UNITS.map((value) => ({ value, label: t(`autoWake.interval.unit.${value}`) }))}
        onChange={(next) => commit(draft, next)}
      />
    </div>
  );
}

interface CronFieldsProps {
  expression: string;
  activeHours: AutoWakeActiveHours | null;
  disabled: boolean;
  onCommit: (expression: string) => void;
}

const CRON_FIELD_KEYS: readonly TranslationKey[] = [
  "autoWake.cron.field.0",
  "autoWake.cron.field.1",
  "autoWake.cron.field.2",
  "autoWake.cron.field.3",
  "autoWake.cron.field.4",
];

type Translate = (key: TranslationKey, params?: TranslationParams) => string;

export function cronErrorText(error: CronError, t: Translate): string {
  const fieldKey = error.field === undefined ? undefined : CRON_FIELD_KEYS[error.field];
  return t(`autoWake.cron.error.${error.code}`, { field: fieldKey ? t(fieldKey) : "", max: AUTO_WAKE_MAX_CRON_CHARS });
}

function CronFields({ expression, activeHours, disabled, onCommit }: CronFieldsProps): ReactElement {
  const { t } = useI18n();
  const [draft, setDraft] = useState(expression);
  const [showEmpty, setShowEmpty] = useState(false);
  const hintId = useId();
  const errorId = useId();

  useEffect(() => {
    setDraft(expression);
  }, [expression]);

  const error = useMemo(() => {
    if (draft.trim() === "") return showEmpty ? ({ code: "empty" } satisfies CronError) : null;
    return validateCron(draft, { activeHours });
  }, [draft, activeHours, showEmpty]);

  const commit = (raw: string): void => {
    if (raw.trim() === "") {
      setShowEmpty(true);
      return;
    }
    // The draft's validation is already memoized; only a chip's different text needs a fresh check.
    if ((raw === draft ? error : validateCron(raw, { activeHours })) !== null) return;
    const normalized = normalizeCronExpression(raw);
    setDraft(normalized);
    if (normalized !== expression) onCommit(normalized);
  };

  return (
    <div className="flex flex-col gap-1">
      <input
        type="text"
        autoFocus={expression === ""}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        disabled={disabled}
        value={draft}
        placeholder="0 9 * * 1-5"
        onChange={(event) => {
          setDraft(event.target.value);
          setShowEmpty(false);
        }}
        onBlur={() => commit(draft)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit(draft);
        }}
        aria-label={t("autoWake.cron.label")}
        aria-invalid={error !== null}
        aria-describedby={error ? errorId : hintId}
        className={cx(
          "w-full rounded-lg border bg-parchment px-2 py-1 font-mono text-[12px] text-ink outline-none transition-colors focus:border-lavender-deep disabled:cursor-not-allowed disabled:opacity-60",
          error ? "border-rose" : "border-gold/60",
        )}
      />
      {error ? (
        <p id={errorId} role="alert" className="text-[11px] leading-snug text-rose-deep">
          {cronErrorText(error, t)}
        </p>
      ) : (
        <p id={hintId} className="font-mono text-[11px] text-ink-muted">
          {t("autoWake.cron.hint")}
        </p>
      )}
      <div role="group" aria-label={t("autoWake.cron.examples")} className="flex flex-wrap gap-1">
        {CRON_EXAMPLES.map((example) => (
          <button
            key={example}
            type="button"
            disabled={disabled}
            onClick={() => {
              setDraft(example);
              setShowEmpty(false);
              commit(example);
            }}
            className={cx(
              "rounded-md border border-gold/45 bg-parchment px-1.5 py-0.5 font-mono text-[11px] text-ink-soft transition-colors",
              disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:border-lavender hover:text-ink",
            )}
          >
            {example}
          </button>
        ))}
      </div>
    </div>
  );
}

interface AutoWakeOptionsProps {
  config: SeatAutoWake;
  /** The schedule the hours must fit: a pending preset, else the saved one. */
  schedule: AutoWakeSchedule;
  disabled: boolean;
  save: (patch: Partial<SeatAutoWake>) => void;
  saveHours: (hours: AutoWakeActiveHours | null) => void;
}

function AutoWakeOptions({ config, schedule, disabled, save, saveHours }: AutoWakeOptionsProps): ReactElement {
  const { t, locale } = useI18n();
  const templates = useWakePrompts(locale);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const prompt = config.prompt;
  const promptLabel = prompt.kind === "builtin" ? t(`autoWake.prompt.builtin.${prompt.key}`) : t("autoWake.prompt.custom");
  const hours = config.activeHours;
  // A window that would leave the cron schedule with no wake stays a local draft (with an error) until it fits.
  const [hoursDraft, setHoursDraft] = useState<AutoWakeActiveHours | null>(null);
  const scheduleKey = JSON.stringify(schedule);
  useEffect(() => setHoursDraft(null), [scheduleKey]);
  const shownHours = hoursDraft ?? hours;
  const applyHours = (next: AutoWakeActiveHours): void => {
    if (!activeHoursFit(schedule, next)) {
      setHoursDraft(next);
      return;
    }
    setHoursDraft(null);
    saveHours(next);
  };
  const hoursLabel = hours
    ? `${formatMinuteOfDay(hours.startMinute)}-${formatMinuteOfDay(hours.endMinute)}`
    : t("autoWake.activeHours.anyTime");
  const summary = [promptLabel, hoursLabel, config.skipWhenQuiet ? t("autoWake.skipWhenQuiet.label") : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="flex min-w-0 cursor-pointer items-center gap-1 self-stretch text-left text-[11.5px] text-ink-muted hover:text-ink"
      >
        <ChevronRight size={12} aria-hidden="true" className={cx("flex-none transition-transform", open && "rotate-90")} />
        <span className="flex-none font-medium">{t("autoWake.options")}</span>
        {open ? null : <span className="min-w-0 truncate">· {summary}</span>}
      </button>
      {open ? (
        <div id={panelId} className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-1.5">
            <GuildSelect<string>
              size="sm"
              label={t("autoWake.prompt.label")}
              value={prompt.kind === "builtin" ? prompt.key : CUSTOM}
              disabled={disabled}
              options={[
                ...BUILTIN_WAKE_PROMPT_KEYS.map((key) => ({ value: key, label: t(`autoWake.prompt.builtin.${key}`) })),
                { value: CUSTOM, label: t("autoWake.prompt.custom") },
              ]}
              onChange={(next) => {
                if (next !== CUSTOM) {
                  save({ prompt: { kind: "builtin", key: next as BuiltinWakePrompt } });
                  return;
                }
                if (prompt.kind === "custom") return;
                const seed = templates.find((tpl) => tpl.key === prompt.key)?.prompt ?? templates[0]?.prompt ?? "";
                save({ prompt: { kind: "custom", text: seed } });
              }}
            />
            {prompt.kind === "custom" ? (
              <WakePromptEditor
                prompt={prompt}
                templates={templates}
                disabled={disabled}
                canReset={true}
                onSaveCustom={(text) => save({ prompt: { kind: "custom", text } })}
                onReset={() => save({ prompt: DEFAULT_SEAT_AUTO_WAKE.prompt })}
              />
            ) : null}
          </div>
          <GuildToggle
            size="sm"
            tone="lavender"
            checked={shownHours !== null}
            disabled={disabled}
            label={<span className="text-[13px]">{t("autoWake.activeHours.label")}</span>}
            onChange={(next) => {
              if (next) {
                const suggested = suggestActiveHours(schedule);
                if (suggested) applyHours(suggested);
                else setHoursDraft(DEFAULT_ACTIVE_HOURS);
                return;
              }
              setHoursDraft(null);
              if (hours) saveHours(null);
            }}
          />
          {shownHours ? <ActiveHoursFields value={shownHours} disabled={disabled} onChange={applyHours} /> : null}
          {hoursDraft ? (
            <p role="alert" className="-mt-1 text-[11px] leading-snug text-rose-deep">
              {cronErrorText({ code: "never_matches" }, t)}
            </p>
          ) : null}
          <GuildToggle
            size="sm"
            tone="lavender"
            checked={config.skipWhenQuiet}
            disabled={disabled}
            label={<span className="text-[13px]">{t("autoWake.skipWhenQuiet.label")}</span>}
            description={t("autoWake.skipWhenQuiet.description")}
            onChange={(skipWhenQuiet) => save({ skipWhenQuiet })}
          />
        </div>
      ) : null}
    </div>
  );
}

import {
  AUTO_WAKE_MAX_INTERVAL_MINUTES,
  AUTO_WAKE_MIN_INTERVAL_MINUTES,
  DEFAULT_AUTO_WAKE_SETTINGS,
  type AutoWakeOverride,
  type BuiltinWakePrompt,
  type SeatInstance,
  type SeatRuntimeSnapshot,
} from "@acr/shared-types";
import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildButton, GuildSelect } from "../../ui";
import { formatIntervalLabel, formatPromptShortLabel } from "./AutoWakeSettingsBlock";
import {
  AUTO_WAKE_PRESET_MINUTES,
  BUILTIN_WAKE_PROMPT_KEYS,
  clampIntervalMinutes,
  cleanAutoWakeOverride,
  formatNextCheckInTime,
  isAudienceEligible,
  resolveAutoWake,
} from "./autoWakeResolve";
import { useWakePrompts } from "./useWakePrompts";
import { WakePromptEditor } from "./WakePromptEditor";

const INHERIT = "__inherit__";
const OFF = "__off__";
const CUSTOM = "__custom__";

export interface SeatAutoWakeRowProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  disabled: boolean;
}

export function SeatAutoWakeRow({ seat, runtime, disabled }: SeatAutoWakeRowProps): ReactElement {
  const { t, locale } = useI18n();
  const settings = useGuildStore((state) => state.settings);
  const project = useGuildStore((state) => state.snapshot?.projects.find((p) => p.id === seat.projectId) ?? null);
  const updateSeat = useGuildStore((state) => state.updateSeat);
  const templates = useWakePrompts(locale);

  const guild = settings?.autoWake ?? DEFAULT_AUTO_WAKE_SETTINGS;
  const projectResolved = resolveAutoWake(guild, project?.autoWake, null);
  const resolved = resolveAutoWake(guild, project?.autoWake, seat.autoWake);
  const override = seat.autoWake ?? {};

  const [customMode, setCustomMode] = useState(
    override.intervalMinutes !== undefined &&
      override.intervalMinutes !== null &&
      !(AUTO_WAKE_PRESET_MINUTES as readonly number[]).includes(override.intervalMinutes),
  );
  const [customMinutes, setCustomMinutes] = useState(String(resolved.intervalMinutes ?? 45));
  const [promptOpen, setPromptOpen] = useState(override.prompt !== undefined);
  const customInputRef = useRef<HTMLInputElement>(null);
  const prevSeatIdRef = useRef(seat.seatId);
  const prevIntervalRef = useRef<number | null | undefined>(override.intervalMinutes);
  const prevPromptRef = useRef(override.prompt);

  useEffect(() => {
    const seatChanged = prevSeatIdRef.current !== seat.seatId;
    const intervalChanged = prevIntervalRef.current !== override.intervalMinutes;
    const promptChanged = prevPromptRef.current !== override.prompt;
    if (seatChanged || intervalChanged) {
      prevIntervalRef.current = override.intervalMinutes;
      const isCustom =
        override.intervalMinutes !== undefined &&
        override.intervalMinutes !== null &&
        !(AUTO_WAKE_PRESET_MINUTES as readonly number[]).includes(override.intervalMinutes);
      setCustomMode(isCustom);
      if (override.intervalMinutes !== undefined && override.intervalMinutes !== null) {
        setCustomMinutes(String(override.intervalMinutes));
      } else if (seatChanged) {
        setCustomMinutes(String(resolved.intervalMinutes ?? 45));
      }
    }
    if (seatChanged || promptChanged) {
      prevPromptRef.current = override.prompt;
      setPromptOpen(override.prompt !== undefined);
    }
    prevSeatIdRef.current = seat.seatId;
  }, [seat.seatId, override.intervalMinutes, override.prompt, resolved.intervalMinutes]);

  const saveOverride = (next: Partial<AutoWakeOverride>): void => {
    const merged = cleanAutoWakeOverride({ ...override, ...next });
    void updateSeat(seat.seatId, { autoWake: merged });
  };

  const intervalVal = customMode
    ? CUSTOM
    : override.intervalMinutes === undefined
      ? INHERIT
      : override.intervalMinutes === null
        ? OFF
        : (AUTO_WAKE_PRESET_MINUTES as readonly number[]).includes(override.intervalMinutes)
          ? String(override.intervalMinutes)
          : CUSTOM;

  const projectDefaultDetail =
    projectResolved.intervalMinutes === null
      ? t("autoWake.interval.off")
      : `${formatIntervalLabel(projectResolved.intervalMinutes, t)} · ${t(`autoWake.layer.${projectResolved.intervalSource}`)}`;

  const nextTime = formatNextCheckInTime(runtime?.nextScheduledWakeAt, locale);
  const description = (() => {
    if (seat.autonomyMode === "silent") return t("autoWake.seat.silentNote");
    if (resolved.intervalMinutes === null) return t("autoWake.interval.offHint");
    if (!isAudienceEligible(resolved.audience, seat.autonomyMode)) return t("autoWake.seat.workFocusedExcluded");
    if (seat.userAsleep) return t("autoWake.seat.asleepNote");
    if (project && !project.agentWakes) return t("autoWake.seat.projectWakesOff");
    if (nextTime) return t("autoWake.seat.nextCheckIn", { time: nextTime });
    return t("autoWake.seat.activeSummary", {
      interval: formatIntervalLabel(resolved.intervalMinutes, t),
      prompt: formatPromptShortLabel(resolved.prompt, t),
    });
  })();

  const commitCustomInterval = (): void => {
    const parsed = clampIntervalMinutes(Number(customMinutes));
    setCustomMinutes(String(parsed));
    if (parsed !== override.intervalMinutes) saveOverride({ intervalMinutes: parsed });
  };

  const promptVal =
    override.prompt === undefined
      ? INHERIT
      : override.prompt.kind === "builtin"
        ? override.prompt.key
        : CUSTOM;

  const canConfigurePrompt = resolved.intervalMinutes !== null && seat.autonomyMode !== "silent";

  return (
    <div className="flex flex-col gap-1.5">
      <GuildSelect<string>
        size="sm"
        label={t("autoWake.seat.label")}
        description={description}
        value={intervalVal}
        disabled={disabled}
        options={[
          {
            value: INHERIT,
            label: t("autoWake.inherit.projectWithValue", { value: projectDefaultDetail }),
          },
          { value: OFF, label: t("autoWake.interval.off") },
          ...AUTO_WAKE_PRESET_MINUTES.map((m) => ({ value: String(m), label: formatIntervalLabel(m, t) })),
          { value: CUSTOM, label: t("autoWake.interval.custom") },
        ]}
        onChange={(next) => {
          if (next === INHERIT) {
            setCustomMode(false);
            saveOverride({ intervalMinutes: undefined });
          } else if (next === OFF) {
            setCustomMode(false);
            saveOverride({ intervalMinutes: null });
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
            saveOverride({ intervalMinutes: Number(next) });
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
            className="w-20 rounded-lg border border-line bg-parchment px-2 py-0.5 text-[12px] tabular-nums text-ink outline-none focus:border-lavender-deep"
          />
          <span className="text-[11.5px] text-ink-muted">{t("autoWake.interval.minutesUnit")}</span>
          <GuildButton size="xs" variant="ghost" disabled={disabled} onClick={commitCustomInterval}>
            {t("common.apply")}
          </GuildButton>
        </div>
      ) : null}

      {canConfigurePrompt ? (
        promptOpen ? (
          <div className="flex flex-col gap-1.5">
            <GuildSelect<string>
              size="sm"
              label={t("autoWake.prompt.label")}
              value={promptVal}
              disabled={disabled}
              options={[
                {
                  value: INHERIT,
                  label: t("autoWake.inherit.projectWithValue", {
                    value: `${formatPromptShortLabel(projectResolved.prompt, t)} · ${t(`autoWake.layer.${projectResolved.promptSource}`)}`,
                  }),
                },
                ...BUILTIN_WAKE_PROMPT_KEYS.map((key) => ({ value: key, label: t(`autoWake.prompt.builtin.${key}`) })),
                { value: CUSTOM, label: t("autoWake.prompt.custom") },
              ]}
              onChange={(next) => {
                if (next === INHERIT) {
                  saveOverride({ prompt: undefined });
                } else if (next === CUSTOM) {
                  const builtinKey = resolved.prompt.kind === "builtin" ? resolved.prompt.key : null;
                  const seed =
                    resolved.prompt.kind === "custom"
                      ? resolved.prompt.text
                      : (templates.find((tpl) => tpl.key === builtinKey)?.prompt ?? templates[0]?.prompt ?? "");
                  saveOverride({ prompt: { kind: "custom", text: seed } });
                } else {
                  saveOverride({ prompt: { kind: "builtin", key: next as BuiltinWakePrompt } });
                }
              }}
            />
            {override.prompt !== undefined ? (
              <WakePromptEditor
                prompt={override.prompt}
                templates={templates}
                disabled={disabled}
                canReset={true}
                onSaveCustom={(text) => saveOverride({ prompt: { kind: "custom", text } })}
                onReset={() => {
                  saveOverride({ prompt: undefined });
                  setPromptOpen(false);
                }}
              />
            ) : null}
          </div>
        ) : (
          <div className="flex items-center justify-between px-0.5 text-[11.5px] text-ink-muted">
            <span>
              {t("autoWake.prompt.label")}: {formatPromptShortLabel(resolved.prompt, t)}
            </span>
            <button
              type="button"
              disabled={disabled}
              onClick={() => setPromptOpen(true)}
              className="cursor-pointer font-medium text-lavender-deep hover:underline disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t("autoWake.prompt.customize")}
            </button>
          </div>
        )
      ) : null}
    </div>
  );
}

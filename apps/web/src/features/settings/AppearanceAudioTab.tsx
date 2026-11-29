/** Lighting mood cards, Reduce Motion, language, and the Web-Audio chimes (mute, volume, test). */
import type { LucideIcon } from "lucide-react";
import { Bell, Coffee, Flame, Languages, Palette, Sun, Volume2, VolumeX } from "lucide-react";
import type { CSSProperties, ReactElement } from "react";
import { useId, useMemo, useState } from "react";

import { MAX_HOVER_TIP_DELAY_MS } from "../../campus/hoverTiming";
import { useReducedMotion } from "../../hooks";
import { LOCALE_REGISTRY, useI18n } from "../../i18n";
import { configureChimes, getChimeConfig, playChime } from "../../services";
import { selectLocale, useGuildStore, useUiStore } from "../../stores";
import type { LightingMood } from "../../ui";
import { GuildButton, GuildSelect, GuildSlider, GuildToggle, LIGHTING_MOODS, cx } from "../../ui";
import { SettingsSection } from "./SettingsSection";

const MOOD_PREVIEW: Readonly<Record<LightingMood, { bg: CSSProperties; icon: LucideIcon; badgeClass: string }>> = {
  morning: {
    bg: { background: "linear-gradient(160deg, var(--color-sky-hi), var(--color-parchment-elevated) 70%)" },
    icon: Sun,
    badgeClass: "bg-parchment-elevated/80 text-amber-deep ring-1 ring-gold/60",
  },
  afternoon: {
    bg: { background: "linear-gradient(160deg, var(--color-amber-hi), var(--color-gold) 75%)" },
    icon: Coffee,
    badgeClass: "bg-parchment-elevated/80 text-oak-deep ring-1 ring-oak/40",
  },
  "lantern-evening": {
    bg: { background: "linear-gradient(160deg, var(--color-dusk), var(--color-lavender-deep) 80%)" },
    icon: Flame,
    badgeClass: "bg-oak-deep/55 text-amber-hi ring-1 ring-amber-hi/50",
  },
};

export function AppearanceAudioTab(): ReactElement {
  const { t, locale } = useI18n();
  const hoverDelayDescId = useId();
  const reducedMotion = useReducedMotion();
  const lightingMood = useUiStore((state) => state.lightingMood);
  const reduceOverride = useUiStore((state) => state.reduceMotionOverride);
  const hoverTipDelayMs = useUiStore((state) => state.hoverTipDelayMs);
  const setLightingMood = useUiStore((state) => state.setLightingMood);
  const setReduceMotionOverride = useUiStore((state) => state.setReduceMotionOverride);
  const setHoverTipDelayMs = useUiStore((state) => state.setHoverTipDelayMs);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const [chimes, setChimes] = useState(getChimeConfig);
  const localeOptions = useMemo(
    () =>
      LOCALE_REGISTRY.map((descriptor) => ({
        value: descriptor.code,
        label: descriptor.nativeName,
        lang: descriptor.code,
        dir: descriptor.dir,
      })),
    [],
  );

  const setReduceMotion = (reduce: boolean | null): void => {
    setReduceMotionOverride(reduce);
    void updateSettings({ reduceMotion: reduce ?? false });
  };

  const changeChimes = (patch: Parameters<typeof configureChimes>[0]): void => setChimes(configureChimes(patch));

  return (
    <div className="flex flex-col gap-3">
      <SettingsSection title={t("settings.lightingMood")} description={t("settings.lightingMood.description")} icon={<Palette size={16} />}>
        <div role="radiogroup" aria-label={t("settings.lightingMood")} className="grid gap-2 sm:grid-cols-3">
          {LIGHTING_MOODS.map((mood) => {
            const selected = mood === lightingMood;
            const preview = MOOD_PREVIEW[mood];
            const MoodIcon = preview.icon;
            return (
              <button
                key={mood}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setLightingMood(mood)}
                className={cx(
                  "flex flex-col overflow-hidden rounded-2xl border-[3px] bg-parchment-elevated text-left transition-transform",
                  selected ? "scale-[1.02] border-sky shadow-md" : "border-gold/40 hover:-translate-y-0.5",
                )}
              >
                <span aria-hidden="true" className="grid h-16 place-items-center" style={preview.bg}>
                  <span className={cx("grid size-10 place-items-center rounded-full shadow-sm", preview.badgeClass)}>
                    <MoodIcon size={20} strokeWidth={2.3} />
                  </span>
                </span>
                <span className="flex flex-col gap-0.5 px-2.5 py-2">
                  <span className="pcr-display text-[13.5px] text-ink">{t(`settings.lightingMood.${mood}`)}</span>
                  <span className="text-[11.5px] leading-snug text-ink-muted">{t(`settings.lightingMood.${mood}.description`)}</span>
                </span>
              </button>
            );
          })}
        </div>
      </SettingsSection>
      <SettingsSection title={t("settings.section.accessibility")} icon={<Languages size={16} />}>
        <GuildToggle
          tone="sky"
          checked={reducedMotion}
          onChange={setReduceMotion}
          label={t("settings.reduceMotion")}
          description={reduceOverride === null ? `${t("settings.reduceMotion.description")} ${t("settings.reduceMotion.followingSystem")}` : t("settings.reduceMotion.description")}
        />
        {reduceOverride !== null ? (
          <GuildButton size="xs" variant="ghost" onClick={() => setReduceMotion(null)} className="self-start">
            {t("settings.reduceMotion.useSystem")}
          </GuildButton>
        ) : null}
        <div className="flex flex-col gap-1">
          <GuildSlider
            label={t("settings.hoverTipDelay")}
            min={0}
            max={MAX_HOVER_TIP_DELAY_MS}
            step={50}
            value={hoverTipDelayMs}
            formatValue={(ms) => (ms === 0 ? t("settings.hoverTipDelay.instant") : t("settings.hoverTipDelay.ms", { ms }))}
            minLabel={t("settings.hoverTipDelay.instant")}
            maxLabel={t("settings.hoverTipDelay.ms", { ms: MAX_HOVER_TIP_DELAY_MS })}
            aria-describedby={hoverDelayDescId}
            onChange={setHoverTipDelayMs}
            tone="sky"
          />
          <p id={hoverDelayDescId} className="text-[12px] leading-snug text-ink-muted">
            {t("settings.hoverTipDelay.description")}
          </p>
        </div>
        <GuildSelect
          label={t("settings.language")}
          value={locale}
          options={localeOptions}
          onChange={selectLocale}
          className="max-w-xs"
        />
      </SettingsSection>
      <SettingsSection title={t("settings.sound")} description={t("settings.audio.description")} icon={<Bell size={16} />}>
        <GuildToggle
          tone="mint"
          checked={!chimes.muted}
          onChange={(on) => changeChimes({ muted: !on })}
          label={chimes.muted ? t("settings.audio.muted") : t("settings.audio.on")}
        />
        <GuildSlider
          label={t("settings.audio.volume")}
          min={0}
          max={100}
          step={5}
          value={Math.round(chimes.volume * 100)}
          formatValue={(normalized) => t("common.percent", { value: normalized })}
          disabled={chimes.muted}
          onChange={(value) => changeChimes({ volume: value / 100 })}
          tone="mint"
        />
        <GuildButton
          size="sm"
          variant="mint"
          leadingIcon={chimes.muted ? <VolumeX /> : <Volume2 />}
          disabled={chimes.muted}
          onClick={() => playChime("reward")}
          className="self-start"
        >
          {t("settings.audio.test")}
        </GuildButton>
      </SettingsSection>
    </div>
  );
}

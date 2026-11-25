/** Lighting mood cards, Reduce Motion, language, and the Web-Audio chimes (mute, volume, test). */
import { Bell, Languages, Palette, Volume2, VolumeX } from "lucide-react";
import type { CSSProperties, ReactElement } from "react";
import { useId, useState } from "react";

import { useReducedMotion } from "../../hooks";
import type { Locale } from "../../i18n";
import { SUPPORTED_LOCALES, useI18n } from "../../i18n";
import { configureChimes, getChimeConfig, playChime } from "../../services";
import { useGuildStore, useUiStore } from "../../stores";
import type { LightingMood } from "../../ui";
import { GuildButton, GuildSlider, GuildToggle, LIGHTING_MOODS, cx } from "../../ui";
import { SettingsSection } from "./SettingsSection";

const MOOD_PREVIEW: Readonly<Record<LightingMood, CSSProperties>> = {
  morning: { background: "linear-gradient(160deg, var(--color-sky-hi), var(--color-parchment-elevated) 70%)" },
  afternoon: { background: "linear-gradient(160deg, var(--color-amber-hi), var(--color-gold) 75%)" },
  "lantern-evening": { background: "linear-gradient(160deg, var(--color-dusk), var(--color-lavender-deep) 80%)" },
};

const MOOD_GLYPH: Readonly<Record<LightingMood, string>> = { morning: "☀", afternoon: "☕", "lantern-evening": "🏮" };

export function AppearanceAudioTab(): ReactElement {
  const { t, locale, setLocale } = useI18n();
  const languageLabelId = useId();
  const reducedMotion = useReducedMotion();
  const lightingMood = useUiStore((state) => state.lightingMood);
  const reduceOverride = useUiStore((state) => state.reduceMotionOverride);
  const setLightingMood = useUiStore((state) => state.setLightingMood);
  const setReduceMotionOverride = useUiStore((state) => state.setReduceMotionOverride);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const [chimes, setChimes] = useState(getChimeConfig);

  const setReduceMotion = (reduce: boolean | null): void => {
    setReduceMotionOverride(reduce);
    void updateSettings({ reduceMotion: reduce ?? false });
  };

  const changeLocale = (next: Locale): void => {
    setLocale(next);
    void updateSettings({ locale: next });
  };

  const changeChimes = (patch: Parameters<typeof configureChimes>[0]): void => setChimes(configureChimes(patch));

  return (
    <div className="flex flex-col gap-3">
      <SettingsSection title={t("settings.lightingMood")} description={t("settings.lightingMood.description")} icon={<Palette size={16} />}>
        <div role="radiogroup" aria-label={t("settings.lightingMood")} className="grid gap-2 sm:grid-cols-3">
          {LIGHTING_MOODS.map((mood) => {
            const selected = mood === lightingMood;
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
                <span aria-hidden="true" className="grid h-16 place-items-center text-[26px]" style={MOOD_PREVIEW[mood]}>
                  {MOOD_GLYPH[mood]}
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
        <div className="flex flex-col gap-1.5">
          <span id={languageLabelId} className="pcr-display text-[13.5px] text-ink">{t("settings.language")}</span>
          <div role="radiogroup" aria-labelledby={languageLabelId} className="grid grid-cols-2 gap-2">
            {SUPPORTED_LOCALES.map((candidate) => (
              <button
                key={candidate}
                type="button"
                role="radio"
                aria-checked={candidate === locale}
                lang={candidate}
                onClick={() => changeLocale(candidate)}
                className={cx(
                  "rounded-2xl border-2 px-3 py-2 text-[14px] font-extrabold",
                  candidate === locale ? "border-sky bg-sky/12 text-ink" : "border-gold/40 bg-parchment-elevated text-ink-soft hover:bg-vellum",
                )}
              >
                {t(`settings.language.${candidate}`)}
              </button>
            ))}
          </div>
        </div>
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
          valueText={t("common.percent", { value: Math.round(chimes.volume * 100) })}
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

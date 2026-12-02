/**
 * Guild theme & scene switcher, lighting mood cards, Reduce Motion, language, the Web-Audio chimes
 * (mute, volume, test) and, in dev builds only, the campus developer toggles.
 */
import type { LucideIcon } from "lucide-react";
import { Bell, Building2, Castle, Coffee, Cpu, Flame, FlaskConical, Gauge, Languages, Layers, Leaf, Map, Palette, Sparkles, Sun, Volume2, VolumeX } from "lucide-react";
import type { CSSProperties, KeyboardEvent, ReactElement } from "react";
import { useId, useMemo, useRef, useState } from "react";

import { MAX_HOVER_TIP_DELAY_MS } from "../../campus/hoverTiming";
import { useReducedMotion } from "../../hooks";
import { LOCALE_REGISTRY, useI18n } from "../../i18n";
import { configureChimes, getChimeConfig, playChime } from "../../services";
import { configureAmbient, getAmbientConfig, syncAmbientScene } from "../../services/ambientAudio";
import { selectLocale, useGuildStore, useUiStore } from "../../stores";
import type { GraphicsQuality, GuildTheme, LightingMood } from "../../ui";
import { GRAPHICS_QUALITIES, GUILD_THEMES, GuildButton, GuildSelect, GuildSlider, GuildToggle, LIGHTING_MOODS, cx } from "../../ui";
import { SettingsSection } from "./SettingsSection";

interface ThemePreviewSpec {
  bg: CSSProperties;
  icon: LucideIcon;
  badgeStyle: CSSProperties;
  swatches: readonly [string, string, string];
}

const THEME_PREVIEW: Readonly<Record<GuildTheme, ThemePreviewSpec>> = {
  modern: {
    bg: { background: "linear-gradient(150deg, #ffffff 0%, #eaf2ff 55%, #cfe2ff 100%)" },
    icon: Building2,
    badgeStyle: { background: "#1e2e49", color: "#60b8ff", border: "1.5px solid #2388ff" },
    swatches: ["#ffffff", "#2388ff", "#243249"],
  },
  fantasy: {
    bg: { background: "linear-gradient(150deg, #fff9ee 0%, #f5e6c8 55%, #e2b76b 100%)" },
    icon: Castle,
    badgeStyle: { background: "#fff9ee", color: "#8b5e3c", border: "1.5px solid #c99342" },
    swatches: ["#fff4de", "#c99342", "#8b5e3c"],
  },
  cyberpunk: {
    bg: { background: "linear-gradient(150deg, #0b0f20 0%, #161d3a 58%, #28143e 100%)" },
    icon: Cpu,
    badgeStyle: { background: "#0e152e", color: "#5cf2ff", border: "1.5px solid #00d8f5", boxShadow: "0 0 12px rgba(0, 216, 245, 0.35)" },
    swatches: ["#0b0f20", "#00d8f5", "#ff2a85"],
  },
};

const MOOD_PREVIEW: Readonly<Record<LightingMood, { bg: CSSProperties; icon: LucideIcon; badgeStyle: CSSProperties }>> = {
  morning: {
    bg: { background: "linear-gradient(160deg, #7ec4fa 0%, #eaf5ff 75%)" },
    icon: Sun,
    badgeStyle: { background: "rgba(255, 255, 255, 0.88)", color: "#b86b04", border: "1.5px solid rgba(201, 147, 66, 0.55)" },
  },
  afternoon: {
    bg: { background: "linear-gradient(160deg, #ffd066 0%, #d4963f 78%)" },
    icon: Coffee,
    badgeStyle: { background: "rgba(255, 249, 238, 0.9)", color: "#6b4428", border: "1.5px solid rgba(139, 94, 60, 0.45)" },
  },
  "lantern-evening": {
    bg: { background: "linear-gradient(160deg, #1b1730 0%, #5842a8 82%)" },
    icon: Flame,
    badgeStyle: { background: "rgba(24, 18, 42, 0.72)", color: "#ffd066", border: "1.5px solid rgba(255, 208, 102, 0.55)" },
  },
};

const GRAPHICS_ICON: Readonly<Record<GraphicsQuality, LucideIcon>> = {
  high: Sparkles,
  balanced: Gauge,
  eco: Leaf,
};

export function AppearanceAudioTab(): ReactElement {
  const { t, locale } = useI18n();
  const hoverDelayDescId = useId();
  const reducedMotion = useReducedMotion();
  const guildTheme = useUiStore((state) => state.guildTheme);
  const lightingMood = useUiStore((state) => state.lightingMood);
  const reduceOverride = useUiStore((state) => state.reduceMotionOverride);
  const graphicsQuality = useUiStore((state) => state.graphicsQuality);
  const enterToSend = useUiStore((state) => state.enterToSend);
  const idleWanderingEnabled = useUiStore((state) => state.idleWanderingEnabled);
  const showSpeechBubbles = useUiStore((state) => state.showSpeechBubbles);
  const showNameplates = useUiStore((state) => state.showNameplates);
  const showMinimap = useUiStore((state) => state.showMinimap);
  const hoverTipDelayMs = useUiStore((state) => state.hoverTipDelayMs);
  const setGuildTheme = useUiStore((state) => state.setGuildTheme);
  const setLightingMood = useUiStore((state) => state.setLightingMood);
  const setReduceMotionOverride = useUiStore((state) => state.setReduceMotionOverride);
  const setGraphicsQuality = useUiStore((state) => state.setGraphicsQuality);
  const setEnterToSend = useUiStore((state) => state.setEnterToSend);
  const setIdleWanderingEnabled = useUiStore((state) => state.setIdleWanderingEnabled);
  const setShowSpeechBubbles = useUiStore((state) => state.setShowSpeechBubbles);
  const setShowNameplates = useUiStore((state) => state.setShowNameplates);
  const setShowMinimap = useUiStore((state) => state.setShowMinimap);
  const setHoverTipDelayMs = useUiStore((state) => state.setHoverTipDelayMs);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const [chimes, setChimes] = useState(getChimeConfig);
  const [ambient, setAmbient] = useState(getAmbientConfig);
  const themeRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const moodRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const qualityRefs = useRef<Array<HTMLButtonElement | null>>([]);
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

  const changeAmbient = (patch: Parameters<typeof configureAmbient>[0]): void => {
    syncAmbientScene(guildTheme, lightingMood);
    setAmbient(configureAmbient(patch));
  };

  const onThemeKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % GUILD_THEMES.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + GUILD_THEMES.length) % GUILD_THEMES.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = GUILD_THEMES.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTheme = GUILD_THEMES[nextIndex];
    if (!nextTheme) return;
    setGuildTheme(nextTheme);
    themeRefs.current[nextIndex]?.focus();
  };

  const onMoodKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % LIGHTING_MOODS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + LIGHTING_MOODS.length) % LIGHTING_MOODS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = LIGHTING_MOODS.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextMood = LIGHTING_MOODS[nextIndex];
    if (!nextMood) return;
    setLightingMood(nextMood);
    moodRefs.current[nextIndex]?.focus();
  };

  const onQualityKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % GRAPHICS_QUALITIES.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + GRAPHICS_QUALITIES.length) % GRAPHICS_QUALITIES.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = GRAPHICS_QUALITIES.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextQuality = GRAPHICS_QUALITIES[nextIndex];
    if (!nextQuality) return;
    setGraphicsQuality(nextQuality);
    qualityRefs.current[nextIndex]?.focus();
  };

  return (
    <div className="flex flex-col gap-3">
      <SettingsSection title={t("settings.theme")} icon={<Layers size={16} />}>
        <div role="radiogroup" aria-label={t("settings.theme")} className="grid gap-2 sm:grid-cols-3">
          {GUILD_THEMES.map((theme, index) => {
            const selected = theme === guildTheme;
            const preview = THEME_PREVIEW[theme];
            const ThemeIcon = preview.icon;
            return (
              <button
                key={theme}
                ref={(el) => {
                  themeRefs.current[index] = el;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setGuildTheme(theme)}
                onKeyDown={(event) => onThemeKeyDown(event, index)}
                className={cx(
                  "flex flex-col overflow-hidden rounded-2xl border-[3px] bg-parchment-elevated text-left transition-transform",
                  selected ? "scale-[1.02] border-sky shadow-md" : "border-gold/40 hover:-translate-y-0.5",
                )}
              >
                <span aria-hidden="true" className="relative grid h-16 place-items-center" style={preview.bg}>
                  <span className="grid size-10 place-items-center rounded-full shadow-sm" style={preview.badgeStyle}>
                    <ThemeIcon size={20} strokeWidth={2.3} />
                  </span>
                  <span className="absolute right-2 bottom-1.5 flex items-center gap-1">
                    {preview.swatches.map((hex) => (
                      <span
                        key={hex}
                        className="size-2.5 rounded-full border border-white/70 shadow-xs"
                        style={{ backgroundColor: hex }}
                      />
                    ))}
                  </span>
                </span>
                <span className="flex flex-col gap-0.5 px-2.5 py-2">
                  <span className="pcr-display text-[13.5px] text-ink">{t(`settings.theme.${theme}`)}</span>
                  <span className="text-[11.5px] leading-snug text-ink-muted">{t(`settings.theme.${theme}.description`)}</span>
                </span>
              </button>
            );
          })}
        </div>
      </SettingsSection>
      <SettingsSection title={t("settings.lightingMood")} icon={<Palette size={16} />}>
        <div role="radiogroup" aria-label={t("settings.lightingMood")} className="grid gap-2 sm:grid-cols-3">
          {LIGHTING_MOODS.map((mood, index) => {
            const selected = mood === lightingMood;
            const preview = MOOD_PREVIEW[mood];
            const MoodIcon = preview.icon;
            return (
              <button
                key={mood}
                ref={(el) => {
                  moodRefs.current[index] = el;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setLightingMood(mood)}
                onKeyDown={(event) => onMoodKeyDown(event, index)}
                className={cx(
                  "flex flex-col overflow-hidden rounded-2xl border-[3px] bg-parchment-elevated text-left transition-transform",
                  selected ? "scale-[1.02] border-sky shadow-md" : "border-gold/40 hover:-translate-y-0.5",
                )}
              >
                <span aria-hidden="true" className="grid h-16 place-items-center" style={preview.bg}>
                  <span className="grid size-10 place-items-center rounded-full shadow-sm" style={preview.badgeStyle}>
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
      <SettingsSection title={t("settings.graphicsQuality")} description={t("settings.graphicsQuality.description")} icon={<Gauge size={16} />}>
        <div role="radiogroup" aria-label={t("settings.graphicsQuality")} className="grid gap-2 sm:grid-cols-3">
          {GRAPHICS_QUALITIES.map((quality, index) => {
            const selected = quality === graphicsQuality;
            const QualityIcon = GRAPHICS_ICON[quality];
            return (
              <button
                key={quality}
                ref={(el) => {
                  qualityRefs.current[index] = el;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setGraphicsQuality(quality)}
                onKeyDown={(event) => onQualityKeyDown(event, index)}
                className={cx(
                  "flex flex-col gap-1.5 rounded-2xl border-[2.5px] bg-parchment-elevated px-3 py-2.5 text-left transition-transform",
                  selected ? "scale-[1.01] border-sky shadow-sm" : "border-gold/40 hover:-translate-y-0.5",
                )}
              >
                <span className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={cx(
                      "grid size-7 flex-none place-items-center rounded-full",
                      selected ? "bg-sky/18 text-sky" : "bg-vellum text-ink-soft",
                    )}
                  >
                    <QualityIcon size={15} strokeWidth={2.3} />
                  </span>
                  <span className="pcr-display text-[13.5px] text-ink">{t(`settings.graphicsQuality.${quality}`)}</span>
                </span>
                <span className="text-[11.5px] leading-snug text-ink-muted">{t(`settings.graphicsQuality.${quality}.description`)}</span>
              </button>
            );
          })}
        </div>
      </SettingsSection>
      <SettingsSection title={t("settings.section.campusHud")} icon={<Map size={16} />}>
        <GuildToggle tone="sky" checked={idleWanderingEnabled} onChange={setIdleWanderingEnabled} label={t("settings.idleWandering")} />
        <GuildToggle tone="sky" checked={showSpeechBubbles} onChange={setShowSpeechBubbles} label={t("settings.speechBubbles")} />
        <GuildSelect
          label={t("settings.nameplates")}
          value={showNameplates}
          options={[
            { value: "always", label: t("settings.nameplates.always") },
            { value: "hover", label: t("settings.nameplates.hover") },
          ]}
          onChange={setShowNameplates}
          className="max-w-xs"
        />
        <GuildToggle tone="sky" checked={showMinimap} onChange={setShowMinimap} label={t("settings.minimap")} />
      </SettingsSection>
      <SettingsSection title={t("settings.section.accessibility")} icon={<Languages size={16} />}>
        <GuildToggle
          tone="sky"
          checked={enterToSend}
          onChange={setEnterToSend}
          label={t("settings.enterToSend")}
          description={t("settings.enterToSend.description")}
        />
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
      <SettingsSection title={t("settings.sound")} icon={<Bell size={16} />}>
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
        <div className="flex flex-col gap-3 border-t border-gold/25 pt-3">
          <GuildToggle
            tone="sky"
            checked={ambient.enabled}
            onChange={(enabled) => changeAmbient({ enabled })}
            label={t("settings.audio.ambient")}
            description={t("settings.audio.ambient.description", {
              scene: t(`settings.audio.ambient.scene.${guildTheme}`),
            })}
          />
          <GuildSlider
            label={t("settings.audio.ambient.volume")}
            min={0}
            max={100}
            step={5}
            value={Math.round(ambient.volume * 100)}
            formatValue={(normalized) => t("common.percent", { value: normalized })}
            disabled={!ambient.enabled}
            onChange={(value) => changeAmbient({ volume: value / 100 })}
            tone="sky"
          />
        </div>
      </SettingsSection>
      {import.meta.env.DEV ? <DeveloperSection /> : null}
    </div>
  );
}

/** Dev-build-only campus switches (compiled out of production bundles via `import.meta.env.DEV`). */
function DeveloperSection(): ReactElement {
  const { t } = useI18n();
  const devWalkOnDrop = useUiStore((state) => state.devWalkOnDrop);
  const setDevWalkOnDrop = useUiStore((state) => state.setDevWalkOnDrop);
  return (
    <SettingsSection title={t("settings.section.developer")} description={t("settings.dev.badge")} icon={<FlaskConical size={16} />}>
      <GuildToggle
        tone="lavender"
        checked={devWalkOnDrop}
        onChange={setDevWalkOnDrop}
        label={t("settings.dev.walkOnDrop")}
        description={t("settings.dev.walkOnDrop.description")}
      />
    </SettingsSection>
  );
}

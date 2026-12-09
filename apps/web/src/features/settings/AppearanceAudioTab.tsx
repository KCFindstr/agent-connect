/**
 * Guild theme & scene switcher, lighting mood cards, Reduce Motion, language, the Web-Audio chimes
 * (mute, volume, test) and, in dev builds only, the campus developer toggles.
 */
import type { LucideIcon } from "lucide-react";
import { Bell, FlaskConical, Gauge, Languages, Layers, Leaf, Map, Palette, Sparkles, Volume2, VolumeX } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useId, useMemo, useRef, useState } from "react";

import { MAX_HOVER_TIP_DELAY_MS } from "../../campus/hoverTiming";
import { useReducedMotion } from "../../hooks";
import { LOCALE_REGISTRY, useI18n } from "../../i18n";
import { configureChimes, getChimeConfig, playChime } from "../../services";
import { configureAmbient, getAmbientConfig, syncAmbientScene } from "../../services/ambientAudio";
import { INTERFACE_SCALES, selectLocale, useGuildStore, useUiStore } from "../../stores";
import { INSPECTOR_TABS } from "../../stores/uiStore";
import type { GraphicsQuality } from "../../ui";
import { GRAPHICS_QUALITIES, GuildButton, GuildSelect, GuildSlider, GuildToggle, cx } from "../../ui";
import { INSPECTOR_NAVIGATION } from "../inspector/inspectorNavigation";
import { LightingChoices, ThemeChoices } from "./AppearanceChoices";
import { NotificationsSection } from "./NotificationsSection";
import { SettingsSection } from "./SettingsSection";
import { SoundChoicesList } from "./SoundChoicesList";
import { WindowSection } from "./WindowSection";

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
  const defaultCharacterClickTab = useUiStore((state) => state.defaultCharacterClickTab);
  const setDefaultCharacterClickTab = useUiStore((state) => state.setDefaultCharacterClickTab);
  const hoverTipDelayMs = useUiStore((state) => state.hoverTipDelayMs);
  const setReduceMotionOverride = useUiStore((state) => state.setReduceMotionOverride);
  const setGraphicsQuality = useUiStore((state) => state.setGraphicsQuality);
  const setEnterToSend = useUiStore((state) => state.setEnterToSend);
  const setIdleWanderingEnabled = useUiStore((state) => state.setIdleWanderingEnabled);
  const setShowSpeechBubbles = useUiStore((state) => state.setShowSpeechBubbles);
  const setShowNameplates = useUiStore((state) => state.setShowNameplates);
  const setHoverTipDelayMs = useUiStore((state) => state.setHoverTipDelayMs);
  const interfaceScale = useUiStore((state) => state.interfaceScale);
  const setInterfaceScale = useUiStore((state) => state.setInterfaceScale);
  const canScale = useGuildStore((state) => state.capabilities.interfaceScale);
  const settings = useGuildStore((state) => state.settings);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const stayAwakeValue = settings?.stayAwakeMinutes === null ? "always" : String(settings?.stayAwakeMinutes ?? 15);
  const [chimes, setChimes] = useState(getChimeConfig);
  const [ambient, setAmbient] = useState(getAmbientConfig);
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
        <ThemeChoices />
      </SettingsSection>
      <SettingsSection title={t("settings.lightingMood")} icon={<Palette size={16} />}>
        <LightingChoices />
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
                      selected ? "bg-sky/18 text-sky-deep" : "bg-vellum text-ink-soft",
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
        <div className="grid max-w-xl grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
          <GuildSelect
            label={t("settings.nameplates")}
            value={showNameplates}
            options={[
              { value: "always", label: t("settings.nameplates.always") },
              { value: "hover", label: t("settings.nameplates.hover") },
            ]}
            onChange={setShowNameplates}
            className="min-w-0"
          />
          <GuildSelect
            label={t("settings.defaultCharacterClickTab")}
            value={defaultCharacterClickTab}
            options={INSPECTOR_TABS.map((tab) => ({ value: tab, label: t(INSPECTOR_NAVIGATION[tab].label) }))}
            onChange={setDefaultCharacterClickTab}
            className="min-w-0"
          />
          <GuildSelect
            label={t("settings.stayAwakeAfterWork")}
            description={t("settings.stayAwakeAfterWork.description")}
            value={stayAwakeValue}
            disabled={!settings}
            options={[
              { value: "0", label: t("settings.stayAwakeAfterWork.immediate") },
              { value: "5", label: t("settings.stayAwakeAfterWork.minutes", { count: 5 }) },
              { value: "15", label: t("settings.stayAwakeAfterWork.minutes", { count: 15 }) },
              { value: "30", label: t("settings.stayAwakeAfterWork.minutes", { count: 30 }) },
              { value: "60", label: t("settings.stayAwakeAfterWork.hour") },
              { value: "always", label: t("settings.stayAwakeAfterWork.always") },
            ]}
            onChange={(value) => {
              const next = value === "always" ? null : Number.parseInt(value, 10);
              void updateSettings({ stayAwakeMinutes: next });
            }}
            className="min-w-0 sm:col-span-2"
          />
        </div>
      </SettingsSection>
      <WindowSection />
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
        {canScale ? (
          <GuildSelect
            label={t("settings.interfaceScale")}
            description={t("settings.interfaceScale.description")}
            value={String(interfaceScale)}
            options={[...new Set([...INTERFACE_SCALES, interfaceScale])].sort((a, b) => a - b).map((percent) => ({ value: String(percent), label: t("common.percent", { value: percent }) }))}
            onChange={(value) => setInterfaceScale(Number(value))}
            className="max-w-xs"
          />
        ) : null}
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
        <div className="flex flex-col gap-2 border-t border-gold/25 pt-3">
          <p className="pcr-display text-[13.5px] text-ink">{t("settings.sounds.title")}</p>
          <SoundChoicesList disabled={chimes.muted} />
        </div>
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
      <NotificationsSection />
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

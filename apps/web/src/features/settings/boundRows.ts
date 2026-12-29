/**
 * Settings that existed before the daemon described its own: each keeps its store and its wording, and
 * is shown by the same row and controls as the rest.
 */
import type { ApprovalMode, AutonomyMode, CollaborationMode, GuildSettings, HarnessKind, PromptPredictionCapability, SettingSpec, SettingValue } from "@acr/shared-types";
import { useEffect, useState } from "react";

import { MAX_HOVER_TIP_DELAY_MS } from "../../campus/hoverTiming";
import type { TranslateFn, TranslationKey } from "../../i18n";
import { LOCALE_REGISTRY, useI18n } from "../../i18n";
import { configureChimes, getChimeConfig } from "../../services";
import type { TransportCapabilities } from "../../services";
import { configureAmbient, getAmbientConfig, syncAmbientScene } from "../../services/ambientAudio";
import { DEFAULT_HOVER_TIP_DELAY_MS, DEV_TOGGLES_ENABLED, INTERFACE_SCALES, selectLocale, useGuildStore, useUiStore, useUpdateStore } from "../../stores";
import type { UiStore } from "../../stores";
import { isReplyAlertOn, setReplyAlertOn } from "../../stores/noticeChoices";
import { INSPECTOR_TABS } from "../../stores/uiStore";
import { CHECK_INTERVAL_OPTIONS, DEFAULT_CHECK_INTERVAL_HOURS, parseCheckIntervalHours } from "../../stores/updateStore";
import type { GraphicsQuality } from "../../ui";
import { DEFAULT_GRAPHICS_QUALITY, GRAPHICS_QUALITIES } from "../../ui";
import { AUTONOMY_CHOICES } from "../agents/agentDraft";
import { INSPECTOR_NAVIGATION } from "../inspector/inspectorNavigation";
import { COLLABORATION_MODES } from "../shared/podIdentityPalette";
import { useWindowFullscreenStore } from "./windowFullscreen";

/** What decides whether a row is shown on this device. */
export interface RowContext {
  capabilities: TransportCapabilities;
  specs: readonly SettingSpec[];
  predictions: readonly PromptPredictionCapability[];
  /** The CLI whose page the row is on. */
  harness: HarnessKind | null;
}

export interface BoundValue {
  value: SettingValue;
  set: (value: SettingValue) => void;
  disabled?: boolean;
  /** Offered when the list depends on what is set. */
  choices?: readonly string[];
}

export interface BoundRow {
  spec: SettingSpec;
  label: TranslationKey;
  hint?: TranslationKey;
  /** What each choice does, for its card. */
  choiceHint?: (choice: string) => TranslationKey;
  choiceLabel?: (t: TranslateFn, choice: string, locale: string) => string;
  shown?: (context: RowContext) => boolean;
  /** There is no default to go back to. */
  keepsOwn?: boolean;
  useValue: () => BoundValue;
}

const spec = (key: string, rest: Omit<SettingSpec, "key" | "harness" | "applies">): SettingSpec => ({ key, harness: null, applies: "now", ...rest });
const onOff = (key: string, value: boolean): SettingSpec => spec(key, { kind: "switch", default: value });
const oneOf = (key: string, value: string, choices: readonly string[]): SettingSpec => spec(key, { kind: "choice", default: value, choices: [...choices] });

/** A field of the Guild settings, saved with the rest of them. */
function useGuildField(read: (settings: GuildSettings) => SettingValue, write: (value: SettingValue) => Partial<GuildSettings>, fallback: SettingValue): BoundValue {
  const settings = useGuildStore((state) => state.settings);
  const canEdit = useGuildStore((state) => state.capabilities.settingsEdit);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  return { value: settings === null ? fallback : read(settings), disabled: settings === null || !canEdit, set: (value) => void updateSettings(write(value)) };
}

function useUiValue<K extends keyof UiStore>(key: K, set: (ui: UiStore, value: SettingValue) => void): BoundValue {
  const value = useUiStore((state) => state[key]);
  return { value: value as SettingValue, set: (next) => set(useUiStore.getState(), next) };
}

/** Chimes and ambience keep their own files outside React, so the row reads them back after each change. */
function useAudioValue<T>(read: () => T, pick: (config: T) => SettingValue, write: (value: SettingValue) => T, disabled?: (config: T) => boolean): BoundValue {
  const [config, setConfig] = useState(read);
  useEffect(() => {
    // Another row can change the same config, such as mute and volume.
    const refresh = (): void => setConfig(read());
    window.addEventListener(AUDIO_CHANGED, refresh);
    return () => window.removeEventListener(AUDIO_CHANGED, refresh);
  }, [read]);
  return {
    value: pick(config),
    disabled: disabled?.(config),
    set: (value) => {
      setConfig(write(value));
      window.dispatchEvent(new Event(AUDIO_CHANGED));
    },
  };
}
const AUDIO_CHANGED = "acr:audio-config";

/** The chime settings, following changes made by other rows. */
export function useChimeConfig(): ReturnType<typeof getChimeConfig> {
  const [config, setConfig] = useState(getChimeConfig);
  useEffect(() => {
    const refresh = (): void => setConfig(getChimeConfig());
    window.addEventListener(AUDIO_CHANGED, refresh);
    return () => window.removeEventListener(AUDIO_CHANGED, refresh);
  }, []);
  return config;
}

function writeAmbient(patch: Parameters<typeof configureAmbient>[0]): ReturnType<typeof getAmbientConfig> {
  const { guildTheme, lightingMood } = useUiStore.getState();
  syncAmbientScene(guildTheme, lightingMood);
  return configureAmbient(patch);
}

const STAY_AWAKE = ["0", "5", "15", "30", "60", "always"] as const;
const ACTIVITY_CHOICES = [1_000, 5_000, 20_000, 100_000, 500_000] as const;
const USAGE_CHOICES = [0, 30, 90, 180, 365, 730] as const;

/** The offered numbers, plus the one in force when it is not among them. */
function withCurrent(choices: readonly number[], current: number): string[] {
  return (choices.includes(current) ? [...choices] : [...choices, current].sort((a, b) => a - b)).map(String);
}

export const BOUND_ROWS: Readonly<Record<string, BoundRow>> = {
  "guild.approvalMode": {
    // Full Control stays with each agent's own controls, behind its warning.
    spec: oneOf("guild.approvalMode", "manual", ["manual", "auto_workspace", "smart"]),
    label: "approvalMode.label",
    choiceLabel: (t, choice) => t(`approvalMode.${choice as ApprovalMode}`),
    useValue: () => useGuildField((settings) => settings.defaultApprovalMode, (value) => ({ defaultApprovalMode: value as ApprovalMode }), "manual"),
  },
  "guild.autonomyMode": {
    spec: oneOf("guild.autonomyMode", "living", AUTONOMY_CHOICES),
    label: "autonomyMode.label",
    choiceHint: (choice) => `autonomyMode.${choice as AutonomyMode}.description`,
    choiceLabel: (t, choice) => t(`autonomyMode.${choice as AutonomyMode}`),
    useValue: () => useGuildField((settings) => settings.defaultAutonomyMode, (value) => ({ defaultAutonomyMode: value as AutonomyMode }), "living"),
  },
  "guild.collaborationMode": {
    spec: oneOf("guild.collaborationMode", "guild_swarm", COLLABORATION_MODES),
    label: "collaborationMode.label",
    choiceHint: (choice) => `collaborationMode.${choice as CollaborationMode}.description`,
    choiceLabel: (t, choice) => t(`collaborationMode.${choice as CollaborationMode}`),
    useValue: () => useGuildField((settings) => settings.defaultCollaborationMode, (value) => ({ defaultCollaborationMode: value as CollaborationMode }), "guild_swarm"),
  },
  "guild.wakeDebounce": {
    spec: spec("guild.wakeDebounce", { kind: "number", default: 5, min: 0, max: 120, step: 5 }),
    label: "settings.swarm.debounce",
    hint: "settings.swarm.debounce.description",
    useValue: () => useGuildField((settings) => settings.wakeDebounceSeconds, (value) => ({ wakeDebounceSeconds: Number(value) }), 5),
  },
  "guild.scopeAgents": {
    spec: onOff("guild.scopeAgents", true),
    label: "settings.swarm.scope.on",
    hint: "settings.swarm.scope.description",
    useValue: () => useGuildField((settings) => settings.scopeAgentsToProjects, (value) => ({ scopeAgentsToProjects: value === true }), true),
  },
  "guild.worldLook": {
    spec: onOff("guild.worldLook", false),
    label: "settings.worldLook",
    hint: "settings.worldLook.description",
    useValue: () => useGuildField((settings) => settings.allowWorldLookScreenshots, (value) => ({ allowWorldLookScreenshots: value === true }), false),
  },
  "guild.stayAwake": {
    spec: oneOf("guild.stayAwake", "15", STAY_AWAKE),
    label: "settings.stayAwakeAfterWork",
    choiceLabel: (t, choice) =>
      choice === "0"
        ? t("settings.stayAwakeAfterWork.immediate")
        : choice === "60"
          ? t("settings.stayAwakeAfterWork.hour")
          : choice === "always"
            ? t("settings.stayAwakeAfterWork.always")
            : t("settings.stayAwakeAfterWork.minutes", { count: Number(choice) }),
    useValue: () =>
      useGuildField(
        (settings) => (settings.stayAwakeMinutes === null ? "always" : String(settings.stayAwakeMinutes ?? 15)),
        (value) => ({ stayAwakeMinutes: value === "always" ? null : Number(value) }),
        "15",
      ),
  },
  "guild.keepAwake": {
    spec: onOff("guild.keepAwake", false),
    label: "settings.pc.keepAwake",
    hint: "settings.pc.keepAwake.description",
    shown: ({ capabilities }) => capabilities.keepAwake,
    useValue: () => useGuildField((settings) => settings.keepAwakeOnAc, (value) => ({ keepAwakeOnAc: value === true }), false),
  },
  "guild.activityRetention": {
    spec: oneOf("guild.activityRetention", "20000", ACTIVITY_CHOICES.map(String)),
    label: "data.keep.activity",
    choiceLabel: (t, choice, locale) => t("data.keep.entries", { count: new Intl.NumberFormat(locale).format(Number(choice)) }),
    useValue: () => {
      const field = useGuildField((settings) => String(settings.activityRetention), (value) => ({ activityRetention: Number(value) }), "20000");
      return { ...field, choices: withCurrent(ACTIVITY_CHOICES, Number(field.value)) };
    },
  },
  "guild.usageRetention": {
    spec: oneOf("guild.usageRetention", "0", USAGE_CHOICES.map(String)),
    label: "data.keep.usage",
    choiceLabel: (t, choice) => (choice === "0" ? t("data.keep.forever") : t("data.keep.days", { count: Number(choice) })),
    useValue: () => {
      const field = useGuildField((settings) => String(settings.usageRetentionDays), (value) => ({ usageRetentionDays: Number(value) }), "0");
      return { ...field, choices: withCurrent(USAGE_CHOICES, Number(field.value)) };
    },
  },
  "ui.scale": {
    spec: oneOf("ui.scale", "100", INTERFACE_SCALES.map(String)),
    label: "settings.interfaceScale",
    shown: ({ capabilities }) => capabilities.interfaceScale,
    choiceLabel: (t, choice) => t("common.percent", { value: Number(choice) }),
    useValue: () => {
      const percent = useUiStore((state) => state.interfaceScale);
      return { value: String(percent), set: (value) => useUiStore.getState().setInterfaceScale(Number(value)), choices: withCurrent(INTERFACE_SCALES, percent) };
    },
  },
  "ui.reduceMotion": {
    spec: oneOf("ui.reduceMotion", "system", ["system", "on", "off"]),
    label: "settings.reduceMotion",
    hint: "settings.reduceMotion.description",
    useValue: () => {
      const override = useUiStore((state) => state.reduceMotionOverride);
      const updateSettings = useGuildStore((state) => state.updateSettings);
      return {
        value: override === null ? "system" : override ? "on" : "off",
        set: (value) => {
          const reduce = value === "system" ? null : value === "on";
          useUiStore.getState().setReduceMotionOverride(reduce);
          void updateSettings({ reduceMotion: reduce ?? false });
        },
      };
    },
  },
  "ui.language": {
    spec: oneOf("ui.language", "en", LOCALE_REGISTRY.map(({ code }) => code)),
    label: "settings.language",
    keepsOwn: true,
    choiceLabel: (_t, choice) => LOCALE_REGISTRY.find(({ code }) => code === choice)?.nativeName ?? choice,
    useValue: () => {
      const { locale } = useI18n();
      return {
        value: locale,
        set: (value) => {
          const next = LOCALE_REGISTRY.find(({ code }) => code === value);
          if (next) selectLocale(next.code);
        },
      };
    },
  },
  "ui.graphics": {
    spec: oneOf("ui.graphics", DEFAULT_GRAPHICS_QUALITY, GRAPHICS_QUALITIES),
    label: "settings.graphicsQuality",
    choiceHint: (choice) => `settings.graphicsQuality.${choice as GraphicsQuality}.description`,
    choiceLabel: (t, choice) => {
      const quality = GRAPHICS_QUALITIES.find((known) => known === choice);
      return quality === undefined ? choice : t(`settings.graphicsQuality.${quality}`);
    },
    useValue: () =>
      useUiValue("graphicsQuality", (ui, value) => {
        const quality = GRAPHICS_QUALITIES.find((known) => known === value);
        if (quality) ui.setGraphicsQuality(quality);
      }),
  },
  "ui.idleWandering": { spec: onOff("ui.idleWandering", true), label: "settings.idleWandering", useValue: () => useUiValue("idleWanderingEnabled", (ui, value) => ui.setIdleWanderingEnabled(value === true)) },
  "ui.speechBubbles": { spec: onOff("ui.speechBubbles", true), label: "settings.speechBubbles", useValue: () => useUiValue("showSpeechBubbles", (ui, value) => ui.setShowSpeechBubbles(value === true)) },
  "ui.nameplates": {
    spec: oneOf("ui.nameplates", "always", ["always", "hover"]),
    label: "settings.nameplates",
    choiceLabel: (t, choice) => t(choice === "hover" ? "settings.nameplates.hover" : "settings.nameplates.always"),
    useValue: () => useUiValue("showNameplates", (ui, value) => ui.setShowNameplates(value === "hover" ? "hover" : "always")),
  },
  "ui.characterTab": {
    spec: oneOf("ui.characterTab", "chat", INSPECTOR_TABS),
    label: "settings.defaultCharacterClickTab",
    choiceLabel: (t, choice) => {
      const tab = INSPECTOR_TABS.find((known) => known === choice);
      return tab === undefined ? choice : t(INSPECTOR_NAVIGATION[tab].label);
    },
    useValue: () =>
      useUiValue("defaultCharacterClickTab", (ui, value) => {
        const tab = INSPECTOR_TABS.find((known) => known === value);
        if (tab) ui.setDefaultCharacterClickTab(tab);
      }),
  },
  "ui.hoverDelay": {
    spec: spec("ui.hoverDelay", { kind: "number", default: DEFAULT_HOVER_TIP_DELAY_MS, min: 0, max: MAX_HOVER_TIP_DELAY_MS, step: 50 }),
    label: "settings.hoverTipDelay",
    useValue: () => useUiValue("hoverTipDelayMs", (ui, value) => ui.setHoverTipDelayMs(Number(value))),
  },
  "ui.enterToSend": {
    spec: onOff("ui.enterToSend", true),
    label: "settings.enterToSend",
    hint: "settings.enterToSend.description",
    useValue: () => useUiValue("enterToSend", (ui, value) => ui.setEnterToSend(value === true)),
  },
  "ui.fullscreen": {
    spec: onOff("ui.fullscreen", false),
    label: "settings.window.fullscreen",
    shown: ({ capabilities }) => capabilities.windowFullscreen,
    useValue: () => {
      const value = useWindowFullscreenStore((state) => state.fullscreen);
      const disabled = useWindowFullscreenStore((state) => state.pending);
      const refresh = useWindowFullscreenStore((state) => state.refresh);
      const setFullscreen = useWindowFullscreenStore((state) => state.setFullscreen);
      useEffect(() => void refresh(), [refresh]);
      return { value, disabled, set: (next) => void setFullscreen(next === true) };
    },
  },
  "ui.walkOnDrop": {
    spec: onOff("ui.walkOnDrop", false),
    label: "settings.dev.walkOnDrop",
    shown: () => DEV_TOGGLES_ENABLED,
    useValue: () => useUiValue("devWalkOnDrop", (ui, value) => ui.setDevWalkOnDrop(value === true)),
  },
  "sound.on": { spec: onOff("sound.on", false), label: "setting.sound.on", useValue: () => useAudioValue(getChimeConfig, ({ muted }) => !muted, (value) => configureChimes({ muted: value !== true })) },
  "sound.ambient": {
    spec: onOff("sound.ambient", false),
    label: "settings.audio.ambient",
    useValue: () => useAudioValue(getAmbientConfig, ({ enabled }) => enabled, (value) => writeAmbient({ enabled: value === true })),
  },
  "sound.volume": {
    spec: spec("sound.volume", { kind: "number", default: 45, min: 0, max: 100, step: 5 }),
    label: "settings.audio.volume",
    useValue: () => useAudioValue(getChimeConfig, ({ volume }) => Math.round(volume * 100), (value) => configureChimes({ volume: Number(value) / 100 }), ({ muted }) => muted),
  },
  "sound.ambientVolume": {
    spec: spec("sound.ambientVolume", { kind: "number", default: 25, min: 0, max: 100, step: 5 }),
    label: "settings.audio.ambient.volume",
    useValue: () => useAudioValue(getAmbientConfig, ({ volume }) => Math.round(volume * 100), (value) => writeAmbient({ volume: Number(value) / 100 }), ({ enabled }) => !enabled),
  },
  "notice.replyAlerts": {
    spec: onOff("notice.replyAlerts", true),
    label: "settings.notices.reply_alerts",
    useValue: () => {
      const [value, setValue] = useState(isReplyAlertOn);
      return { value, set: (next) => setValue(setReplyAlertOn(next === true)) };
    },
  },
  "update.autoCheck": {
    spec: onOff("update.autoCheck", true),
    label: "about.updates.autoCheck",
    shown: ({ capabilities }) => capabilities.appUpdates,
    useValue: () => ({ value: useUpdateStore((state) => state.autoCheckEnabled), set: (value) => useUpdateStore.getState().setAutoCheckEnabled(value === true) }),
  },
  "update.autoDownload": {
    spec: onOff("update.autoDownload", true),
    label: "about.updates.autoDownload",
    shown: ({ capabilities }) => capabilities.appUpdates,
    useValue: () => ({ value: useUpdateStore((state) => state.autoDownloadEnabled), set: (value) => useUpdateStore.getState().setAutoDownloadEnabled(value === true) }),
  },
  "update.interval": {
    spec: oneOf("update.interval", String(DEFAULT_CHECK_INTERVAL_HOURS), CHECK_INTERVAL_OPTIONS.map(String)),
    label: "about.updates.checkInterval",
    shown: ({ capabilities }) => capabilities.appUpdates,
    choiceLabel: (t, choice) => t(`about.updates.checkInterval.${parseCheckIntervalHours(choice)}`),
    useValue: () => ({
      value: String(useUpdateStore((state) => state.checkIntervalHours)),
      disabled: !useUpdateStore((state) => state.autoCheckEnabled),
      set: (value) => useUpdateStore.getState().setCheckIntervalHours(parseCheckIntervalHours(String(value))),
    }),
  },
};

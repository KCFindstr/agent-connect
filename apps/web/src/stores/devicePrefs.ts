/**
 * Preferences that belong to one screen, not to the guild: how chat, code, sound and the campus look
 * here. Stored in this browser as changed values only, so a new default reaches everyone who never
 * touched it. Each one is described like a daemon setting and edited by the same controls.
 */
import type { SettingSpec, SettingValue } from "@acr/shared-types";
import { create } from "zustand";

import { normalizeSettingValue, sameSettingValue } from "./settingValues";

export interface DevicePrefValues {
  /** Hours at which morning, afternoon and evening start. */
  "appearance.moodHours": readonly number[];
  "appearance.timeFormat": "relative" | "clock24" | "full";
  "graphics.fpsCap": "30" | "60" | "120" | "display";
  "graphics.background": "slow" | "stop";
  "campus.toolWalk": boolean;
  "campus.maxSubagents": number;
  "campus.showIdleSubagents": boolean;
  "campus.bubbleTime": "short" | "normal" | "long";
  /** Pasted text over this many lines becomes an attachment. `null` keeps it as text. */
  "chat.pasteLines": number | null;
  "chat.commandOrder": "cli" | "skills" | "recent";
  "chat.historySize": number;
  "chat.quickPromptCloses": boolean;
  "chat.expandThinking": boolean;
  "chat.expandTools": boolean;
  "chat.expandDiffs": boolean;
  "chat.autoScroll": "near" | "always" | "never";
  /** Pictures and videos in chat up to this size load by themselves. `null` never does. */
  "chat.autoLoadMb": number | null;
  "diff.layout": "auto" | "split" | "unified";
  "diff.wrap": boolean;
  "diff.ignoreWhitespace": boolean;
  "diff.contextLines": number;
  "diff.refresh": "manual" | "turn_end" | "focus";
  "files.docView": "rendered" | "source";
  "sound.ambientHidden": boolean;
  "sound.minGapSeconds": number;
  "notice.foreground": boolean;
  "toast.duration": "short" | "normal" | "long";
  "toast.keepErrors": boolean;
  /** Quota left, in percent, at which gauges turn amber, then red. */
  "quota.warnPercents": readonly number[];
  /** Context used, in percent, at which gauges turn amber, then red. */
  "context.warnPercents": readonly number[];
}

export type DevicePrefKey = keyof DevicePrefValues;
type Choice<K extends DevicePrefKey> = Extract<DevicePrefValues[K], string>;

const spec = (key: DevicePrefKey, rest: Omit<SettingSpec, "key" | "harness" | "applies">): SettingSpec => ({ key, harness: null, applies: "now", ...rest });
const toggle = (key: DevicePrefKey, value: boolean): SettingSpec => spec(key, { kind: "switch", default: value });
const choice = <K extends DevicePrefKey>(key: K, value: Choice<K>, choices: readonly Choice<K>[]): SettingSpec => spec(key, { kind: "choice", default: value, choices: [...choices] });
const number = (key: DevicePrefKey, value: number, min: number, max: number, extra: Partial<SettingSpec> = {}): SettingSpec =>
  spec(key, { kind: "number", default: value, min, max, ...extra });

export const DEVICE_PREF_SPECS: Readonly<Record<DevicePrefKey, SettingSpec>> = {
  "appearance.moodHours": spec("appearance.moodHours", { kind: "numbers", default: [6, 12, 18], min: 0, max: 23 }),
  "appearance.timeFormat": choice("appearance.timeFormat", "relative", ["relative", "clock24", "full"]),
  "graphics.fpsCap": choice("graphics.fpsCap", "60", ["30", "60", "120", "display"]),
  "graphics.background": choice("graphics.background", "slow", ["slow", "stop"]),
  "campus.toolWalk": toggle("campus.toolWalk", true),
  "campus.maxSubagents": number("campus.maxSubagents", 6, 0, 16),
  "campus.showIdleSubagents": toggle("campus.showIdleSubagents", false),
  "campus.bubbleTime": choice("campus.bubbleTime", "normal", ["short", "normal", "long"]),
  "chat.pasteLines": number("chat.pasteLines", 150, 10, 5000, { nullable: true }),
  "chat.commandOrder": choice("chat.commandOrder", "cli", ["cli", "skills", "recent"]),
  "chat.historySize": number("chat.historySize", 50, 20, 500),
  "chat.quickPromptCloses": toggle("chat.quickPromptCloses", true),
  "chat.expandThinking": toggle("chat.expandThinking", false),
  "chat.expandTools": toggle("chat.expandTools", false),
  "chat.expandDiffs": toggle("chat.expandDiffs", true),
  "chat.autoScroll": choice("chat.autoScroll", "near", ["near", "always", "never"]),
  "chat.autoLoadMb": number("chat.autoLoadMb", 16, 1, 50, { nullable: true }),
  "diff.layout": choice("diff.layout", "auto", ["auto", "split", "unified"]),
  "diff.wrap": toggle("diff.wrap", false),
  "diff.ignoreWhitespace": toggle("diff.ignoreWhitespace", false),
  "diff.contextLines": number("diff.contextLines", 3, 0, 20),
  "diff.refresh": choice("diff.refresh", "manual", ["manual", "turn_end", "focus"]),
  "files.docView": choice("files.docView", "rendered", ["rendered", "source"]),
  "sound.ambientHidden": toggle("sound.ambientHidden", false),
  "sound.minGapSeconds": number("sound.minGapSeconds", 0.11, 0, 2, { step: 0.01 }),
  "notice.foreground": toggle("notice.foreground", false),
  "toast.duration": choice("toast.duration", "normal", ["short", "normal", "long"]),
  "toast.keepErrors": toggle("toast.keepErrors", false),
  "quota.warnPercents": spec("quota.warnPercents", { kind: "numbers", default: [30, 10], min: 0, max: 100 }),
  "context.warnPercents": spec("context.warnPercents", { kind: "numbers", default: [70, 88], min: 0, max: 100 }),
};

export const DEVICE_PREFS_STORAGE_KEY = "acr.prefs.v1";

export type ChangedDevicePrefs = Readonly<Partial<Record<DevicePrefKey, SettingValue>>>;

export function isDevicePrefKey(key: string): key is DevicePrefKey {
  return Object.prototype.hasOwnProperty.call(DEVICE_PREF_SPECS, key);
}

/** Unknown names and values that no longer fit are dropped, the rest is kept. */
export function parseDevicePrefs(raw: string | null): ChangedDevicePrefs {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const changed: Partial<Record<DevicePrefKey, SettingValue>> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!isDevicePrefKey(key)) continue;
      const known = normalizeSettingValue(DEVICE_PREF_SPECS[key], value);
      if (known !== undefined && !sameSettingValue(known, DEVICE_PREF_SPECS[key].default)) changed[key] = known;
    }
    return changed;
  } catch {
    return {};
  }
}

function load(): ChangedDevicePrefs {
  try {
    return typeof window === "undefined" ? {} : parseDevicePrefs(window.localStorage.getItem(DEVICE_PREFS_STORAGE_KEY));
  } catch {
    return {};
  }
}

interface DevicePrefsState {
  changed: ChangedDevicePrefs;
}

export const useDevicePrefs = create<DevicePrefsState>()(() => ({ changed: load() }));

function store(changed: ChangedDevicePrefs): void {
  useDevicePrefs.setState({ changed });
  try {
    window.localStorage.setItem(DEVICE_PREFS_STORAGE_KEY, JSON.stringify(changed));
  } catch {
    // Storage may be unavailable; the choice then lasts until the window closes.
  }
}

function valueIn<K extends DevicePrefKey>(changed: ChangedDevicePrefs, key: K): DevicePrefValues[K] {
  // Specs and stored values went through the same check, so the shape matches the key.
  return (key in changed ? changed[key] : DEVICE_PREF_SPECS[key].default) as DevicePrefValues[K];
}

/** The value now, for code outside React. */
export function getDevicePref<K extends DevicePrefKey>(key: K): DevicePrefValues[K] {
  return valueIn(useDevicePrefs.getState().changed, key);
}

export function useDevicePref<K extends DevicePrefKey>(key: K): DevicePrefValues[K] {
  return useDevicePrefs((state) => valueIn(state.changed, key));
}

export function resetDevicePref(key: DevicePrefKey): void {
  const { [key]: _previous, ...rest } = useDevicePrefs.getState().changed;
  store(rest);
}

export function setDevicePref(key: DevicePrefKey, value: SettingValue): void {
  const known = normalizeSettingValue(DEVICE_PREF_SPECS[key], value);
  if (known === undefined) return;
  if (sameSettingValue(known, DEVICE_PREF_SPECS[key].default)) resetDevicePref(key);
  else store({ ...useDevicePrefs.getState().changed, [key]: known });
}

/** Bubbles and toasts: how much longer or shorter than usual they stay. */
export function durationFactor(choice: "short" | "normal" | "long"): number {
  return choice === "short" ? 0.6 : choice === "long" ? 1.8 : 1;
}

/** Runs `listener` when this preference changes. */
export function onDevicePrefChange<K extends DevicePrefKey>(key: K, listener: (value: DevicePrefValues[K]) => void): () => void {
  return useDevicePrefs.subscribe((state, previous) => {
    const next = valueIn(state.changed, key);
    if (next !== valueIn(previous.changed, key)) listener(next);
  });
}

/** The settings this daemon supports. A setting without a spec here is not shown. */
import type { GuildSettings, HarnessKind, SettingSpec, SettingValue } from "@acr/shared-types";
import { create } from "zustand";

import { toDaemonClientError } from "../services";
import { getClient } from "./guild/support";

export interface SettingSpecsState {
  /** `null` until asked for. */
  specs: readonly SettingSpec[] | null;
  /** Why the list could not be read. */
  error: string | null;
  loadSpecs: () => Promise<void>;
  reset: () => void;
}

let run = 0;

export const useSettingSpecs = create<SettingSpecsState>()((set) => ({
  specs: null,
  error: null,
  loadSpecs: async () => {
    const mine = ++run;
    try {
      const specs = await getClient().listSettingSpecs();
      if (mine === run) set({ specs, error: null });
    } catch (error) {
      if (mine === run) set((state) => ({ specs: state.specs ?? [], error: toDaemonClientError(error).message }));
    }
  },
  reset: () => {
    run += 1;
    set({ specs: null, error: null });
  },
}));

export function findSettingSpec(specs: readonly SettingSpec[] | null, key: string, harness: HarnessKind | null): SettingSpec | null {
  return specs?.find((spec) => spec.key === key && spec.harness === harness) ?? null;
}

/** The stored value, or `undefined` while the setting follows its default. */
export function storedSettingValue(settings: GuildSettings | null, key: string, harness: HarnessKind | null): SettingValue | undefined {
  return (harness === null ? settings?.options : settings?.cliOptions?.[harness])?.[key];
}

/** A Guild-wide text or choice setting read outside the settings page. */
export function guildText(settings: GuildSettings | null, key: string, fallback: string): string {
  const value = storedSettingValue(settings, key, null);
  return typeof value === "string" ? value : fallback;
}

/** A Guild-wide number setting read outside the settings page. */
export function guildNumber(settings: GuildSettings | null, key: string, fallback: number): number {
  const value = storedSettingValue(settings, key, null);
  return typeof value === "number" ? value : fallback;
}

/** A Guild-wide on/off setting read outside the settings page. */
export function guildSwitch(settings: GuildSettings | null, key: string, fallback: boolean): boolean {
  const value = storedSettingValue(settings, key, null);
  return typeof value === "boolean" ? value : fallback;
}

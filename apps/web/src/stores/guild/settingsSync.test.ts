/** Settings optimistic echo folding and single-retry CONFLICT recovery. */
import type { GuildSettings } from "@acr/shared-types";

import { createDemoSandboxClient } from "../../services/demoSandbox";
import type { DaemonClient } from "../../services";
import { DaemonClientError } from "../../services";
import { useLocaleStore } from "../../i18n";
import { useToastStore } from "../../ui";
import {
  confirmRemoteLocaleSync,
  dismissRemoteLocaleSync,
  flushPendingLocale,
  selectLocale,
  useRemoteLocalePromptStore,
} from "../localeActions";
import { useGuildStore } from "../guildStore";
import { installClient } from "./support";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`settingsSync: ${message}`);
}

function baseSettings(overrides: Partial<GuildSettings> = {}): GuildSettings {
  return {
    revision: 1,
    locale: "en",
    reduceMotion: false,
    creativeUnlockAll: false,
    keepAwakeOnAc: true,
    defaultApprovalMode: "manual",
    defaultAutonomyMode: "living",
    defaultCollaborationMode: "guild_swarm",
    remoteApprovalPolicy: "low_and_medium_only",
    allowWorldLookScreenshots: false,
    scopeAgentsToProjects: true,
    wakeDebounceSeconds: 10,
    activityRetention: 200,
    usageRetentionDays: 30,
    defaultModels: {},
    ...overrides,
  };
}

export async function runSettingsSyncTests(): Promise<{ passed: number }> {
  let passed = 0;
  const previousState = useGuildStore.getState();
  const previousToasts = useToastStore.getState().toasts;
  const previousLocale = useLocaleStore.getState().locale;
  const previousUserChosen = useLocaleStore.getState().userChosen;
  useToastStore.setState({ toasts: [] });

  try {
    // 1. Incoming `settings` echo folds pending optimistic patches instead of briefly reverting queued edits.
    {
      let serverSettings = baseSettings({ revision: 1, reduceMotion: false, keepAwakeOnAc: true });
      let resolveFirstSave!: (value: GuildSettings) => void;
      let saveCount = 0;

      const client = {
        mode: "tauri",
        subscribe: () => () => undefined,
        dispose: () => undefined,
        getSettings: async () => ({ ...serverSettings }),
        updateSettings: (next: GuildSettings) => {
          saveCount += 1;
          if (saveCount === 1) {
            return new Promise<GuildSettings>((resolve) => {
              resolveFirstSave = resolve;
            });
          }
          serverSettings = { ...next, revision: (serverSettings.revision ?? 0) + 1 };
          return Promise.resolve({ ...serverSettings });
        },
      } as unknown as DaemonClient;

      installClient(client, () => undefined);
      useGuildStore.setState({
        transportMode: "tauri",
        sessionGen: 10,
        confirmedEpoch: 1,
        settings: { ...serverSettings },
        confirmedSettings: { ...serverSettings },
      });

      const first = useGuildStore.getState().updateSettings({ reduceMotion: true });
      const second = useGuildStore.getState().updateSettings({ keepAwakeOnAc: false });
      // Let save #1 start on the serialized queue microtask.
      await Promise.resolve();

      // Simulate daemon committing save #1 and echoing `settings_updated` before save #2 runs.
      serverSettings = { ...serverSettings, reduceMotion: true, revision: 2 };
      useGuildStore.getState().applyClientEvent({ kind: "settings", settings: { ...serverSettings } });

      const mid = useGuildStore.getState();
      assert(mid.confirmedSettings?.revision === 2, "confirmedSettings updates to echoed revision 2");
      assert(mid.settings?.reduceMotion === true, "first patch remains applied");
      assert(mid.settings?.keepAwakeOnAc === false, "queued second patch stays folded over echoed settings");

      resolveFirstSave({ ...serverSettings });
      await Promise.all([first, second]);

      const end = useGuildStore.getState();
      assert(end.confirmedSettings?.revision === 3, "second patch saved cleanly at revision 3");
      assert(end.settings?.reduceMotion === true && end.settings?.keepAwakeOnAc === false, "both edits persist");
      passed += 1;
    }

    // 2. Settings CONFLICT refetches, reapplies only this operation's patch, and retries once cleanly.
    {
      let serverSettings = baseSettings({ revision: 2, reduceMotion: false, keepAwakeOnAc: false });
      const attemptedPayloads: GuildSettings[] = [];
      let getCount = 0;

      const client = {
        mode: "companion",
        subscribe: () => () => undefined,
        dispose: () => undefined,
        getSettings: async () => {
          getCount += 1;
          return { ...serverSettings };
        },
        updateSettings: async (next: GuildSettings) => {
          attemptedPayloads.push({ ...next });
          if (next.revision !== serverSettings.revision) {
            throw new DaemonClientError("CONFLICT", "settings changed on another client");
          }
          serverSettings = { ...next, revision: (serverSettings.revision ?? 0) + 1 };
          return { ...serverSettings };
        },
      } as unknown as DaemonClient;

      installClient(client, () => undefined);
      // Client still holds stale revision 1 (keepAwakeOnAc: true), while server moved to revision 2 (keepAwakeOnAc: false).
      const staleLocal = baseSettings({ revision: 1, reduceMotion: false, keepAwakeOnAc: true });
      useGuildStore.setState({
        transportMode: "companion",
        sessionGen: 11,
        confirmedEpoch: 1,
        settings: { ...staleLocal },
        confirmedSettings: { ...staleLocal },
      });

      await useGuildStore.getState().updateSettings({ reduceMotion: true });

      assert(getCount === 1, `expected 1 refetch on conflict, got ${getCount}`);
      assert(attemptedPayloads.length === 2, `expected 2 save attempts, got ${attemptedPayloads.length}`);
      assert(attemptedPayloads[0]?.revision === 1, "first attempt sent stale revision 1");
      assert(attemptedPayloads[1]?.revision === 2, "retry sent fresh revision 2");
      assert(attemptedPayloads[1]?.keepAwakeOnAc === false, "retry preserved other client's keepAwakeOnAc edit");
      assert(attemptedPayloads[1]?.reduceMotion === true, "retry reapplied only this client's reduceMotion patch");
      const final = useGuildStore.getState();
      assert(final.confirmedSettings?.revision === 3, "confirmedSettings updated to revision 3 after retry");
      assert(final.settings?.reduceMotion === true && final.settings?.keepAwakeOnAc === false, "merged state kept");
      assert(useToastStore.getState().toasts.length === 0, "successful conflict retry reports no error");
      passed += 1;
    }

    // 3. Persistent CONFLICT retries at most once, then stops and reconciles to server state.
    {
      let serverSettings = baseSettings({ revision: 5, reduceMotion: false, keepAwakeOnAc: false });
      let saveAttempts = 0;

      const client = {
        mode: "tauri",
        subscribe: () => () => undefined,
        dispose: () => undefined,
        getSettings: async () => ({ ...serverSettings }),
        updateSettings: async () => {
          saveAttempts += 1;
          serverSettings = { ...serverSettings, revision: (serverSettings.revision ?? 0) + 1 };
          throw new DaemonClientError("CONFLICT", "concurrent edit");
        },
      } as unknown as DaemonClient;

      installClient(client, () => undefined);
      const local = baseSettings({ revision: 4, reduceMotion: false, keepAwakeOnAc: true });
      useGuildStore.setState({
        transportMode: "tauri",
        sessionGen: 12,
        confirmedEpoch: 1,
        settings: { ...local },
        confirmedSettings: { ...local },
      });

      await useGuildStore.getState().updateSettings({ reduceMotion: true });
      // Allow the trailing background refresh promise to settle.
      await new Promise((resolve) => setTimeout(resolve, 0));

      assert(saveAttempts === 2, `expected exactly 2 attempts (initial + 1 retry), got ${saveAttempts}`);
      assert(useToastStore.getState().toasts.some((toast) => toast.tone === "danger"), "second conflict reports an error");
      const final = useGuildStore.getState();
      assert(final.settings?.reduceMotion === false, "dropped failed patch after second conflict");
      assert(final.confirmedSettings?.revision === serverSettings.revision, "reconciled to latest server revision");
      passed += 1;
    }

    // 4. UI language is per-device: Remote PC switches never mutate daemon settings, and incoming `settings` events never flip this device's locale.
    {
      let savedLocales: string[] = [];
      let serverSettings = baseSettings({ revision: 1, locale: "en" });
      const client = {
        mode: "companion",
        subscribe: () => () => undefined,
        dispose: () => undefined,
        getSettings: async () => ({ ...serverSettings }),
        updateSettings: async (next: GuildSettings) => {
          savedLocales.push(next.locale);
          serverSettings = { ...next, revision: (serverSettings.revision ?? 0) + 1 };
          return { ...serverSettings };
        },
      } as unknown as DaemonClient;

      installClient(client, () => undefined);
      useLocaleStore.setState({ locale: "en", userChosen: true });
      useGuildStore.setState({
        transportMode: "companion",
        capabilities: { ...previousState.capabilities, settingsEdit: true },
        sessionGen: 13,
        confirmedEpoch: 1,
        settings: { ...serverSettings },
        confirmedSettings: { ...serverSettings },
      });

      selectLocale("zh-CN");
      await Promise.resolve();
      assert(useLocaleStore.getState().locale === "zh-CN", "remote device updates its own UI locale");
      assert(savedLocales.length === 0, "remote PC language switch must not silently write GuildSettings.locale");
      assert(
        useRemoteLocalePromptStore.getState().pending?.next === "zh-CN",
        "remote PC language switch with settingsEdit prompts before changing host locale",
      );
      dismissRemoteLocaleSync();
      assert(useRemoteLocalePromptStore.getState().pending === null, "dismissing keeps host locale untouched");
      assert(savedLocales.length === 0, "dismissing remote sync prompt must not write GuildSettings.locale");

      // Confirming the prompt explicitly updates the host daemon's GuildSettings.locale.
      selectLocale("zh-CN");
      confirmRemoteLocaleSync();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert(savedLocales.length === 1 && savedLocales[0] === "zh-CN", "confirming remote sync prompt updates host GuildSettings.locale");
      savedLocales = [];
      serverSettings = { ...serverSettings, locale: "en" };
      useGuildStore.setState({ settings: { ...serverSettings }, confirmedSettings: { ...serverSettings } });

      // Pre-hydration locale switch on unlock gate followed by companion hydration must also stay local.
      useGuildStore.setState({ settings: null, confirmedSettings: null });
      selectLocale("en");
      useGuildStore.setState({ settings: { ...serverSettings }, confirmedSettings: { ...serverSettings } });
      flushPendingLocale();
      await Promise.resolve();
      assert(savedLocales.length === 0, "flushing pre-hydration locale on companion must not write GuildSettings.locale");

      // Incoming daemon `settings` event with a different locale must never flip this device's UI language.
      useGuildStore.getState().applyClientEvent({
        kind: "settings",
        settings: { ...serverSettings, locale: "zh-CN", revision: 2 },
      });
      assert(useLocaleStore.getState().locale === "en", "incoming settings sync must not overwrite device UI locale");

      // Local host desktop (`tauri`) still syncs GuildSettings.locale for daemon-side agent prompts.
      useGuildStore.setState({
        transportMode: "tauri",
        sessionGen: 14,
        confirmedEpoch: 1,
        settings: { ...serverSettings, locale: "en", revision: 2 },
        confirmedSettings: { ...serverSettings, locale: "en", revision: 2 },
      });
      selectLocale("zh-CN");
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert(savedLocales.length === 1 && savedLocales[0] === "zh-CN", "local host desktop syncs GuildSettings.locale");
      passed += 1;
    }
  } finally {
    dismissRemoteLocaleSync();
    useLocaleStore.setState({ locale: previousLocale, userChosen: previousUserChosen });
    useToastStore.setState({ toasts: previousToasts });
    installClient(createDemoSandboxClient(), () => undefined);
    useGuildStore.setState({
      transportMode: previousState.transportMode,
      capabilities: previousState.capabilities,
      sessionGen: previousState.sessionGen,
      confirmedEpoch: previousState.confirmedEpoch,
      settings: previousState.settings,
      confirmedSettings: previousState.confirmedSettings,
    });
  }

  return { passed };
}

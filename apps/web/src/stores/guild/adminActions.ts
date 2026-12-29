/** Ledger refresh, Guild settings, and Remote Companion device revocation. */
import type { GuildSettings, PatchSettingsRequest, SettingValues } from "@acr/shared-types";

import { translateCurrent } from "../../i18n";
import { useCoinStore } from "../coinStore";
import type { DaemonClient } from "../../services";
import { DaemonClientError, nextResourceGen, toDaemonClientError } from "../../services";
import type { GuildGet, GuildSet, SettingsEdit, SettingsOverlay } from "./support";
import { captureScopeOrigin, getClient, isScopeOriginActive, reportError, tryClaimLedgerApply } from "./support";
import type { GuildAdminActions } from "./types";

/** What the settings look like once the daemon has taken this patch. */
export function withPatchedOptions(base: GuildSettings, { harness, set = {}, reset = [] }: PatchSettingsRequest): GuildSettings {
  const patched = (values: SettingValues = {}): SettingValues =>
    Object.fromEntries(Object.entries({ ...values, ...set }).filter(([key]) => !reset.includes(key)));
  return harness === null
    ? { ...base, options: patched(base.options) }
    : { ...base, cliOptions: { ...base.cliOptions, [harness]: patched(base.cliOptions?.[harness]) } };
}

export function createAdminActions(
  set: GuildSet,
  get: GuildGet,
  settingsOverlay: SettingsOverlay,
): GuildAdminActions {
  /** Scope-bound serialized settings queues so old completions never replay into a new epoch (P2 #4). */
  const settingsQueues = new Map<string, Promise<void>>();

  const saveSettings = (edit: SettingsEdit, send: (client: DaemonClient, confirmed: GuildSettings) => Promise<GuildSettings>): Promise<void> => {
    const origin = captureScopeOrigin(get);
    const initialBase = get().confirmedSettings ?? get().settings;
    if (!initialBase || origin.epoch === null) return Promise.resolve();

    const scopeKey = `${origin.sessionGen}:${origin.epoch}`;
    const id = settingsOverlay.add(scopeKey, edit);
    set((state) => {
      const confirmed = state.confirmedSettings ?? state.settings;
      const optimistic = settingsOverlay.fold(scopeKey, confirmed);
      // Never overwrite Companion's snapshot-derived authoritative policy from optimistic settings writes (P1 #2).
      return optimistic ? { confirmedSettings: confirmed, settings: optimistic } : {};
    });

    const applyConfirmed = (confirmed: GuildSettings): void => {
      set((state) => {
        const nextConfirmed =
          state.confirmedSettings &&
          confirmed.revision !== undefined &&
          state.confirmedSettings.revision !== undefined &&
          confirmed.revision < state.confirmedSettings.revision
            ? state.confirmedSettings
            : confirmed;
        const optimistic = settingsOverlay.fold(scopeKey, nextConfirmed);
        return {
          confirmedSettings: nextConfirmed,
          settings: optimistic ?? nextConfirmed,
          ...(state.transportMode !== "companion" ? { remoteApprovalPolicy: nextConfirmed.remoteApprovalPolicy } : {}),
        };
      });
    };

    const task = async (): Promise<void> => {
      if (!isScopeOriginActive(get, origin)) {
        settingsOverlay.drop(scopeKey, id);
        return;
      }
      const confirmed = get().confirmedSettings ?? get().settings;
      if (!confirmed) {
        settingsOverlay.drop(scopeKey, id);
        return;
      }
      try {
        const saved = await send(origin.client, confirmed);
        settingsOverlay.drop(scopeKey, id);
        // Discard stale completions after scope/epoch change before they can overwrite the new confirmed base (P2 #4).
        if (!isScopeOriginActive(get, origin)) return;
        applyConfirmed(saved);
      } catch (error) {
        if (!isScopeOriginActive(get, origin)) {
          settingsOverlay.drop(scopeKey, id);
          return;
        }
        if (toDaemonClientError(error).code === "CONFLICT") {
          let fresh: GuildSettings | null = null;
          try {
            fresh = await origin.client.getSettings();
          } catch {
            // Fall through to report the original conflict below.
          }
          if (!isScopeOriginActive(get, origin)) {
            settingsOverlay.drop(scopeKey, id);
            return;
          }
          if (fresh) {
            applyConfirmed(fresh);
            try {
              // Since each save carries only its own edit, reapply onto freshly fetched settings and retry once.
              const retried = await send(origin.client, fresh);
              settingsOverlay.drop(scopeKey, id);
              if (!isScopeOriginActive(get, origin)) return;
              applyConfirmed(retried);
              return;
            } catch (retryError) {
              settingsOverlay.drop(scopeKey, id);
              if (!isScopeOriginActive(get, origin)) return;
              if (toDaemonClientError(retryError).code === "CONFLICT") {
                void origin.client
                  .getSettings()
                  .then((latest) => {
                    if (!isScopeOriginActive(get, origin)) return;
                    applyConfirmed(latest);
                  })
                  .catch(() => undefined);
              } else {
                set((state) => {
                  const recomputed = settingsOverlay.fold(scopeKey, state.confirmedSettings);
                  return recomputed ? { settings: recomputed } : {};
                });
              }
              reportError(retryError);
              return;
            }
          }
        }
        settingsOverlay.drop(scopeKey, id);
        set((state) => {
          const recomputed = settingsOverlay.fold(scopeKey, state.confirmedSettings);
          return recomputed ? { settings: recomputed } : {};
        });
        reportError(error);
      }
    };

    const prior = settingsQueues.get(scopeKey) ?? Promise.resolve();
    const next = prior.then(task, task);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    settingsQueues.set(scopeKey, settled);
    void settled.finally(() => {
      if (settingsQueues.get(scopeKey) === settled) settingsQueues.delete(scopeKey);
    });
    return next;
  };

  return {
    refreshLedgers: async () => {
      const origin = captureScopeOrigin(get);
      const dispatchGen = nextResourceGen();
      // The Careers tab and the total read the coin snapshot, so a manual refresh fetches it too.
      const coins = useCoinStore.getState().refresh().catch(() => undefined);
      try {
        const ledgers = await origin.client.getFourLedgers();
        if (isScopeOriginActive(get, origin) && tryClaimLedgerApply(dispatchGen)) set({ ledgers });
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
      }
      await coins;
    },

    updateSettings: (patch) => {
      if (Object.keys(patch).length === 0) return Promise.resolve();
      // The payload builds strictly from daemon-confirmed settings + this operation's own patch only.
      return saveSettings(
        (base) => ({ ...base, ...patch }),
        (client, confirmed) =>
          client.updateSettings({ ...confirmed, ...patch, ...(confirmed.revision !== undefined ? { revision: confirmed.revision } : {}) }),
      );
    },

    patchSettings: (request) => saveSettings((base) => withPatchedOptions(base, request), (client) => client.patchSettings(request)),

    revokeDevice: async (deviceId) => {
      if (!get().capabilities.deviceRevocation) {
        reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation: translateCurrent("companion.revoke") })));
        return;
      }
      const origin = captureScopeOrigin(get);
      try {
        await origin.client.revokeDevice(deviceId);
        if (!isScopeOriginActive(get, origin)) return;
        const revokedAt = new Date().toISOString();
        set((state) => ({
          companionDevices: state.companionDevices.map((device) =>
            device.deviceId === deviceId ? { ...device, revokedAt } : device,
          ),
        }));
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
      }
    },

    setCompanionPassphrase: async (passphrase) => {
      if (!get().capabilities.companionAdmin) {
        reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("settings.companion.adminPending")));
        return false;
      }
      try {
        const { configured } = await getClient().setCompanionPassphrase(passphrase);
        return configured;
      } catch (error) {
        reportError(error);
        return false;
      }
    },

    createPairingChallenge: async (scopes) => {
      if (!get().capabilities.companionAdmin) {
        reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("settings.companion.adminPending")));
        return null;
      }
      try {
        return await getClient().createPairingChallenge({ scopes: [...scopes] });
      } catch (error) {
        reportError(error);
        return null;
      }
    },
  };
}

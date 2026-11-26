/** Ledger refresh, Guild settings, and Remote Companion device / standing-grant revocation. */
import type { GuildSettings } from "@acr/shared-types";

import { translateCurrent } from "../../i18n";
import { DaemonClientError, nextResourceGen } from "../../services";
import type { GuildGet, GuildSet } from "./support";
import { captureScopeOrigin, getClient, isScopeOriginActive, mergeRewardEvents, reportError, tryClaimLedgerApply } from "./support";
import type { GuildAdminActions } from "./types";

export function createAdminActions(set: GuildSet, get: GuildGet): GuildAdminActions {
  /** Scope-bound serialized settings queues + pending patch ledgers so old completions never replay into a new epoch (P2 #4). */
  const settingsQueues = new Map<string, Promise<void>>();
  let nextPatchId = 1;
  const pendingPatchesByScope = new Map<string, Array<{ id: number; patch: Partial<GuildSettings> }>>();

  const foldSettings = (scopeKey: string, confirmed: GuildSettings | null): GuildSettings | null => {
    if (!confirmed) return null;
    const entries = pendingPatchesByScope.get(scopeKey);
    if (!entries || entries.length === 0) return { ...confirmed };
    let merged: GuildSettings = { ...confirmed };
    for (const entry of entries) merged = { ...merged, ...entry.patch };
    return merged;
  };

  const dropPending = (scopeKey: string, id: number): void => {
    const entries = pendingPatchesByScope.get(scopeKey);
    if (!entries) return;
    const idx = entries.findIndex((entry) => entry.id === id);
    if (idx >= 0) entries.splice(idx, 1);
    if (entries.length === 0) pendingPatchesByScope.delete(scopeKey);
  };

  return {
    refreshLedgers: async () => {
      const origin = captureScopeOrigin(get);
      const dispatchGen = nextResourceGen();
      try {
        const ledgers = await origin.client.getFourLedgers();
        if (!isScopeOriginActive(get, origin) || !tryClaimLedgerApply(dispatchGen)) return;
        set((state) => ({
          ledgers: {
            ...ledgers,
            rewardEvents: mergeRewardEvents(state.ledgers?.rewardEvents ?? [], state.localRewardEvents),
          },
        }));
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
      }
    },

    updateSettings: (patch) => {
      const origin = captureScopeOrigin(get);
      const initialBase = get().confirmedSettings ?? get().settings;
      if (!initialBase || origin.epoch === null) return Promise.resolve();
      const keys = Object.keys(patch) as Array<keyof GuildSettings>;
      if (keys.length === 0) return Promise.resolve();

      const scopeKey = `${origin.sessionGen}:${origin.epoch}`;
      const id = nextPatchId;
      nextPatchId += 1;
      const scopedList = pendingPatchesByScope.get(scopeKey) ?? [];
      scopedList.push({ id, patch });
      pendingPatchesByScope.set(scopeKey, scopedList);
      set((state) => {
        const confirmed = state.confirmedSettings ?? state.settings;
        const optimistic = foldSettings(scopeKey, confirmed);
        // Never overwrite Companion's snapshot-derived authoritative policy from optimistic settings writes (P1 #2).
        return optimistic ? { confirmedSettings: confirmed, settings: optimistic } : {};
      });

      const task = async (): Promise<void> => {
        if (!isScopeOriginActive(get, origin)) {
          dropPending(scopeKey, id);
          return;
        }
        const confirmed = get().confirmedSettings ?? get().settings;
        if (!confirmed) {
          dropPending(scopeKey, id);
          return;
        }
        // Wire payload builds strictly from daemon-confirmed settings + this operation's own patch only.
        const payload: GuildSettings = { ...confirmed, ...patch };
        try {
          await origin.client.updateSettings(payload);
          dropPending(scopeKey, id);
          // Discard stale completions after scope/epoch change before they can overwrite the new confirmed base (P2 #4).
          if (!isScopeOriginActive(get, origin)) return;
          set((state) => {
            const optimistic = foldSettings(scopeKey, payload);
            return {
              confirmedSettings: payload,
              settings: optimistic,
              ...(state.transportMode !== "companion" ? { remoteApprovalPolicy: payload.remoteApprovalPolicy } : {}),
            };
          });
        } catch (error) {
          dropPending(scopeKey, id);
          if (!isScopeOriginActive(get, origin)) return;
          set((state) => {
            const recomputed = foldSettings(scopeKey, state.confirmedSettings);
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
    },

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

    revokeStandingGrant: async (grantId) => {
      const origin = captureScopeOrigin(get);
      try {
        await origin.client.revokeStandingGrant(grantId);
        if (!isScopeOriginActive(get, origin)) return;
        const revokedAt = new Date().toISOString();
        set((state) => ({
          standingGrants: state.standingGrants.map((grant) => (grant.grantId === grantId ? { ...grant, revokedAt } : grant)),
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

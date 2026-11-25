/** Ledger refresh, Guild settings, and Remote Companion device / standing-grant revocation. */
import { translateCurrent } from "../../i18n";
import { DaemonClientError } from "../../services";
import type { GuildGet, GuildSet } from "./support";
import { getClient, reportError } from "./support";
import type { GuildAdminActions } from "./types";

export function createAdminActions(set: GuildSet, get: GuildGet): GuildAdminActions {
  return {
    refreshLedgers: async () => {
      try {
        const ledgers = await getClient().getFourLedgers();
        set((state) => ({ ledgers: { ...ledgers, rewardEvents: state.ledgers?.rewardEvents ?? [] } }));
      } catch (error) {
        reportError(error);
      }
    },

    updateSettings: async (patch) => {
      const before = get().settings;
      if (!before) return;
      const next = { ...before, ...patch };
      set({ settings: next });
      try {
        await getClient().updateSettings(next);
      } catch (error) {
        set({ settings: before });
        reportError(error);
      }
    },

    revokeDevice: async (deviceId) => {
      if (!get().capabilities.deviceRevocation) {
        reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation: translateCurrent("companion.revoke") })));
        return;
      }
      try {
        await getClient().revokeDevice(deviceId);
        const revokedAt = new Date().toISOString();
        set((state) => ({
          companionDevices: state.companionDevices.map((device) =>
            device.deviceId === deviceId ? { ...device, revokedAt } : device,
          ),
        }));
      } catch (error) {
        reportError(error);
      }
    },

    revokeStandingGrant: async (grantId) => {
      try {
        await getClient().revokeStandingGrant(grantId);
        const revokedAt = new Date().toISOString();
        set((state) => ({
          standingGrants: state.standingGrants.map((grant) => (grant.grantId === grantId ? { ...grant, revokedAt } : grant)),
        }));
      } catch (error) {
        reportError(error);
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

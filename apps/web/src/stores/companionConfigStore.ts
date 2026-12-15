/** Companion setup and pairing state for Settings. */
import type { CompanionSetupView, RemoteApprovalPolicy } from "@acr/shared-types";
import { create } from "zustand";

import { translateCurrent } from "../i18n";
import { isPrivateLanHost } from "../services/companionBridge";
import { DaemonClientError } from "../services/errors";
import { tauriInvoke } from "../services/tauriBridge";
import { getClient, reportError } from "./guild/support";
import { useGuildStore } from "./guildStore";
import type { GuildDataState } from "./guild/types";

/** Daemon-issued pairing challenge as displayed in Settings. */
export interface PairingChallenge {
  challengeId: string;
  pairingUrl: string;
  pairingCode?: string | null;
  scopes: string[];
  /** Epoch milliseconds. */
  expiresAt: number;
}

export type PairingAccessTier = "pocket" | "desktop";

export interface CompanionConfigStore {
  remoteApprovalPolicy: RemoteApprovalPolicy;
  pairing: PairingChallenge | null;
  pairingBusy: boolean;
  pairingTier: PairingAccessTier;
  setup: CompanionSetupView;
  setupBusy: boolean;
  loadSetup: () => Promise<void>;
  saveSetup: (enabled: boolean, origin: string | null) => Promise<void>;
  /** Hand the passphrase to the daemon; resolves `true` once the daemon confirms it is configured. */
  submitPassphrase: (passphrase: string) => Promise<boolean>;
  setRemoteApprovalPolicy: (policy: RemoteApprovalPolicy) => void;
  setPairingTier: (tier: PairingAccessTier) => void;
  startPairing: (tier?: PairingAccessTier) => Promise<void>;
  cancelPairing: () => void;
}

export const PAIRING_TTL_MS = 5 * 60_000;
const POCKET_PAIRING_SCOPES: readonly string[] = ["companion:read", "companion:write"];
const DESKTOP_PAIRING_SCOPES: readonly string[] = ["companion:read", "companion:write", "companion:desktop"];

const EMPTY_SETUP: CompanionSetupView = {
  enabled: false,
  savedOrigin: null,
  activeOrigin: null,
  restartNeeded: false,
  passwordConfigured: false,
  startupError: null,
};

export const useCompanionConfigStore = create<CompanionConfigStore>()((set, get) => {
  const runSetup = async (request: () => Promise<CompanionSetupView>): Promise<boolean> => {
    if (get().setupBusy) return false;
    set({ setupBusy: true });
    try {
      set({ setup: await request() });
      return true;
    } catch (error) {
      reportError(error);
      return false;
    } finally {
      set({ setupBusy: false });
    }
  };
  const cancelServerChallenge = (challenge: PairingChallenge | null): void => {
    if (!challenge) return;
    const cancel = getClient().cancelPairingChallenge;
    if (typeof cancel === "function") {
      void cancel(challenge.challengeId).catch(() => undefined);
    }
  };
  return {
    remoteApprovalPolicy: "low_and_medium_only",
    setup: EMPTY_SETUP,
    setupBusy: false,
    pairing: null,
    pairingBusy: false,
    pairingTier: "pocket",
    loadSetup: async () => {
      if (useGuildStore.getState().transportMode === "tauri") {
        await runSetup(() => tauriInvoke("get_companion_setup", {}));
      }
    },
    saveSetup: async (enabled, origin) => {
      if (useGuildStore.getState().transportMode === "tauri") {
        if (!await runSetup(() => tauriInvoke("save_companion_setup", { enabled, origin }))) return;
      } else {
        if (enabled && origin !== null) {
          try {
            const parsed = new URL(origin);
            const validProtocol = parsed.protocol === "https:" || (parsed.protocol === "http:" && isPrivateLanHost(parsed.hostname));
            if (!validProtocol || parsed.href !== `${parsed.origin}/`) throw new Error();
            origin = parsed.origin;
          } catch {
            reportError(new DaemonClientError("INVALID_INPUT", translateCurrent("settings.companion.setup.invalidAddress")));
            return;
          }
        }
        set({ setup: {
          ...get().setup,
          enabled,
          savedOrigin: enabled ? origin : get().setup.savedOrigin,
          activeOrigin: enabled ? (origin ?? "http://192.168.1.20:41732") : null,
        } });
      }
      const previous = get().pairing;
      set({ pairing: null });
      cancelServerChallenge(previous);
    },
    submitPassphrase: async (passphrase) => {
      const configured = await useGuildStore.getState().setCompanionPassphrase(passphrase);
      if (configured) set({ setup: { ...get().setup, passwordConfigured: true } });
      return configured;
    },
    setRemoteApprovalPolicy: (policy) => {
      set({ remoteApprovalPolicy: policy });
      void useGuildStore.getState().updateSettings({ remoteApprovalPolicy: policy });
    },
    setPairingTier: (pairingTier) => {
      const previous = get().pairing;
      if (get().pairingTier !== pairingTier && previous) {
        cancelServerChallenge(previous);
      }
      set({ pairingTier, pairing: null });
    },
    startPairing: async (tier) => {
      const { setup, pairingBusy, pairingTier, pairing } = get();
      const effectiveTier = tier ?? pairingTier;
      const needsPassphrase = effectiveTier === "desktop";
      if (pairingBusy || !setup.activeOrigin || setup.restartNeeded || (needsPassphrase && !setup.passwordConfigured)) return;
      if (pairing) cancelServerChallenge(pairing);
      set({ pairingBusy: true, pairingTier: effectiveTier });
      try {
        const scopes = effectiveTier === "desktop" ? DESKTOP_PAIRING_SCOPES : POCKET_PAIRING_SCOPES;
        const challenge = await useGuildStore.getState().createPairingChallenge(scopes);
        if (challenge) {
          const demoCode = "DEMO-1234-5678-ABCD";
          set({
            pairing: {
              challengeId: challenge.challengeId,
              pairingUrl: useGuildStore.getState().transportMode === "demo"
                ? `${setup.activeOrigin}/pair?challenge=${encodeURIComponent(challenge.challengeId)}&code=${encodeURIComponent(demoCode)}`
                : challenge.pairingUrl,
              pairingCode: useGuildStore.getState().transportMode === "demo" ? demoCode : (challenge.pairingCode ?? null),
              scopes: challenge.scopes,
              expiresAt: challenge.expiresAtMs,
            },
          });
        }
      } finally {
        set({ pairingBusy: false });
      }
    },
    cancelPairing: () => {
      const previous = get().pairing;
      set({ pairing: null });
      cancelServerChallenge(previous);
    },
  };
});

/**
 * Single authoritative selector for the confirmed remote approval policy (P1 #2):
 * - On live Companion: ONLY `state.remoteApprovalPolicy` from an accepted `CompanionCampusSnapshot`
 *   (`null` while unconfirmed -> fail closed, never trusting `/settings` or local defaults).
 * - On desktop / demo: ONLY `state.confirmedSettings?.remoteApprovalPolicy` (never unconfirmed
 *   optimistic settings).
 */
export function selectConfirmedRemotePolicy(state: GuildDataState): RemoteApprovalPolicy | null {
  if (state.transportMode === "companion") return state.remoteApprovalPolicy;
  return state.confirmedSettings?.remoteApprovalPolicy ?? state.remoteApprovalPolicy;
}

/**
 * Single authoritative selector for `requireStepUpForHighRisk` (P1 #3):
 * - On live Companion: ONLY `state.requireStepUpForHighRisk` from an accepted snapshot (`null` fails closed).
 * - On desktop / demo preview: returns `null`.
 */
export function selectConfirmedRequireStepUp(state: GuildDataState): boolean | null {
  return state.transportMode === "companion" ? state.requireStepUpForHighRisk : null;
}

/**
 * Effective remote approval policy for UI rendering:
 * - On live Companion: strictly `selectConfirmedRemotePolicy` (`null` while unconfirmed -> fails closed).
 * - On desktop / demo preview: confirmed settings first, else local Companion preview config.
 */
export function useRemoteApprovalPolicy(): RemoteApprovalPolicy | null {
  const transportMode = useGuildStore((state) => state.transportMode);
  const confirmed = useGuildStore(selectConfirmedRemotePolicy);
  const local = useCompanionConfigStore((state) => state.remoteApprovalPolicy);
  return transportMode === "companion" ? confirmed : (confirmed ?? local);
}

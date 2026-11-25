/**
 * Remote Companion configuration view (`CompanionAuthConfig`) plus the live device-pairing challenge.
 *
 * Authority lives in the daemon (P0-05):
 *   · `passwordConfigured` flips only after the daemon acknowledges `set_companion_passphrase`
 *     (Argon2id happens there); the plaintext never leaves the form that collected it.
 *   · Pairing challenges are issued and stored by the daemon (`create_pairing_challenge`); this
 *     store only displays the returned QR URL, code, and expiry — it never invents a challenge.
 *   · Transports without daemon administration (`capabilities.companionAdmin === false`) cannot
 *     change either; the Demo Sandbox simulates both and is badged as such.
 * Non-secret display preferences (transport choice, public origin) persist locally.
 */
import type { CompanionAuthConfig, CompanionTransportMode, RemoteApprovalPolicy } from "@agc/shared-types";
import { create } from "zustand";

import { useGuildStore } from "./guildStore";

/** Daemon-issued pairing challenge as displayed in Settings. */
export interface PairingChallenge {
  challengeId: string;
  sixDigitCode: string;
  pairingUrl: string;
  scopes: string[];
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface CompanionConfigStore {
  config: CompanionAuthConfig;
  pairing: PairingChallenge | null;
  pairingBusy: boolean;
  setTransportMode: (mode: CompanionTransportMode) => void;
  setAllowedOrigin: (origin: string | null) => void;
  /** Hand the passphrase to the daemon; resolves `true` once the daemon confirms it is configured. */
  submitPassphrase: (passphrase: string) => Promise<boolean>;
  setWebauthnEnabled: (enabled: boolean) => void;
  setRequireStepUp: (enabled: boolean) => void;
  setRemoteApprovalPolicy: (policy: RemoteApprovalPolicy) => void;
  startPairing: () => Promise<void>;
  cancelPairing: () => void;
}

const STORAGE_KEY = "agc.companion";
export const PAIRING_TTL_MS = 5 * 60_000;
const PAIRING_SCOPES: readonly string[] = ["companion:read", "companion:write"];

const DEFAULT_ORIGIN: Readonly<Record<Exclude<CompanionTransportMode, "disabled">, string>> = {
  lan_https: "https://guildhouse.local:7443",
  tailscale_https: "https://guildhouse.tailnet.ts.net",
  cloudflare_named_tunnel: "https://guild.example.dev",
};

const DEFAULT_CONFIG: CompanionAuthConfig = {
  transportMode: "disabled",
  bindAddress: null,
  allowedOrigin: null,
  passwordConfigured: false,
  webauthnEnabled: false,
  cloudflareAccessAud: null,
  remoteApprovalPolicy: "low_and_medium_only",
  requireStepUpForHighRisk: true,
};

const TRANSPORT_MODES: ReadonlySet<string> = new Set<CompanionTransportMode>(["disabled", "lan_https", "tailscale_https", "cloudflare_named_tunnel"]);

/** Only non-secret display preferences are restored; daemon-owned flags always start unconfirmed. */
function loadConfig(): CompanionAuthConfig {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_CONFIG;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return DEFAULT_CONFIG;
    const record = parsed as Record<string, unknown>;
    const transportMode = typeof record.transportMode === "string" && TRANSPORT_MODES.has(record.transportMode)
      ? (record.transportMode as CompanionTransportMode)
      : DEFAULT_CONFIG.transportMode;
    const allowedOrigin = typeof record.allowedOrigin === "string" ? record.allowedOrigin : null;
    return { ...DEFAULT_CONFIG, transportMode, allowedOrigin };
  } catch {
    return DEFAULT_CONFIG;
  }
}

/** Public origin a phone should open: the configured allowed origin, else the transport default. */
export function companionOrigin(config: CompanionAuthConfig): string | null {
  if (config.transportMode === "disabled") return null;
  return config.allowedOrigin?.trim() || DEFAULT_ORIGIN[config.transportMode];
}

export const useCompanionConfigStore = create<CompanionConfigStore>()((set, get) => {
  const patch = (fields: Partial<CompanionAuthConfig>): void => set((state) => ({ config: { ...state.config, ...fields } }));
  return {
    config: loadConfig(),
    pairing: null,
    pairingBusy: false,
    setTransportMode: (mode) => {
      patch({ transportMode: mode });
      if (mode === "disabled") set({ pairing: null });
    },
    setAllowedOrigin: (origin) => patch({ allowedOrigin: origin?.trim() ? origin.trim() : null }),
    submitPassphrase: async (passphrase) => {
      const configured = await useGuildStore.getState().setCompanionPassphrase(passphrase);
      if (configured) patch({ passwordConfigured: true });
      return configured;
    },
    setWebauthnEnabled: (enabled) => patch({ webauthnEnabled: enabled }),
    setRequireStepUp: (enabled) => patch({ requireStepUpForHighRisk: enabled }),
    setRemoteApprovalPolicy: (policy) => {
      patch({ remoteApprovalPolicy: policy });
      void useGuildStore.getState().updateSettings({ remoteApprovalPolicy: policy });
    },
    startPairing: async () => {
      if (get().pairingBusy || get().config.transportMode === "disabled") return;
      set({ pairingBusy: true });
      try {
        const challenge = await useGuildStore.getState().createPairingChallenge(PAIRING_SCOPES);
        if (challenge) {
          set({
            pairing: {
              challengeId: challenge.challengeId,
              sixDigitCode: challenge.code,
              pairingUrl: challenge.pairingUrl,
              scopes: challenge.scopes,
              expiresAt: challenge.expiresAtMs,
            },
          });
        }
      } finally {
        set({ pairingBusy: false });
      }
    },
    cancelPairing: () => set({ pairing: null }),
  };
});

useCompanionConfigStore.subscribe((state, previous) => {
  if (state.config === previous.config) return;
  try {
    const { transportMode, allowedOrigin } = state.config;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ transportMode, allowedOrigin }));
  } catch {
    // Storage unavailable — the preference lasts for this session only.
  }
});

/** Effective remote approval policy: persisted `GuildSettings` first, the local config otherwise. */
export function useRemoteApprovalPolicy(): RemoteApprovalPolicy {
  const fromSettings = useGuildStore((state) => state.settings?.remoteApprovalPolicy ?? null);
  const local = useCompanionConfigStore((state) => state.config.remoteApprovalPolicy);
  return fromSettings ?? local;
}

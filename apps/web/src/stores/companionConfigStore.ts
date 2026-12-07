/**
 * Remote Companion configuration view (`CompanionAuthConfig`) plus the live device-pairing challenge.
 *
 * Authority lives in the daemon (P0-05):
 *   · `passwordConfigured` flips only after the daemon acknowledges `set_companion_passphrase`
 *     (Argon2id happens there); the plaintext never leaves the form that collected it.
 *   · Pairing challenges are issued and stored by the daemon (`create_pairing_challenge`); this
 *     store only displays the returned QR URL, code, and expiry - it never invents a challenge.
 *   · Transports without daemon administration (`capabilities.companionAdmin === false`) cannot
 *     change either; the Demo Sandbox simulates both and is badged as such.
 * Non-secret display preferences (transport choice, public origin) persist locally.
 */
import type { CompanionAuthConfig, CompanionTransportMode, RemoteApprovalPolicy } from "@acr/shared-types";
import { create } from "zustand";

import { setDemoRequireStepUp } from "../services/approvalModePolicy";
import { useGuildStore } from "./guildStore";
import type { GuildDataState } from "./guild/types";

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

const STORAGE_KEY = "acr.companion";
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
    setRequireStepUp: (enabled) => {
      setDemoRequireStepUp(enabled);
      patch({ requireStepUpForHighRisk: enabled });
    },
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
    // Storage unavailable - the preference lasts for this session only.
  }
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
 * - On desktop / demo preview: returns `null` (caller reads local preview config when needed).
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
  const local = useCompanionConfigStore((state) => state.config.remoteApprovalPolicy);
  return transportMode === "companion" ? confirmed : (confirmed ?? local);
}

/** Pure wording rules for CLI health: what is wrong, and what the person can do about it. */
import type { HarnessHealth, HarnessInstallState, HarnessKind, HarnessModelOption, HarnessQuotaWindow, HarnessSignInCommand } from "@acr/shared-types";

import type { TranslationKey, TranslationParams } from "../../i18n";
import type { PortraitFamily, ToneName } from "../../ui";

export const HARNESS_FAMILY: Readonly<Record<HarnessKind, PortraitFamily | null>> = { codex: "gpt", claude_code: "claude", acp: "gemini", byok: null };
/** Order shown everywhere, matching the characters' order on the welcome screen. */
export const MANAGED_HARNESSES = ["claude_code", "codex", "acp"] as const satisfies readonly HarnessKind[];

export const HEALTH_TONE: Readonly<Record<HarnessInstallState, ToneName>> = {
  ready: "mint",
  untested_version: "sky",
  signed_out: "gold",
  outdated: "gold",
  handshake_failed: "rose",
  blocked: "rose",
  missing: "neutral",
};

export interface HealthAdvice {
  key: TranslationKey;
  params?: TranslationParams;
  /** The advice is to run the CLI's own sign-in command. */
  signIn?: boolean;
}

export function signInCommand(command: HarnessSignInCommand, path?: string): string {
  if (!path) return command;
  const args = command.slice(command.indexOf(" ") + 1);
  const windows = /^(?:[A-Za-z]:[/\\]|\\\\)/.test(path);
  return windows ? `& '${path.replaceAll("'", "''")}' ${args}` : `'${path.replaceAll("'", "'\"'\"'")}' ${args}`;
}

/** An agent can work with this CLI right now (older/newer versions are visual notices only). */
export function isUsable(health: HarnessHealth | null): boolean {
  return health !== null && (health.state === "ready" || health.state === "untested_version" || health.state === "outdated");
}

export function healthAdvice(health: HarnessHealth): HealthAdvice | null {
  switch (health.state) {
    case "ready":
      return null;
    case "untested_version":
      return {
        key: health.reasonCode === "INVALID_CLI_VERSION" ? "harness.advice.unknown_version" : "harness.advice.untested_version",
        params: { tested: health.testedVersion ?? "" },
      };
    case "signed_out":
      return { key: "harness.advice.signed_out", signIn: true };
    case "outdated":
      return { key: "harness.advice.outdated", params: { minimum: health.minimumVersion ?? "" } };
    case "missing":
      return { key: "harness.advice.missing" };
    case "blocked":
      if (health.executableOverride && health.reasonCode === "PATH_NOT_TRUSTED") return { key: "harness.advice.override" };
      return { key: health.reasonCode === "DACL_UNSAFE" ? "harness.advice.dacl" : health.reasonCode === "PATH_NOT_TRUSTED" ? "harness.advice.path" : "harness.advice.blocked" };
    case "handshake_failed":
      return { key: health.reasonCode === "PROBE_TIMEOUT" ? "harness.advice.timeout" : health.reasonCode === "DRIVER_UNAVAILABLE" ? "harness.advice.driver" : "harness.advice.handshake_failed" };
  }
}

/** "5-hour limit" / "7-day limit", or the CLI's own label when it gives no length. */
export function quotaWindowLabel(quota: HarnessQuotaWindow): { key: TranslationKey; count: number } | { text: string } {
  const minutes = quota.windowMinutes;
  if (minutes === null || minutes < 60) return { text: quota.label };
  if (minutes % 1440 === 0) return { key: "harness.quota.days", count: minutes / 1440 };
  return { key: "harness.quota.hours", count: Math.round(minutes / 60) };
}

export interface ModelHint {
  id: string;
  label: string;
}

/** Claude Code lists "default" beside its models; leaving the model out means the same. */
const CLI_DEFAULT_ID = "default";

/** Models the CLI itself offers first, then ones already used here. */
export function modelHints(health: HarnessHealth | null, used: readonly string[]): ModelHint[] {
  const own = (health?.models ?? []).filter(({ id }) => id !== CLI_DEFAULT_ID).map(({ id, label }) => ({ id, label }));
  const known = new Set(own.map(({ id }) => id));
  const rest = [...new Set(used)].filter((id) => id !== "" && id !== CLI_DEFAULT_ID && !known.has(id)).sort();
  return [...own, ...rest.map((id) => ({ id, label: id }))];
}

/** The model the CLI picks on its own, when it names one. */
export function defaultModelLabel(health: HarnessHealth | null): string | null {
  return health?.models.find(({ id, isDefault }) => isDefault && id !== CLI_DEFAULT_ID)?.label ?? null;
}

export function modelLabel(health: HarnessHealth | null, modelId: string): string {
  return health?.models.find(({ id }) => id === modelId)?.label ?? modelId;
}

/** The level the CLI uses for a model when none is set, when it says so. */
export function defaultEffortOf(health: HarnessHealth | null, modelId: string): string | null {
  return modelOf(health, modelId)?.defaultEffort ?? null;
}

/** The levels the CLI lists for a model. Empty when it lists none; never made up here. */
export function effortHints(health: HarnessHealth | null, modelId: string): string[] {
  return modelOf(health, modelId)?.efforts ?? [];
}

function modelOf(health: HarnessHealth | null, modelId: string): HarnessModelOption | undefined {
  const models = health?.models ?? [];
  return models.find(({ id }) => id === modelId) ?? (modelId === "" ? models.find(({ isDefault }) => isDefault) : undefined);
}

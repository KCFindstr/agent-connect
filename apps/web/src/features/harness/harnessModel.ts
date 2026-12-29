/** Pure wording rules for CLI health: what is wrong, and what the person can do about it. */
import type { AccountQuotaRecord, HarnessHealth, HarnessInstallState, HarnessKind, HarnessModelOption, HarnessQuotaWindow, HarnessSignInCommand } from "@acr/shared-types";

import type { TranslateFn, TranslationKey, TranslationParams } from "../../i18n";
import type { PortraitFamily, ToneName } from "../../ui";
import { harnessOfProvider, mergeQuotaWindows, quotaScopeLabel, windowLength, windowName } from "../stats/quotaMath";

export const HARNESS_FAMILY: Readonly<Record<HarnessKind, PortraitFamily | null>> = { codex: "gpt", claude_code: "claude", acp: "gemini", grok: "grok", byok: null };
/** Order shown everywhere, matching the characters' order on the welcome screen. */
export const MANAGED_HARNESSES = ["claude_code", "codex", "acp", "grok"] as const satisfies readonly HarnessKind[];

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

/** Grok works without its own approval prompts until `[features] support_permission = true` is set. */
export const GROK_PERMISSION_APPROVALS_DISABLED = "GROK_PERMISSION_APPROVALS_DISABLED";

/** A warning a usable CLI still reports (it works, but something about it deserves a look). */
export function harnessAdvisory(health: HarnessHealth | null): TranslationKey | null {
  if (!health || !isUsable(health)) return null;
  if (health.harness === "grok" && health.reasonCode === GROK_PERMISSION_APPROVALS_DISABLED) return "harness.advisory.grokApprovalsDisabled";
  return null;
}

export type QuotaWindowLabel =
  | { key: TranslationKey; count?: number; scope: string | null }
  | { text: string; scope: string | null };

/** "5-hour limit" / "7-day limit" / "Monthly limit", with any model/group scope (e.g. Gemini vs 3rd-party on Agy). */
export function quotaWindowLabel(quota: HarnessQuotaWindow): QuotaWindowLabel {
  const parsed = windowName(quota.label);
  if (parsed.span === "monthly") return { key: "harness.quota.monthly", scope: parsed.limit };
  const minutes = quota.windowMinutes;
  if (minutes === null || minutes < 60) return { text: quota.label, scope: null };
  const scope = parsed.limit;
  if (minutes % 1440 === 0) return { key: "harness.quota.days", count: minutes / 1440, scope };
  return { key: "harness.quota.hours", count: Math.round(minutes / 60), scope };
}

/** Formats a probe quota window label for display, prefixing any distinct model or pool scope. */
export function formatQuotaWindowLabel(t: TranslateFn, quota: HarnessQuotaWindow): string {
  const parsed = quotaWindowLabel(quota);
  const base = "text" in parsed ? parsed.text : t(parsed.key, parsed.count === undefined ? undefined : { count: parsed.count });
  return parsed.scope === null
    ? base
    : t("harness.quota.scoped", { scope: quotaScopeLabel(t, parsed.scope), window: base });
}

/** The limits a CLI's check found, with the newer readings that turns and quota reads brought since. */
export function currentQuotaWindows(health: HarnessHealth, records: readonly AccountQuotaRecord[]): HarnessQuotaWindow[] {
  const newer = mergeQuotaWindows(records.filter(({ provider, observedAt }) => harnessOfProvider(provider) === health.harness && Date.parse(observedAt) > Date.parse(health.checkedAt)));
  return health.quota.map((quota) => {
    const length = quota.windowMinutes === null ? windowLength(quota.label) : quota.windowMinutes * 60_000;
    const { limit } = windowName(quota.label);
    const record = newer.find(({ limitBucket }) => windowName(limitBucket).limit === limit && windowLength(limitBucket) === length);
    return record && record.utilization !== null ? { ...quota, usedPercent: record.utilization * 100, resetsAt: record.resetsAt ?? quota.resetsAt } : quota;
  });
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
  const own = health?.models.find(({ isDefault }) => isDefault);
  if (!own || own.id !== CLI_DEFAULT_ID) return own?.label ?? null;
  return own.resolvedModel === undefined ? null : modelLabel(health, own.resolvedModel);
}

export function modelLabel(health: HarnessHealth | null, modelId: string): string {
  return modelOf(health, modelId)?.label ?? modelId;
}

/** The level the CLI uses for a model when none is set, when it says so. */
export function defaultEffortOf(health: HarnessHealth | null, modelId: string): string | null {
  return modelOf(health, modelId)?.defaultEffort ?? null;
}

const CANONICAL_EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

/**
 * The levels the CLI lists for a model. Listed models keep their exact advertised list (including
 * empty when the model has no thinking levels). For Codex only, custom/preview models absent from
 * `model/list` inherit the union of efforts advertised by Codex's other models, marked unverified.
 */
export function effortHints(health: HarnessHealth | null, modelId: string): string[] {
  const matched = modelOf(health, modelId);
  if (matched) return matched.efforts;
  if (modelId === "" || !health || health.harness !== "codex") return [];
  const seen = new Set<string>();
  const union: string[] = [];
  for (const model of health.models) {
    for (const effort of model.efforts) {
      if (seen.has(effort)) continue;
      seen.add(effort);
      union.push(effort);
    }
  }
  const rank = (level: string): number => {
    const idx = CANONICAL_EFFORT_ORDER.indexOf(level.toLowerCase() as (typeof CANONICAL_EFFORT_ORDER)[number]);
    return idx === -1 ? CANONICAL_EFFORT_ORDER.length : idx;
  };
  return union.sort((a, b) => rank(a) - rank(b));
}

/** True when the offered thinking levels come from the unlisted Codex fallback rather than the model's catalog entry. */
export function effortsUnverified(health: HarnessHealth | null, modelId: string): boolean {
  const matched = modelOf(health, modelId);
  if (matched) return matched.effortsUnverified === true;
  return modelId !== "" && health?.harness === "codex" && effortHints(health, modelId).length > 0;
}

/** The CLI's entry for a model, also when the full id behind an alias (`opus`) is what was set. */
export function modelOf(health: HarnessHealth | null, modelId: string): HarnessModelOption | undefined {
  const models = health?.models ?? [];
  if (modelId === "") return models.find(({ isDefault }) => isDefault);
  return models.find(({ id }) => id === modelId) ?? models.find(({ id, resolvedModel }) => id !== CLI_DEFAULT_ID && resolvedModel === modelId);
}

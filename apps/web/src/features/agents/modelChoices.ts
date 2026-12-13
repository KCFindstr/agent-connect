/** The models and thinking levels a CLI offers, with what an agent has set. */
import type { HarnessKind } from "@acr/shared-types";
import { useMemo } from "react";

import type { TranslationKey } from "../../i18n";
import { en } from "../../i18n";
import { healthFor, useHarnessHealth } from "../../stores";
import type { ModelHint } from "../harness/harnessModel";
import { defaultEffortOf, defaultModelLabel, effortHints, effortsUnverified, modelHints } from "../harness/harnessModel";

export function effortLabelKey(effort: string): TranslationKey | null {
  const key = `agents.effort.${effort.toLowerCase()}`;
  return Object.prototype.hasOwnProperty.call(en, key) ? (key as TranslationKey) : null;
}

export interface ModelChoices {
  /** Whether the CLI has answered at all. */
  known: boolean;
  isListed: (id: string) => boolean;
  models: readonly ModelHint[];
  efforts: readonly string[];
  /** True when the effort list is a Codex fallback for an unlisted model rather than catalog-confirmed. */
  effortsUnverified: boolean;
  /** The model the CLI picks on its own, when it names one. */
  cliDefault: string | null;
  /** The level the CLI uses when none is set, when it says so. */
  defaultEffort: string | null;
  /** A new model drops a level it does not offer. */
  patchFor: (modelId: string) => { modelId: string; effort?: null };
}

export function useModelChoices(harness: HarnessKind, modelId: string, effort: string, used: readonly string[]): ModelChoices {
  const allHealth = useHarnessHealth((state) => state.health);
  const health = healthFor(allHealth, harness);
  const models = useMemo(() => modelHints(health, modelId === "" ? used : [...used, modelId]), [health, used, modelId]);
  const listed = useMemo(() => effortHints(health, modelId), [health, modelId]);
  const unverifiedEfforts = useMemo(() => effortsUnverified(health, modelId), [health, modelId]);
  return {
    known: health !== null,
    isListed: (id) => id === "" || health === null || health.models.some((model) => model.id === id),
    models,
    efforts: effort === "" || listed.includes(effort) ? listed : [...listed, effort],
    effortsUnverified: unverifiedEfforts,
    cliDefault: defaultModelLabel(health),
    defaultEffort: defaultEffortOf(health, modelId),
    patchFor: (next) => {
      if (next === modelId || effort === "" || health === null) return { modelId: next };
      const matched = next === ""
        ? health.models.some((model) => model.isDefault)
        : health.models.some((model) => model.id === next);
      if (!matched) return { modelId: next };
      const offered = effortHints(health, next);
      return { modelId: next, ...(!offered.includes(effort) ? { effort: null } : {}) };
    },
  };
}

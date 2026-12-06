/** Starting model and thinking level per CLI, for the whole guild (Settings) or one project (over the guild's). */
import type { ModelDefault, ModelDefaults } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useRef } from "react";

import { useI18n } from "../../i18n";
import { MANAGED_HARNESSES } from "../harness/harnessModel";
import { AgentSettingsFields } from "./AgentSettingsFields";

const CLI_DEFAULT: ModelDefault = { modelId: "", effort: null };

export interface ModelDefaultsFieldsProps {
  value: ModelDefaults;
  /** What applies where `value` names nothing: the guild's choice under a project. */
  inherited?: ModelDefaults;
  disabled?: boolean;
  onChange: (next: ModelDefaults) => void;
}

export function ModelDefaultsFields({ value, inherited = {}, disabled = false, onChange }: ModelDefaultsFieldsProps): ReactElement {
  const { t } = useI18n();
  // Edits build on the last one sent, so a blur's save and the click that caused it both land
  // even when the saved value hasn't come back yet.
  const latest = useRef(value);
  const shown = useRef(value);
  if (shown.current !== value) {
    shown.current = value;
    latest.current = value;
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {MANAGED_HARNESSES.map((harness) => {
        const base = inherited[harness] ?? CLI_DEFAULT;
        const current = value[harness] ?? base;
        return (
          <fieldset key={harness} disabled={disabled} className="flex min-w-0 flex-col gap-1.5">
            <legend className="pcr-display text-[13px] text-ink">{t(`settings.harness.name.${harness}`)}</legend>
            <AgentSettingsFields
              harness={harness}
              modelId={current.modelId}
              effort={current.effort ?? ""}
              usedModels={[]}
              saveTypedOnCommit
              onChange={(patch) => {
                const next: ModelDefault = { ...(latest.current[harness] ?? base), ...patch };
                const rest = { ...latest.current };
                delete rest[harness];
                // Matching what applies anyway stores nothing, so a later change above still reaches it.
                const same = next.modelId === base.modelId && (next.effort ?? null) === (base.effort ?? null);
                latest.current = same ? rest : { ...rest, [harness]: { modelId: next.modelId, effort: next.effort ?? null } };
                onChange(latest.current);
              }}
            />
          </fieldset>
        );
      })}
    </div>
  );
}

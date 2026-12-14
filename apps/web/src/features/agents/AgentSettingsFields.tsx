/** Model and thinking-level fields of the add and edit forms, filled from the CLI's own lists. */
import type { HarnessKind } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useEffect, useId, useState } from "react";

import { useI18n } from "../../i18n";
import { probeHarnesses, useHarnessHealth } from "../../stores";
import { GuildSelect, GuildTextField, cx, toneClass } from "../../ui";
import { AGENT_LIMITS, isValidEffort, isValidModelId } from "./agentDraft";
import { EffortGlyph, effortTierVariant } from "./EffortGlyph";
import { effortLabelKey, useModelChoices } from "./modelChoices";

const OTHER = "\u0000other";

export interface AgentSettingsFieldsProps {
  modelId: string;
  effort: string;
  harness: HarnessKind;
  /** Models already used here, offered after the CLI's own list. */
  usedModels: readonly string[];
  /** One patch per choice: a new model drops a level it does not offer. Null is the CLI's own level. */
  onChange: (patch: { modelId?: string; effort?: string | null }) => void;
  /** Where every change saves at once, a typed model id is sent only when finished (Enter or leaving the field) and valid. */
  saveTypedOnCommit?: boolean;
}

export function AgentSettingsFields({ modelId, effort, harness, usedModels, onChange, saveTypedOnCommit = false }: AgentSettingsFieldsProps): ReactElement {
  const { t } = useI18n();
  const effortId = useId();
  const { known, models, efforts, effortsUnverified, cliDefault, defaultEffort, patchFor } = useModelChoices(harness, modelId, effort, usedModels);
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState(modelId);
  useEffect(() => {
    if (useHarnessHealth.getState().health === null) void probeHarnesses(false);
  }, []);
  useEffect(() => setDraft(modelId), [modelId]);
  const choose = (value: string): void => {
    setTyping(value === OTHER);
    if (value === OTHER) return;
    onChange(patchFor(value));
  };
  const typed = draft.trim();
  const commitTyped = (): void => {
    if (saveTypedOnCommit && typed !== modelId && isValidModelId(typed)) onChange(patchFor(typed));
  };
  return (
    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-2">
        <GuildSelect<string>
          size="sm"
          label={t("agents.field.model")}
          value={typing ? OTHER : modelId}
          options={[
            { value: "", label: cliDefault === null ? t("agents.field.model.default") : t("agents.field.model.defaultIs", { model: cliDefault }) },
            ...models.map(({ id, label }) => ({ value: id, label })),
            { value: OTHER, label: t("agents.field.model.other") },
          ]}
          onChange={choose}
        />
        {typing ? (
          <GuildTextField
            size="sm"
            mono
            autoFocus
            label={t("agents.field.model.id")}
            value={draft}
            maxLength={AGENT_LIMITS.modelId}
            autoComplete="off"
            spellCheck={false}
            onValueChange={(value) => {
              setDraft(value);
              if (!saveTypedOnCommit) onChange({ modelId: value.trim() });
            }}
            onEnter={commitTyped}
            onBlur={commitTyped}
            error={isValidModelId(typed) ? null : t("agents.field.model.invalid")}
          />
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span id={effortId} className="flex items-center gap-1.5 pcr-display text-[13px] text-ink-soft">
          <span>{t("agents.field.effort")}</span>
          {effortsUnverified && efforts.length > 0 ? (
            <span className="font-sans text-[11px] font-normal text-ink-muted" title={t("agents.effort.unverifiedHint")}>
              {t("agents.field.model.unverified")}
            </span>
          ) : null}
        </span>
        <div role="radiogroup" aria-labelledby={effortId} className="flex min-w-0 flex-wrap gap-1.5 py-1">
          {["", ...efforts].map((level) => {
            const key = level === "" ? ("agents.effort.default" as const) : effortLabelKey(level);
            const selected = level === effort;
            const shown = level === "" ? defaultEffort : level;
            const tier = level === "" ? null : effortTierVariant(level);
            return (
              <button
                key={level}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => onChange({ effort: level === "" ? null : level })}
                className={cx(
                  "pcr-badge",
                  tier === null ? toneClass(selected ? "gold" : "neutral") : toneClass(tier === "ultra" ? "rose" : "lavender"),
                  selected ? "pcr-badge--solid pcr-text-outline" : "pcr-badge--outline",
                  tier === "ultra" && "pcr-effort-chip pcr-effort-ultra",
                  tier === "persistent" && "pcr-effort-chip pcr-effort-persistent",
                )}
              >
                {shown === null || (selected && tier === null) ? null : (
                  <EffortGlyph level={shown} size={12} inverted={selected && tier !== null} />
                )}
                {key === null ? level : t(key)}
              </button>
            );
          })}
        </div>
        {efforts.length === 0 ? <p className="text-[12px] leading-snug text-ink-muted">{t(!known ? "agents.effort.unknown" : "agents.effort.none")}</p> : null}
        {isValidEffort(effort === "" ? null : effort) ? null : <p className="text-[12px] font-bold text-rose-deep">{t("agents.field.model.invalid")}</p>}
      </div>
    </div>
  );
}

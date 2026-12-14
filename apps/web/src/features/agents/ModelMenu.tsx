/** One list for the model and its thinking level, filled from what the CLI offers. Every choice is saved at once. */
import type { HarnessKind } from "@acr/shared-types";
import { Check } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useState } from "react";

import { useI18n } from "../../i18n";
import { probeHarnesses, useHarnessHealth } from "../../stores";
import { GuildButton, GuildTextField, cx } from "../../ui";
import { AGENT_LIMITS, isValidModelId } from "./agentDraft";
import { EffortGlyph, effortTierVariant } from "./EffortGlyph";
import { effortLabelKey, useModelChoices } from "./modelChoices";

export interface ModelMenuProps {
  modelId: string;
  effort: string;
  harness: HarnessKind;
  usedModels: readonly string[];
  onChange: (patch: { modelId?: string; effort?: string | null }) => void;
}

export function ModelMenu({ modelId, effort, harness, usedModels, onChange }: ModelMenuProps): ReactElement {
  const { t } = useI18n();
  const modelTitle = useId();
  const effortTitle = useId();
  const { known, models, isListed, efforts, effortsUnverified, cliDefault, defaultEffort, patchFor } = useModelChoices(harness, modelId, effort, usedModels);
  const [typed, setTyped] = useState<string | null>(null);
  useEffect(() => {
    if (useHarnessHealth.getState().health === null) void probeHarnesses(false);
  }, []);
  const typedId = typed?.trim() ?? "";
  const useTyped = (): void => {
    if (typedId === "" || !isValidModelId(typedId)) return;
    onChange(patchFor(typedId));
    setTyped(null);
  };

  return (
    <div className="flex min-w-0 flex-col">
      <p id={modelTitle} className="pcr-menu-title">
        {t("agents.field.model")}
      </p>
      <div role="radiogroup" aria-labelledby={modelTitle} className="pcr-scroll flex max-h-[min(17rem,45dvh)] min-w-0 flex-col overflow-y-auto">
        {[{ id: "", label: cliDefault === null ? t("agents.field.model.default") : t("agents.field.model.defaultIs", { model: cliDefault }) }, ...models].map(({ id, label }) => (
          <button key={id} type="button" role="radio" aria-checked={id === modelId} onClick={() => onChange(patchFor(id))} className="pcr-menu-item min-h-8 flex-none text-[13px]">
            <span className="min-w-0 flex-1 truncate" title={id || label}>{label}</span>
            {known && !isListed(id) ? <span className="text-[11px] text-ink-muted">{t("agents.field.model.unverified")}</span> : null}
            <span className="pcr-menu-check" aria-hidden="true">
              {id === modelId ? <Check size={16} strokeWidth={2.6} /> : null}
            </span>
          </button>
        ))}
        {typed === null ? (
          <button type="button" onClick={() => setTyped(modelId)} className="pcr-menu-item min-h-8 flex-none text-[13px] text-ink-muted">
            {t("agents.field.model.other")}
          </button>
        ) : (
          <div className="flex min-w-0 items-end gap-2 px-2.5 py-1.5">
            <GuildTextField
              size="sm"
              mono
              autoFocus
              className="min-w-0 flex-1"
              label={t("agents.field.model.id")}
              value={typed}
              maxLength={AGENT_LIMITS.modelId}
              autoComplete="off"
              spellCheck={false}
              onValueChange={setTyped}
              onEnter={useTyped}
              error={isValidModelId(typedId) ? null : t("agents.field.model.invalid")}
            />
            <GuildButton size="sm" variant="gold" disabled={typedId === "" || !isValidModelId(typedId)} onClick={useTyped}>
              {t("agents.field.model.use")}
            </GuildButton>
          </div>
        )}
      </div>
      {efforts.length === 0 ? null : (
        <div className="mt-1.5 flex min-w-0 flex-col border-t border-gold/40 pt-1">
          <p id={effortTitle} className="pcr-menu-title flex items-center justify-between gap-2">
            <span>{t("agents.field.effort")}</span>
            {effortsUnverified ? (
              <span className="text-[11px] font-normal text-ink-muted" title={t("agents.effort.unverifiedHint")}>
                {t("agents.field.model.unverified")}
              </span>
            ) : null}
          </p>
          <div role="radiogroup" aria-labelledby={effortTitle} className="flex min-w-0 flex-wrap gap-1 px-1.5 pb-1.5">
            {["", ...efforts].map((level) => {
              const key = level === "" ? null : effortLabelKey(level);
              const name = level === "" ? t("agents.effort.default") : key === null ? level : t(key);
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
                    "inline-flex h-6.5 items-center gap-1.5 rounded-lg border-[1.5px] px-2 text-[12px] leading-none font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky",
                    tier === null && (selected ? "border-gold-deep bg-vellum text-ink" : "border-gold/40 text-ink-soft hover:border-gold hover:text-ink"),
                    tier === "ultra" && "pcr-effort-chip pcr-effort-ultra",
                    tier === "persistent" && "pcr-effort-chip pcr-effort-persistent",
                  )}
                >
                  {shown === null ? null : <EffortGlyph level={shown} size={13} inverted={selected && tier !== null} />}
                  {name}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

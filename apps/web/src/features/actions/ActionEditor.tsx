/** Form for one project quest: prompts for one or more agents, sent in order. */
import type { ActionFields, ActionInput, ActionStep, ProjectPod, SeatInstance } from "@acr/shared-types";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import type { ReactElement } from "react";
import { Fragment, useMemo } from "react";

import { useI18n } from "../../i18n";
import { GuildButton, GuildSelect, GuildTextField, cx } from "../../ui";
import { handleListKey } from "../shared/listEditing";
import { familyName } from "../stats/ledgerMeta";
import { ACTION_LIMITS, emptyStep, inputReference, keyError, movedSteps, targetChoices, targetOf, targetValue } from "./actionModel";

const TEXTAREA =
  "min-h-[4.5rem] w-full resize-y rounded-xl border-2 border-gold bg-parchment-elevated px-2.5 py-1.5 text-[13px] text-ink outline-none placeholder:text-ink-muted focus-visible:ring-[3px] focus-visible:ring-sky/40";

function replaceAt<T>(list: readonly T[], index: number, patch: Partial<T>): T[] {
  return list.map((item, position) => (position === index ? { ...item, ...patch } : item));
}

function without<T>(list: readonly T[], index: number): T[] {
  return list.filter((_, position) => position !== index);
}

export interface ActionEditorProps {
  pod: ProjectPod;
  seats: readonly SeatInstance[];
  fields: ActionFields;
  onChange: (fields: ActionFields) => void;
}

export function ActionEditor({ pod, seats, fields, onChange }: ActionEditorProps): ReactElement {
  const { t } = useI18n();
  const { steps, inputs } = fields;
  const choices = useMemo(() => targetChoices(seats, pod.id), [seats, pod.id]);
  const change = (patch: Partial<ActionFields>): void => onChange({ ...fields, ...patch });
  const setStep = (index: number, patch: Partial<ActionStep>): void => change({ steps: replaceAt(steps, index, patch) });
  const setInput = (index: number, patch: Partial<ActionInput>): void => change({ inputs: replaceAt(inputs, index, patch) });
  const removeStep = (index: number): void => change({ steps: without(steps, index).map((step, position) => (position === 0 ? { ...step, waitForPrevious: false } : step)) });
  const targets = [
    { value: "lead", label: t("actions.target.lead") },
    { value: "project_talk", label: t("actions.target.projectTalk") },
    ...choices.families.map((family) => ({ value: `family:${family}`, label: t("actions.target.family", { family: familyName(family) }) })),
    ...choices.seats.map((seat) => ({ value: `seat:${seat.seatId}`, label: seat.displayName })),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <GuildTextField autoFocus label={t("actions.field.name")} value={fields.name} maxLength={ACTION_LIMITS.name} onValueChange={(name) => change({ name })} />
      <ol aria-label={t("actions.steps")} className="flex min-w-0 flex-col gap-2">
        {steps.map((step, index) => {
          const value = targetValue(step.target);
          const n = index + 1;
          return (
            <li key={index} className="flex min-w-0 flex-col gap-1.5 rounded-2xl border-2 border-gold/40 bg-vellum/40 p-2">
              <div className="flex min-w-0 items-center gap-1">
                <span className="pcr-display w-5 flex-none text-center text-[13px] text-ink-muted" aria-hidden="true">
                  {n}
                </span>
                <GuildSelect<string>
                  size="sm"
                  className="me-auto min-w-0 max-w-[20rem] flex-1"
                  aria-label={t("actions.step.target", { n })}
                  value={value}
                  options={targets.some((target) => target.value === value) ? targets : [...targets, { value, label: t("actions.target.gone") }]}
                  onChange={(next) => setStep(index, { target: targetOf(next) })}
                />
                {steps.length > 1 ? (
                  <>
                    <GuildButton size="xs" variant="ghost" iconOnly disabled={index === 0} className={cx(index === 0 && "invisible")} aria-label={t("actions.step.moveUp", { n })} title={t("actions.step.moveUp", { n })} onClick={() => change({ steps: movedSteps(steps, index, -1) })}>
                      <ArrowUp />
                    </GuildButton>
                    <GuildButton size="xs" variant="ghost" iconOnly disabled={index === steps.length - 1} className={cx(index === steps.length - 1 && "invisible")} aria-label={t("actions.step.moveDown", { n })} title={t("actions.step.moveDown", { n })} onClick={() => change({ steps: movedSteps(steps, index, 1) })}>
                      <ArrowDown />
                    </GuildButton>
                    <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("actions.step.remove", { n })} title={t("actions.step.remove", { n })} onClick={() => removeStep(index)}>
                      <Trash2 />
                    </GuildButton>
                  </>
                ) : null}
              </div>
              <textarea
                aria-label={t("actions.step.text", { n })}
                placeholder={t("actions.step.placeholder")}
                value={step.text}
                maxLength={ACTION_LIMITS.text}
                onChange={(event) => setStep(index, { text: event.target.value })}
                onKeyDown={(event) => void handleListKey(event)}
                className={TEXTAREA}
              />
              {index > 0 ? (
                <label className="flex w-fit cursor-pointer items-center gap-2 px-0.5 text-[12.5px] text-ink-soft">
                  <input type="checkbox" className="size-4 flex-none cursor-pointer accent-oak" checked={step.waitForPrevious} onChange={(event) => setStep(index, { waitForPrevious: event.target.checked })} />
                  {t("actions.step.wait")}
                </label>
              ) : null}
            </li>
          );
        })}
        {steps.length < ACTION_LIMITS.steps ? (
          <li>
            <GuildButton size="xs" variant="ghost" leadingIcon={<Plus />} onClick={() => change({ steps: [...steps, emptyStep()] })}>
              {t("actions.step.add")}
            </GuildButton>
          </li>
        ) : null}
      </ol>
      <div className="flex min-w-0 flex-col gap-2">
        {inputs.length > 0 ? (
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-1.5">
            {(["key", "label", "default"] as const).map((column) => (
              <span key={column} aria-hidden="true" className="px-1 text-[12px] font-semibold text-ink-soft">
                {t(`actions.input.${column}`)}
              </span>
            ))}
            <span aria-hidden="true" />
            {inputs.map((input, index) => {
              const problem = keyError(input, inputs);
              return (
                <Fragment key={index}>
                  <GuildTextField
                    size="sm"
                    mono
                    aria-label={t("actions.input.key")}
                    value={input.key}
                    maxLength={ACTION_LIMITS.key}
                    description={problem === null ? inputReference(input.key) : undefined}
                    error={problem === null || input.key === "" ? null : t(`actions.input.key.${problem}`)}
                    onValueChange={(key) => setInput(index, { key })}
                  />
                  <GuildTextField size="sm" aria-label={t("actions.input.label")} value={input.label} maxLength={ACTION_LIMITS.label} onValueChange={(label) => setInput(index, { label })} />
                  <GuildTextField size="sm" aria-label={t("actions.input.default")} value={input.defaultValue} maxLength={ACTION_LIMITS.value} onValueChange={(defaultValue) => setInput(index, { defaultValue })} />
                  <GuildButton size="xs" variant="ghost" iconOnly className="mt-1" aria-label={t("actions.input.remove")} title={t("actions.input.remove")} onClick={() => change({ inputs: without(inputs, index) })}>
                    <Trash2 />
                  </GuildButton>
                </Fragment>
              );
            })}
          </div>
        ) : null}
        {inputs.length < ACTION_LIMITS.inputs ? (
          <GuildButton size="xs" variant="ghost" leadingIcon={<Plus />} className="self-start" onClick={() => change({ inputs: [...inputs, { key: "", label: "", defaultValue: "" }] })}>
            {t("actions.input.add")}
          </GuildButton>
        ) : null}
      </div>
    </div>
  );
}

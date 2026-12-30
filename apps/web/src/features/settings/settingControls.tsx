/** One control per kind of setting. Typed values save when the field is left or Enter is pressed. */
import type { HarnessKind, SettingSpec, SettingValue } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import { useI18n } from "../../i18n";
import { probeHarnesses, sameSettingValue, useHarnessHealth } from "../../stores";
import { GuildSegments, GuildSelect, GuildTextField, GuildToggle } from "../../ui";
import { EffortChips } from "../agents/EffortChips";
import { isValidModelId } from "../agents/agentDraft";
import { useModelChoices } from "../agents/modelChoices";
import { ChoiceCards } from "../shared/ChoiceCards";
import { ChoiceChips } from "../shared/ChoiceChips";
import { handleListKey } from "../shared/listEditing";
import { CommandControl, FolderControl, FoldersControl, TagsControl } from "./listControls";
import { LadderControl, NumberControl, ZonesControl } from "./numberControls";
import { cardFace, chipFace, lookOf } from "./settingLooks";
import { choiceText, noneText, valueText } from "./settingText";
import { useDraft, useSaveOnLeave } from "./useSettled";

/** Everything a row needs to show and change one setting, wherever it is stored. */
export interface SettingBinding {
  spec: SettingSpec;
  /** The row's name, for controls without a visible label of their own. */
  label: string;
  /** What applies now. */
  value: SettingValue;
  /** Its own choice is stored, so there is something to go back from. */
  changed: boolean;
  /** The guild-wide value a CLI follows while it has no choice of its own. */
  inherited?: SettingValue;
  disabled: boolean;
  disabledReason?: string;
  set: (value: SettingValue) => void;
  reset: () => void;
  /** Choices to offer when they depend on this computer. */
  choices?: readonly string[];
  choiceLabel?: (choice: string) => string;
  /** What a choice does, shown on its card. */
  choiceHint?: (choice: string) => string | null;
}

export interface ControlProps {
  id: string;
  binding: SettingBinding;
}

const FOLLOW = "\u0000follow";
const OTHER = "\u0000other";
const NONE = "";

function SwitchControl({ id, binding }: ControlProps): ReactElement {
  return <GuildToggle id={id} size="sm" tone="sky" checked={binding.value === true} disabled={binding.disabled} onChange={binding.set} />;
}

/** Side by side up to this many CJK characters, in a menu beyond it. */
const SEGMENTS_WIDTH = 20;

function textWidth(text: string): number {
  return [...text].reduce((width, char) => width + (char.charCodeAt(0) > 0xff ? 1 : 0.55), 0);
}

/** Choices, and on or off where a CLI can also follow the general setting. */
function ChoiceControl({ id, binding }: ControlProps): ReactElement {
  const { t } = useI18n();
  const { spec, label, value, changed, inherited, disabled, set, reset, choices = spec.choices ?? [], choiceHint } = binding;
  const look = lookOf(spec.key);
  const isSwitch = spec.kind === "switch";
  const follows = spec.inherits !== undefined;
  const labelOf = (choice: string): string => (isSwitch ? t(choice === "true" ? "setting.on" : "setting.off") : (binding.choiceLabel?.(choice) ?? choiceText(t, spec.key, choice)));
  const known = isSwitch ? ["true", "false"] : choices.includes(String(value)) ? choices : [...choices, String(value)];
  const items = [
    ...(follows ? [{ value: FOLLOW, label: t("setting.follow", { value: typeof inherited === "string" ? labelOf(inherited) : valueText(t, spec.key, inherited) }) }] : []),
    ...known.map((choice) => ({ value: choice, label: labelOf(choice) })),
  ];
  const current = follows && !changed ? FOLLOW : String(value);
  const onChange = (next: string): void => (next === FOLLOW ? reset() : set(isSwitch ? next === "true" : next));
  if (look === "ladder") return <LadderControl id={id} binding={binding} />;
  if (look === "cards") {
    return (
      <ChoiceCards
        label={label}
        value={current}
        disabled={disabled}
        onChange={onChange}
        choices={items.map((item) => ({ value: item.value, title: item.label, description: choiceHint?.(item.value) ?? null, ...cardFace(spec.key, item.value) }))}
      />
    );
  }
  if (look === "chips") {
    return (
      <ChoiceChips
        aria-label={label}
        value={current}
        disabled={disabled}
        onChange={onChange}
        items={items.map((item) => {
          const face = chipFace(spec.key, item.value === FOLLOW ? String(inherited) : item.value);
          return { ...item, ...(item.value === FOLLOW ? { glyph: face.glyph } : face) };
        })}
      />
    );
  }
  if (items.length <= 5 && textWidth(items.map((item) => item.label).join("")) <= SEGMENTS_WIDTH) {
    return <GuildSegments aria-label={label} items={items} value={current} disabled={disabled} onChange={onChange} />;
  }
  return <GuildSelect<string> id={id} size="sm" value={current} disabled={disabled} className="max-w-full" options={items} onChange={onChange} />;
}

function TextControl({ id, binding }: ControlProps): ReactElement {
  const { t } = useI18n();
  const { spec, value, disabled, set } = binding;
  const stored = typeof value === "string" ? value : "";
  const [draft, setDraft] = useDraft(stored);
  const commit = useSaveOnLeave(draft, () => {
    const text = draft.trim();
    setDraft(text);
    if (text !== stored) set(text === "" && spec.nullable ? null : text);
  });
  return (
    <GuildTextField
      id={id}
      size="sm"
      value={draft}
      disabled={disabled}
      placeholder={spec.nullable || spec.default === "" ? noneText(t, spec.key) : undefined}
      autoComplete="off"
      spellCheck={false}
      onValueChange={setDraft}
      onEnter={commit}
      onBlur={commit}
      className="w-56 max-w-full"
    />
  );
}

function LongTextControl({ id, binding }: ControlProps): ReactElement {
  const { t } = useI18n();
  const { spec, value, disabled, set } = binding;
  const stored = typeof value === "string" ? value : "";
  const [draft, setDraft] = useDraft(stored);
  const commit = useSaveOnLeave(draft, () => {
    if (draft !== stored) set(draft);
  });
  return (
    <textarea
      id={id}
      rows={3}
      value={draft}
      disabled={disabled}
      placeholder={noneText(t, spec.key)}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => void handleListKey(event)}
      onBlur={commit}
      className="w-full min-w-0 resize-y rounded-xl border-2 border-gold bg-parchment-elevated px-2.5 py-1.5 text-[13px] leading-snug text-ink outline-none placeholder:text-ink-muted focus-visible:border-gold-deep focus-visible:ring-[3px] focus-visible:ring-sky/40 disabled:opacity-60"
    />
  );
}

const NO_MODELS: readonly string[] = [];

export interface ModelSelectProps {
  id: string;
  harness: HarnessKind;
  /** Empty follows `none`. */
  modelId: string;
  effort: string;
  none: string;
  disabled: boolean;
  onChange: (patch: { modelId: string; effort?: null }) => void;
}

/** The models this CLI offers, plus a typed id. */
export function ModelSelect({ id, harness, modelId, effort, none, disabled, onChange }: ModelSelectProps): ReactElement {
  const { t } = useI18n();
  const { models, patchFor } = useModelChoices(harness, modelId, effort, NO_MODELS);
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useDraft(modelId);
  useEffect(() => {
    if (useHarnessHealth.getState().health === null) void probeHarnesses(false);
  }, []);
  const commit = (): void => {
    const typed = draft.trim();
    if (typed !== "" && typed !== modelId && isValidModelId(typed)) onChange(patchFor(typed));
    if (isValidModelId(typed)) setTyping(false);
  };
  if (typing) {
    return (
      <GuildTextField
        id={id}
        size="sm"
        mono
        autoFocus
        aria-label={t("agents.field.model.id")}
        placeholder={t("agents.field.model.id")}
        value={draft}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        onValueChange={setDraft}
        onEnter={commit}
        onBlur={commit}
        error={isValidModelId(draft.trim()) ? null : t("agents.field.model.invalid")}
        className="w-56 max-w-full"
      />
    );
  }
  return (
    <GuildSelect<string>
      id={id}
      size="sm"
      value={modelId}
      disabled={disabled}
      className="max-w-full"
      options={[{ value: NONE, label: none }, ...models.map((model) => ({ value: model.id, label: model.label })), { value: OTHER, label: t("agents.field.model.other") }]}
      onChange={(next) => (next === OTHER ? setTyping(true) : onChange(patchFor(next)))}
    />
  );
}

export interface EffortChoicesProps extends Omit<ModelSelectProps, "id" | "onChange"> {
  label: string;
  /** Without a level of its own the model uses its default one, rather than another setting. */
  usesDefault?: boolean;
  onChange: (effort: string | null) => void;
}

/** The thinking levels of this model, as the badges they are everywhere else. */
export function EffortChoices({ label, harness, modelId, effort, none, usesDefault = false, disabled, onChange }: EffortChoicesProps): ReactElement {
  const { efforts, defaultEffort } = useModelChoices(harness, modelId, effort, NO_MODELS);
  return <EffortChips aria-label={label} efforts={efforts} effort={effort} none={none} defaultEffort={usesDefault ? defaultEffort : null} disabled={disabled || efforts.length === 0} onChange={onChange} />;
}

function ModelControl({ id, binding }: ControlProps): ReactElement | null {
  const { t } = useI18n();
  const { spec, value, disabled, set } = binding;
  if (spec.harness === null) return null;
  return <ModelSelect id={id} harness={spec.harness} modelId={typeof value === "string" ? value : ""} effort="" none={noneText(t, spec.key)} disabled={disabled} onChange={({ modelId }) => set(modelId === "" ? null : modelId)} />;
}

/** `modelId` is the model chosen next to it, which decides the levels on offer. */
function EffortControl({ binding, modelId }: ControlProps & { modelId: string }): ReactElement | null {
  const { t } = useI18n();
  const { spec, label, value, disabled, set } = binding;
  if (spec.harness === null) return null;
  return <EffortChoices label={label} harness={spec.harness} modelId={modelId} effort={typeof value === "string" ? value : ""} none={noneText(t, spec.key)} disabled={disabled} onChange={set} />;
}

export function SettingControl({ id, binding, modelId = "" }: ControlProps & { modelId?: string }): ReactElement | null {
  const look = lookOf(binding.spec.key);
  switch (binding.spec.kind) {
    case "switch":
      return binding.spec.inherits === undefined ? <SwitchControl id={id} binding={binding} /> : <ChoiceControl id={id} binding={binding} />;
    case "choice":
      return <ChoiceControl id={id} binding={binding} />;
    case "number":
      return <NumberControl id={id} binding={binding} />;
    case "numbers":
      return <ZonesControl id={id} binding={binding} />;
    case "text":
      return look === "command" ? <CommandControl id={id} binding={binding} /> : <TextControl id={id} binding={binding} />;
    case "long_text":
      return <LongTextControl id={id} binding={binding} />;
    case "list":
      return look === "folders" ? <FoldersControl id={id} binding={binding} /> : <TagsControl id={id} binding={binding} />;
    case "folder":
      return <FolderControl id={id} binding={binding} />;
    case "model":
      return <ModelControl id={id} binding={binding} />;
    case "effort":
      return <EffortControl id={id} binding={binding} modelId={modelId} />;
  }
}

/** Stores nothing when the choice is the default anyway, so a later default still reaches it. */
export function storesChoice(spec: SettingSpec, value: SettingValue): boolean {
  return spec.inherits !== undefined || !sameSettingValue(value, spec.default);
}

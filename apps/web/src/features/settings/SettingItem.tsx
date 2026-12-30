/** Shows one setting by name, wherever it is stored: on the daemon, on this device, or in a store of its own. */
import type { HarnessKind, SettingSpec, SettingValue } from "@acr/shared-types";
import type { ReactElement, ReactNode } from "react";
import { useId } from "react";

import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import {
  DEVICE_PREF_SPECS,
  findSettingSpec,
  healthFor,
  isDevicePrefKey,
  resetDevicePref,
  sameSettingValue,
  setDevicePref,
  storedSettingValue,
  useDevicePrefs,
  useGuildStore,
  useHarnessHealth,
} from "../../stores";
import type { DevicePrefKey } from "../../stores";
import { approvalChoices, approvalEffectText, smartApprovalOf } from "../shared/approvalModes";
import type { BoundRow, RowContext } from "./boundRows";
import { BOUND_ROWS } from "./boundRows";
import type { CustomRow } from "./customRows";
import { CUSTOM_ROWS } from "./customRows";
import { ConfirmSwitchTile } from "./ConfirmSwitchTile";
import type { SettingBinding } from "./settingControls";
import { SettingControl, storesChoice } from "./settingControls";
import { SettingRow } from "./SettingRow";
import { TILE_ICONS, isTileSetting, isWideSetting } from "./settingLooks";
import { SETTING_CONFIRM, SETTING_SHOWN_WHEN } from "./settingsLayout";
import { rangeText, settingHint, settingLabel } from "./settingText";
import type { ApprovalMode, GuildSettings } from "@acr/shared-types";

/** What each CLI does under an approval mode, for one CLI or for all of them. */
function useApprovalHint(mode: SettingValue, harness: HarnessKind | null): ReactNode {
  const { t, locale } = useI18n();
  const health = useHarnessHealth((state) => state.health);
  const namesByEffect = new Map<string, string[]>();
  for (const cli of health ?? []) {
    if (harness !== null && cli.harness !== harness) continue;
    const text = approvalEffectText(cli, mode as ApprovalMode, t, locale);
    if (text) namesByEffect.set(text, [...(namesByEffect.get(text) ?? []), t(`settings.harness.name.${cli.harness}`)]);
  }
  if (namesByEffect.size === 0) return null;
  // Names only matter when the CLIs differ.
  if (namesByEffect.size === 1) return [...namesByEffect.keys()][0];
  const list = new Intl.ListFormat(locale, { type: "unit" });
  return [...namesByEffect].map(([text, names]) => <span className="block" key={text}>{`${list.format(names)} · ${text}`}</span>);
}

function useApprovalChoices(harness: HarnessKind | null, current: SettingValue): readonly ApprovalMode[] {
  const health = useHarnessHealth((state) => state.health);
  const smart = harness === null ? ((health ?? []).map(smartApprovalOf).find((offer) => offer?.available === true) ?? null) : smartApprovalOf(healthFor(health, harness));
  return approvalChoices(smart, current as ApprovalMode);
}

function BindingRow({ binding, hint, modelId }: { binding: SettingBinding; hint?: ReactNode; modelId?: string }): ReactElement {
  const { t, locale } = useI18n();
  const id = useId();
  const { spec, label, changed } = binding;
  const applies = spec.applies === "next_session" && spec.key.startsWith("remote.") ? "next_connection" : spec.applies;
  const note = changed && applies !== "now" ? t(`setting.applies.${applies}`) : null;
  if (isTileSetting(spec)) {
    const ask = SETTING_CONFIRM[spec.key];
    return <ConfirmSwitchTile confirm={ask === undefined ? null : { title: t(ask.title), body: t(ask.body), action: t(ask.action) }} id={id} icon={TILE_ICONS[spec.key]} label={label} hint={hint} note={note} checked={binding.value === true} disabled={binding.disabled} disabledReason={binding.disabledReason} onChange={binding.set} />;
  }
  return (
    <SettingRow
      htmlFor={id}
      label={label}
      hint={hint}
      aside={rangeText(t, spec, locale)}
      note={note}
      wide={isWideSetting(spec)}
      disabled={binding.disabled}
      disabledReason={binding.disabledReason}
      resetLabel={spec.inherits === undefined ? undefined : t("setting.reset.inherit")}
      onReset={changed && spec.inherits === undefined ? binding.reset : null}
    >
      <SettingControl id={id} binding={binding} modelId={modelId} />
    </SettingRow>
  );
}

function inheritedValue(settings: GuildSettings | null, spec: SettingSpec, specs: readonly SettingSpec[]): SettingValue {
  if (spec.inherits === "defaultApprovalMode") return settings?.defaultApprovalMode ?? "manual";
  if (spec.inherits === undefined) return spec.default;
  return storedSettingValue(settings, spec.inherits, null) ?? findSettingSpec(specs, spec.inherits, null)?.default ?? spec.default;
}

function DaemonRow({ spec, specs }: { spec: SettingSpec; specs: readonly SettingSpec[] }): ReactElement {
  const { t } = useI18n();
  const { key, harness } = spec;
  const settings = useGuildStore((state) => state.settings);
  const canEdit = useGuildStore((state) => state.capabilities.settingsEdit);
  const remote = useGuildStore((state) => state.transportMode === "companion");
  const patchSettings = useGuildStore((state) => state.patchSettings);
  const stored = storedSettingValue(settings, key, harness);
  const inherited = inheritedValue(settings, spec, specs);
  const value = stored === undefined ? inherited : stored;
  const reset = (): void => void patchSettings({ harness, reset: [key] });
  const isApproval = key === "seat.approvalMode";
  const approvals = useApprovalChoices(harness, value);
  const effects = useApprovalHint(value, harness);
  const held = spec.localOnly === true && remote;
  // The thinking levels on offer belong to the model chosen in the row above.
  const sideModel = storedSettingValue(settings, "btw.model", harness);
  return (
    <BindingRow
      hint={isApproval ? effects : settingHint(t, key)}
      modelId={key === "btw.effort" && typeof sideModel === "string" ? sideModel : ""}
      binding={{
        spec,
        label: settingLabel(t, key),
        value,
        changed: stored !== undefined,
        inherited: spec.inherits === undefined ? undefined : inherited,
        disabled: settings === null || !canEdit || held,
        disabledReason: held ? t("setting.localOnly") : undefined,
        choices: isApproval ? approvals : undefined,
        set: (next) => (storesChoice(spec, next) ? void patchSettings({ harness, set: { [key]: next } }) : reset()),
        reset,
      }}
    />
  );
}

function DeviceRow({ name }: { name: DevicePrefKey }): ReactElement {
  const { t } = useI18n();
  const spec = DEVICE_PREF_SPECS[name];
  const stored = useDevicePrefs((state) => state.changed[name]);
  return (
    <BindingRow
      hint={settingHint(t, name)}
      binding={{ spec, label: settingLabel(t, name), value: stored === undefined ? spec.default : stored, changed: stored !== undefined, disabled: false, set: (value) => setDevicePref(name, value), reset: () => resetDevicePref(name) }}
    />
  );
}

function ExistingRow({ row }: { row: BoundRow }): ReactElement {
  const { t, locale } = useI18n();
  const { value, set, disabled = false, choices } = row.useValue();
  const { spec, choiceLabel, choiceHint } = row;
  const isApproval = spec.key === "guild.approvalMode";
  const approvals = useApprovalChoices(null, value);
  const effects = useApprovalHint(value, null);
  return (
    <BindingRow
      hint={isApproval ? effects : row.hint === undefined ? null : t(row.hint)}
      binding={{
        spec,
        label: t(row.label),
        value,
        changed: row.keepsOwn !== true && !sameSettingValue(value, spec.default),
        disabled,
        set,
        reset: () => set(spec.default),
        choices: isApproval ? approvals : choices,
        choiceLabel: choiceLabel === undefined ? undefined : (choice) => choiceLabel(t, choice, locale),
        choiceHint: choiceHint === undefined ? undefined : (choice) => t(choiceHint(choice)),
      }}
    />
  );
}

function OwnRow({ row, harness }: { row: Extract<CustomRow, { Tile?: undefined }>; harness: HarnessKind | null }): ReactElement {
  const { t } = useI18n();
  const id = useId();
  const { label, hint, wide, Control, edits = [] } = row;
  const changed = useGuildStore((state) => state.capabilities.settingsEdit && edits.some((key) => storedSettingValue(state.settings, key, null) !== undefined));
  const patchSettings = useGuildStore((state) => state.patchSettings);
  return (
    <SettingRow
      htmlFor={wide ? undefined : id}
      label={t(label)}
      hint={hint === undefined ? null : t(hint)}
      wide={wide}
      onReset={changed ? () => void patchSettings({ harness: null, reset: [...edits] }) : null}
    >
      <Control id={id} harness={harness} />
    </SettingRow>
  );
}

/** A daemon setting on a CLI's page is that CLI's own; elsewhere it is the guild's. */
export function isSettingShown(name: string, context: RowContext, settings: GuildSettings | null): boolean {
  const custom = CUSTOM_ROWS[name];
  if (custom) return (custom.edits ?? []).every((key) => findSettingSpec(context.specs, key, null) !== null) && (custom.shown?.(context) ?? true);
  const bound = BOUND_ROWS[name];
  if (bound) return bound.shown?.(context) ?? true;
  if (isDevicePrefKey(name)) return true;
  if (findSettingSpec(context.specs, name, context.harness) === null) return false;
  const needs = SETTING_SHOWN_WHEN[name];
  return needs === undefined || storedSettingValue(settings, needs.key, context.harness) === needs.value;
}

/** Whether a setting is drawn as a tile, so neighbours can share a grid. */
export function isTile(name: string, { specs, harness }: Pick<RowContext, "specs" | "harness">): boolean {
  if (CUSTOM_ROWS[name]) return CUSTOM_ROWS[name].Tile !== undefined;
  const spec = BOUND_ROWS[name]?.spec ?? (isDevicePrefKey(name) ? DEVICE_PREF_SPECS[name] : findSettingSpec(specs, name, harness));
  return spec !== null && isTileSetting(spec);
}

/** The words search looks through for one setting. */
export function settingSearchText(t: TranslateFn, name: string): string {
  const custom = CUSTOM_ROWS[name];
  if (custom) return [t(custom.label), custom.hint === undefined ? "" : t(custom.hint), ...(custom.edits ?? [])].join(" ");
  const bound = BOUND_ROWS[name];
  if (bound) return t(bound.label);
  return [settingLabel(t, name), settingHint(t, name) ?? "", name].join(" ");
}

export function SettingItem({ name, harness, specs }: { name: string; harness: HarnessKind | null; specs: readonly SettingSpec[] }): ReactElement | null {
  const custom = CUSTOM_ROWS[name];
  if (custom) return custom.Tile === undefined ? <OwnRow row={custom} harness={harness} /> : <custom.Tile harness={harness} />;
  const bound = BOUND_ROWS[name];
  if (bound) return <ExistingRow row={bound} />;
  if (isDevicePrefKey(name)) return <DeviceRow name={name} />;
  const spec = findSettingSpec(specs, name, harness);
  return spec === null ? null : <DaemonRow spec={spec} specs={specs} />;
}

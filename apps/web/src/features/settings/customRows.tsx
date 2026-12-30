/** Rows that need more than one value or a control of their own. */
import type { CliEnvVar, HarnessKind, ModelDefault, ModelDefaults, PromptPredictionCapability, SettingValue } from "@acr/shared-types";
import type { ComponentType, ReactElement } from "react";
import { useEffect, useId, useState } from "react";

import type { TranslationKey } from "../../i18n";
import { useI18n } from "../../i18n";
import { PERSONA_LIMITS, cleanText, limitText } from "../../persona";
import { toDaemonClientError } from "../../services";
import { findSettingSpec, isPredictionEnabled, useGuildStore, usePromptPredictionStore, useSettingSpecs, withPredictionChoice } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { guildNumber } from "../../stores/settingSpecsStore";
import { GuildButton, GuildTextField, GuildZones } from "../../ui";
import { setCut } from "../../ui/lib/zoneCuts";
import { ChainList } from "../chains";
import { useClientQuery } from "../shared/useClientQuery";
import { LightingChoices, ThemeChoices } from "./AppearanceChoices";
import { ConfirmSwitchTile } from "./ConfirmSwitchTile";
import { NoticeKindChoices } from "./NoticeKindChoices";
import { SoundChoicesList } from "./SoundChoicesList";
import type { RowContext } from "./boundRows";
import { useChimeConfig } from "./boundRows";
import { SettingTag } from "./listControls";
import { NumberField } from "./numberControls";
import { EffortChoices, ModelSelect, storesChoice } from "./settingControls";
import { TILE_ICONS, ZONES } from "./settingLooks";
import { rangeText, settingLabel, unitText, valueText } from "./settingText";
import { useSaveOnLeave, useSettled } from "./useSettled";

export interface CustomControlProps {
  id: string;
  /** The CLI whose page this is; `null` elsewhere. */
  harness: HarnessKind | null;
}

interface CustomRowBase {
  label: TranslationKey;
  hint?: TranslationKey;
  /** The Guild settings it changes: shown while the daemon offers them all, and reset together. */
  edits?: readonly string[];
  shown?: (context: RowContext) => boolean;
}

/** A control in a row like any other, or a tile that brings its own words. */
export type CustomRow = CustomRowBase &
  (
    | { Tile?: undefined; Control: ComponentType<CustomControlProps>; /** The control goes below the name. */ wide?: boolean }
    | { Tile: ComponentType<Pick<CustomControlProps, "harness">> }
  );

type ModelHarness = keyof ModelDefaults;
const CLI_DEFAULT: ModelDefault = { modelId: "", effort: null };

/** One CLI's starting model. Each edit builds on the newest settings, so two quick ones both land. */
function useModelDefault(page: HarnessKind | null): { current: ModelDefault; disabled: boolean; save: (patch: Partial<ModelDefault>) => void } {
  const settings = useGuildStore((state) => state.settings);
  const canEdit = useGuildStore((state) => state.capabilities.settingsEdit);
  const harness: ModelHarness | null = page === "byok" ? null : page;
  return {
    current: (harness === null ? undefined : settings?.defaultModels[harness]) ?? CLI_DEFAULT,
    disabled: settings === null || !canEdit,
    save: (patch) => {
      const { settings: latest, updateSettings } = useGuildStore.getState();
      if (harness === null || latest === null) return;
      const { [harness]: before = CLI_DEFAULT, ...rest } = latest.defaultModels;
      const next = { ...before, ...patch };
      void updateSettings({ defaultModels: next.modelId === "" && next.effort === null ? rest : { ...rest, [harness]: next } });
    },
  };
}

function ModelDefaultControl({ id, harness }: CustomControlProps): ReactElement | null {
  const { t } = useI18n();
  const { current, disabled, save } = useModelDefault(harness);
  if (harness === null) return null;
  return <ModelSelect id={id} harness={harness} modelId={current.modelId} effort={current.effort ?? ""} none={t("agents.field.model.default")} disabled={disabled} onChange={save} />;
}

function EffortDefaultControl({ harness }: CustomControlProps): ReactElement | null {
  const { t } = useI18n();
  const { current, disabled, save } = useModelDefault(harness);
  if (harness === null) return null;
  return <EffortChoices label={t("setting.cli.effort")} harness={harness} modelId={current.modelId} effort={current.effort ?? ""} none={t("agents.effort.default")} usesDefault disabled={disabled} onChange={(effort) => save({ effort })} />;
}

/** A CLI whose suggestions cost real usage asks before it is turned on. */
function PredictionSwitch({ capability }: { capability: PromptPredictionCapability }): ReactElement {
  const { t } = useI18n();
  const id = useId();
  const settings = useGuildStore((state) => state.settings);
  const canEdit = useGuildStore((state) => state.capabilities.settingsEdit);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const name = t(`settings.harness.name.${capability.harness}`);
  return (
    <ConfirmSwitchTile
      id={id}
      icon={TILE_ICONS["cli.prediction"]}
      label={t("setting.cli.prediction")}
      hint={t("setting.cli.prediction.hint")}
      checked={isPredictionEnabled(capability, settings)}
      disabled={settings === null || !canEdit}
      confirm={capability.confirmUsage ? { title: t("settings.prediction.confirm.title", { name }), body: t("settings.prediction.confirm.body"), action: t("settings.prediction.confirm.action") } : null}
      onChange={(enabled) => void updateSettings({ promptPredictions: withPredictionChoice(settings?.promptPredictions, capability, enabled) })}
    />
  );
}

function PredictionTile({ harness }: Pick<CustomControlProps, "harness">): ReactElement | null {
  const capability = usePromptPredictionStore((state) => state.capabilities?.find((item) => item.harness === harness) ?? null);
  return capability === null ? null : <PredictionSwitch capability={capability} />;
}

/** Names of the variables this CLI starts with. A value goes in once and never comes back out. */
function EnvironmentControl({ id, harness }: CustomControlProps): ReactElement | null {
  const { t } = useI18n();
  const canEdit = useGuildStore((state) => state.capabilities.settingsEdit);
  const query = useClientQuery(`cli-env:${harness ?? ""}`, harness !== null, (client) => client.listCliEnv(harness ?? "claude_code"));
  const [saved, setSaved] = useState<readonly CliEnvVar[] | null>(null);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (harness === null) return null;
  const names = saved ?? query.data ?? [];
  const run = async (change: () => Promise<CliEnvVar[]>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      setSaved(await change());
      return true;
    } catch (failure) {
      setError(toDaemonClientError(failure).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = async (): Promise<void> => {
    if (name.trim() === "" || busy) return;
    if (await run(() => getClient().setCliEnv(harness, name.trim(), value))) {
      setName("");
      setValue("");
    }
  };
  const problem = error ?? query.error;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {names.length > 0 ? (
        <div className="flex min-w-0 flex-wrap gap-1.5">
          {names.map((variable) => (
            <SettingTag key={variable.name} name={variable.name} disabled={!canEdit || busy} onRemove={() => void run(() => getClient().removeCliEnv(harness, variable.name))} />
          ))}
        </div>
      ) : null}
      <form
        className="flex min-w-0 flex-wrap items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <GuildTextField id={id} size="sm" mono value={name} disabled={!canEdit || busy} placeholder={t("setting.cli.env.name")} autoComplete="off" spellCheck={false} onValueChange={setName} onEnter={() => void add()} className="min-w-32 flex-1" />
        <GuildTextField size="sm" mono type="password" value={value} disabled={!canEdit || busy} aria-label={t("setting.cli.env.value")} placeholder={t("setting.cli.env.value")} autoComplete="new-password" spellCheck={false} onValueChange={setValue} onEnter={() => void add()} className="min-w-32 flex-1" />
        <GuildButton size="sm" variant="ghost" type="submit" loading={busy} disabled={!canEdit || name.trim() === ""}>
          {t("setting.cli.env.add")}
        </GuildButton>
      </form>
      {problem === null ? null : (
        <p role="alert" className="break-words text-[12px] font-bold text-rose-deep">{problem}</p>
      )}
    </div>
  );
}

function UserNameControl({ id }: CustomControlProps): ReactElement {
  const { t } = useI18n();
  const settings = useGuildStore((state) => state.settings);
  const canEdit = useGuildStore((state) => state.capabilities.settingsEdit);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const saved = settings?.preferredUserName ?? "";
  const [draft, setDraft] = useState(saved);
  useEffect(() => setDraft(saved), [saved]);
  const commit = useSaveOnLeave(draft, () => {
    const cleaned = cleanText(draft, PERSONA_LIMITS.address);
    setDraft(cleaned);
    if (cleaned !== saved) void updateSettings({ preferredUserName: cleaned });
  });
  return (
    <GuildTextField
      id={id}
      size="sm"
      placeholder={t("settings.defaults.userName.placeholder")}
      value={draft}
      disabled={settings === null || !canEdit}
      maxLength={PERSONA_LIMITS.address}
      onValueChange={(value) => setDraft(limitText(value, PERSONA_LIMITS.address))}
      onEnter={commit}
      onBlur={commit}
      className="w-56 max-w-full"
    />
  );
}

const FILE_LIMITS = ["limits.previewMb", "limits.downloadMb"] as const;

/**
 * What the app shows and what it only saves, so a file that can be shown can always be saved. The bar doubles a size
 * with each step; the fields at its ends take any size.
 */
function FileLimitsControl(): ReactElement | null {
  const { t, locale } = useI18n();
  const settings = useGuildStore((state) => state.settings);
  const canEdit = useGuildStore((state) => state.capabilities.settingsEdit);
  const patchSettings = useGuildStore((state) => state.patchSettings);
  const specs = useSettingSpecs((state) => state.specs);
  const limits = FILE_LIMITS.flatMap((key) => findSettingSpec(specs, key, null) ?? []);
  const stored = limits.map((spec) => guildNumber(settings, spec.key, Number(spec.default)));
  const [sizes, change] = useSettled(stored, (next) => {
    const set: Record<string, SettingValue> = {};
    const reset: string[] = [];
    limits.forEach((spec, index) => {
      const size = next[index] ?? Number(spec.default);
      if (storesChoice(spec, size)) set[spec.key] = size;
      else reset.push(spec.key);
    });
    void patchSettings({ harness: null, set, reset });
  });
  const ends = limits.map((spec) => Math.log2(spec.max ?? 1));
  const zones = ZONES["limits.files"] ?? [];
  const disabled = settings === null || !canEdit;
  const field = (index: number): ReactElement | null => {
    const spec = limits[index];
    if (spec === undefined) return null;
    const label = settingLabel(t, spec.key);
    return (
      <NumberField
        icon={<span aria-hidden="true" className="grid flex-none place-items-center ps-2 text-ink-muted">{zones[index]?.icon}</span>}
        title={[label, rangeText(t, spec, locale)].join(" · ")}
        label={label}
        spec={spec}
        value={sizes[index] ?? null}
        unit={unitText(t, spec.key)}
        disabled={disabled}
        onSave={(size) => change(setCut(sizes, index, size))}
        // The same width for every size, so the bar holds still while it is dragged.
        className="w-28 flex-none justify-between"
      />
    );
  };
  if (limits.length < FILE_LIMITS.length) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
      {field(0)}
      <div className="order-last min-w-0 basis-full sm:order-none sm:flex-1 sm:basis-0">
        <GuildZones
          values={sizes.map(Math.log2)}
          onChange={(places) => change(places.map((place) => Math.round(2 ** place)))}
          zones={zones}
          min={Math.log2(limits[0]?.min ?? 1)}
          max={Math.max(...ends)}
          handleMax={ends}
          showValues={false}
          formatValue={(place) => valueText(t, FILE_LIMITS[0], Math.round(2 ** place))}
          handleLabel={(index) => settingLabel(t, FILE_LIMITS[index] ?? "")}
          disabled={disabled}
        />
      </div>
      {field(1)}
    </div>
  );
}

function SoundEventsControl(): ReactElement {
  return <SoundChoicesList disabled={useChimeConfig().muted} />;
}

export const CUSTOM_ROWS: Readonly<Record<string, CustomRow>> = {
  "cli.model": { label: "setting.cli.model", Control: ModelDefaultControl },
  "cli.effort": { label: "setting.cli.effort", wide: true, Control: EffortDefaultControl },
  "cli.prediction": { label: "setting.cli.prediction", shown: ({ predictions, harness }) => predictions.some((item) => item.harness === harness), hint: "setting.cli.prediction.hint", Tile: PredictionTile },
  // A daemon that describes its settings also stores variables.
  "cli.env": { label: "setting.cli.env", shown: ({ specs, capabilities }) => specs.length > 0 && capabilities.settingsEdit, hint: "setting.cli.env.hint", wide: true, Control: EnvironmentControl },
  "guild.userName": { label: "settings.defaults.userName.label", Control: UserNameControl },
  "guild.chains": { label: "settings.swarm.title", wide: true, Control: () => <ChainList projectId={null} /> },
  "limits.files": { label: "setting.limits.files", edits: FILE_LIMITS, wide: true, Control: FileLimitsControl },
  "ui.theme": { label: "settings.theme", wide: true, Control: ThemeChoices },
  "ui.lighting": { label: "settings.lightingMood", wide: true, Control: LightingChoices },
  "sound.events": { label: "settings.sounds.title", wide: true, Control: SoundEventsControl },
  "notice.kinds": { label: "setting.notice.kinds", wide: true, Control: NoticeKindChoices },
};

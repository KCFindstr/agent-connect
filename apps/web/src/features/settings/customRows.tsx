/** Rows that need more than one value or a control of their own. */
import type { CliEnvVar, HarnessKind, ModelDefault, ModelDefaults, PromptPredictionCapability } from "@acr/shared-types";
import type { ComponentType, ReactElement } from "react";
import { useEffect, useId, useRef, useState } from "react";

import type { TranslationKey } from "../../i18n";
import { useI18n } from "../../i18n";
import { PERSONA_LIMITS, cleanText, limitText } from "../../persona";
import { toDaemonClientError } from "../../services";
import { isPredictionEnabled, useGuildStore, usePromptPredictionStore, withPredictionChoice } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildButton, GuildPopover, GuildTextField } from "../../ui";
import { ChainList } from "../chains";
import { useClientQuery } from "../shared/useClientQuery";
import { LightingChoices, ThemeChoices } from "./AppearanceChoices";
import { NoticeKindChoices } from "./NoticeKindChoices";
import { SwitchTile } from "./SettingRow";
import { SoundChoicesList } from "./SoundChoicesList";
import type { RowContext } from "./boundRows";
import { useChimeConfig } from "./boundRows";
import { SettingTag } from "./listControls";
import { EffortChoices, ModelSelect } from "./settingControls";
import { TILE_ICONS } from "./settingLooks";

export interface CustomControlProps {
  id: string;
  /** The CLI whose page this is; `null` elsewhere. */
  harness: HarnessKind | null;
}

interface CustomRowBase {
  label: TranslationKey;
  hint?: TranslationKey;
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
  const anchorRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState(false);
  const name = t(`settings.harness.name.${capability.harness}`);
  const save = (enabled: boolean): void => {
    setConfirming(false);
    void updateSettings({ promptPredictions: withPredictionChoice(settings?.promptPredictions, capability, enabled) });
  };
  return (
    <div ref={anchorRef} className="grid min-w-0">
      <SwitchTile
        id={id}
        icon={TILE_ICONS["cli.prediction"]}
        label={t("setting.cli.prediction")}
        hint={t("setting.cli.prediction.hint")}
        checked={isPredictionEnabled(capability, settings)}
        disabled={settings === null || !canEdit}
        onChange={(enabled) => (enabled && capability.confirmUsage ? setConfirming(true) : save(enabled))}
      />
      <GuildPopover open={confirming} onClose={() => setConfirming(false)} anchorRef={anchorRef} initialFocusRef={cancelRef} align="end" label={t("settings.prediction.confirm.title", { name })} className="w-[19rem] max-w-[calc(100vw-1rem)]">
        <div className="flex flex-col gap-2.5 p-3">
          <div className="flex flex-col gap-1">
            <p className="pcr-display text-[13px] leading-snug text-ink">{t("settings.prediction.confirm.title", { name })}</p>
            <p className="text-[12px] leading-snug text-ink-soft">{t("settings.prediction.confirm.body")}</p>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <GuildButton ref={cancelRef} size="xs" variant="ghost" onClick={() => setConfirming(false)}>
              {t("common.cancel")}
            </GuildButton>
            <GuildButton size="xs" variant="gold" onClick={() => save(true)}>
              {t("settings.prediction.confirm.action")}
            </GuildButton>
          </div>
        </div>
      </GuildPopover>
    </div>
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
  const commit = (): void => {
    const cleaned = cleanText(draft, PERSONA_LIMITS.address);
    setDraft(cleaned);
    if (cleaned !== saved) void updateSettings({ preferredUserName: cleaned });
  };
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
  "ui.theme": { label: "settings.theme", wide: true, Control: ThemeChoices },
  "ui.lighting": { label: "settings.lightingMood", wide: true, Control: LightingChoices },
  "sound.events": { label: "settings.sounds.title", wide: true, Control: SoundEventsControl },
  "notice.kinds": { label: "setting.notice.kinds", wide: true, Control: NoticeKindChoices },
};

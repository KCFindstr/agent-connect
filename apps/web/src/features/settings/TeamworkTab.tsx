/** What new agents and projects start with, and how quickly agents answer each other. */
import { DEFAULT_AUTO_WAKE_SETTINGS } from "@acr/shared-types";
import type { ApprovalMode, AutonomyMode, CollaborationMode } from "@acr/shared-types";
import { Clock, Cpu, UserPlus, Waves } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import { useI18n } from "../../i18n";
import { PERSONA_LIMITS, cleanText, limitText } from "../../persona";
import { useGuildStore, useHarnessHealth } from "../../stores";
import { GuildSelect, GuildSlider, GuildTextField, GuildToggle, useLatestRef } from "../../ui";
import { AUTONOMY_CHOICES } from "../agents/agentDraft";
import { ModelDefaultsFields } from "../agents/ModelDefaultsFields";
import { GuildAutoWakeFields } from "../auto-wake";
import { approvalChoices, approvalEffectText, smartApprovalOf } from "../shared/approvalModes";
import { ChainList } from "../chains";
import { COLLABORATION_MODES } from "../shared/podIdentityPalette";
import { SettingsSection } from "./SettingsSection";

const DEBOUNCE_MIN_S = 0;
const DEBOUNCE_MAX_S = 120;
const DEBOUNCE_STEP_S = 5;
const DEBOUNCE_DEFAULT_S = 5;
const COMMIT_DELAY_MS = 450;

/** Local draft that commits to the store once the user pauses (sliders fire on every tick). */
function useDebouncedSetting(value: number, commit: (next: number) => void): [number, (next: number) => void] {
  const [draft, setDraft] = useState(value);
  const commitRef = useLatestRef(commit);
  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    if (draft === value) return undefined;
    const timer = window.setTimeout(() => commitRef.current(draft), COMMIT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [draft, value, commitRef]);
  return [draft, setDraft];
}

export function TeamworkTab(): ReactElement {
  const { t, locale } = useI18n();
  const settings = useGuildStore((state) => state.settings);
  const canEditSettings = useGuildStore((state) => state.capabilities.settingsEdit);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const [debounce, setDebounce] = useDebouncedSetting(settings?.wakeDebounceSeconds ?? DEBOUNCE_DEFAULT_S, (next) => void updateSettings({ wakeDebounceSeconds: next }));
  const savedUserName = settings?.preferredUserName ?? "";
  const [userNameDraft, setUserNameDraft] = useState(savedUserName);
  useEffect(() => setUserNameDraft(savedUserName), [savedUserName]);
  const commitUserName = (): void => {
    const cleaned = cleanText(userNameDraft, PERSONA_LIMITS.address);
    setUserNameDraft(cleaned);
    if (cleaned !== savedUserName) void updateSettings({ preferredUserName: cleaned });
  };
  const health = useHarnessHealth((state) => state.health);
  const smart = health?.map(smartApprovalOf).find((offer) => offer?.available === true) ?? null;
  const disabled = settings === null || !canEditSettings;
  const approval = settings?.defaultApprovalMode ?? "manual";
  const effects = (health ?? []).flatMap((cli) => {
    const text = approvalEffectText(cli, approval, t, locale);
    return text ? [`${t(`settings.harness.name.${cli.harness}`)} · ${text}`] : [];
  });
  const autonomy = settings?.defaultAutonomyMode ?? "living";
  const collaboration = settings?.defaultCollaborationMode ?? "guild_swarm";
  const scoped = settings?.scopeAgentsToProjects ?? true;

  return (
    <div className="flex flex-col gap-3">
      <SettingsSection title={t("settings.defaults.title")} description={t("settings.defaults.subtitle")} icon={<UserPlus size={16} />}>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <GuildSelect<ApprovalMode>
            label={t("approvalMode.label")}
            description={effects.length ? effects.map((line) => <span className="block" key={line}>{line}</span>) : undefined}
            value={approval}
            disabled={disabled}
            options={approvalChoices(smart, approval).map((value) => ({ value, label: t(`approvalMode.${value}`) }))}
            onChange={(defaultApprovalMode) => void updateSettings({ defaultApprovalMode })}
          />
          <GuildSelect<AutonomyMode>
            label={t("autonomyMode.label")}
            description={t(`autonomyMode.${autonomy}.description`)}
            value={autonomy}
            disabled={disabled}
            options={AUTONOMY_CHOICES.map((value) => ({ value, label: t(`autonomyMode.${value}`) }))}
            onChange={(defaultAutonomyMode) => void updateSettings({ defaultAutonomyMode })}
          />
        </div>
        <GuildSelect<CollaborationMode>
          label={t("settings.defaults.collaboration")}
          description={t(`collaborationMode.${collaboration}.description`)}
          value={collaboration}
          disabled={disabled}
          options={COLLABORATION_MODES.map((value) => ({ value, label: t(`collaborationMode.${value}`) }))}
          onChange={(defaultCollaborationMode) => void updateSettings({ defaultCollaborationMode })}
        />
        <GuildTextField
          label={t("settings.defaults.userName.label")}
          placeholder={t("settings.defaults.userName.placeholder")}
          description={t("settings.defaults.userName.description")}
          value={userNameDraft}
          disabled={disabled}
          maxLength={PERSONA_LIMITS.address}
          onValueChange={(value) => setUserNameDraft(limitText(value, PERSONA_LIMITS.address))}
          onBlur={commitUserName}
        />
      </SettingsSection>
      <SettingsSection title={t("settings.models.title")} description={t("settings.models.subtitle")} icon={<Cpu size={16} />}>
        <ModelDefaultsFields value={settings?.defaultModels ?? {}} disabled={!settings} onChange={(defaultModels) => void updateSettings({ defaultModels })} />
      </SettingsSection>
      <SettingsSection title={t("settings.swarm.title")} description={t("settings.swarm.subtitle")} icon={<Waves size={16} />}>
        <GuildSlider
          label={t("settings.swarm.debounce")}
          min={DEBOUNCE_MIN_S}
          max={DEBOUNCE_MAX_S}
          step={DEBOUNCE_STEP_S}
          value={debounce}
          disabled={disabled}
          onChange={setDebounce}
          formatValue={(seconds) => (seconds === 0 ? t("settings.swarm.atOnce") : t("settings.swarm.seconds", { value: seconds }))}
          minLabel={t("settings.swarm.atOnce")}
          maxLabel={t("settings.swarm.seconds", { value: DEBOUNCE_MAX_S })}
          tone="lavender"
        />
        <p className="text-[12px] leading-snug text-ink-muted">{t("settings.swarm.debounce.description")}</p>
        <GuildToggle
          tone="lavender"
          checked={scoped}
          disabled={disabled}
          onChange={(scopeAgentsToProjects) => void updateSettings({ scopeAgentsToProjects })}
          label={scoped ? t("settings.swarm.scope.on") : t("settings.swarm.scope.off")}
          description={t("settings.swarm.scope.description")}
        />
        <ChainList projectId={null} />
      </SettingsSection>
      <SettingsSection title={t("autoWake.section.title")} description={t("autoWake.section.guildDescription")} icon={<Clock size={16} />}>
        <GuildAutoWakeFields
          value={settings?.autoWake ?? DEFAULT_AUTO_WAKE_SETTINGS}
          disabled={disabled}
          onChange={(autoWake) => void updateSettings({ autoWake })}
        />
      </SettingsSection>
    </div>
  );
}

/** Setup steps that need no project yet: the welcome (how the room looks, language, your name) and the CLI check. */
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import { LOCALE_REGISTRY, useI18n } from "../../i18n";
import { PERSONA_LIMITS, cleanText, limitText } from "../../persona";
import { selectLocale, useGuildStore, useHarnessHealth } from "../../stores";
import { GuildSelect, GuildTextField } from "../../ui";
import { HarnessHealthList, isUsable } from "../harness";
import { LightingChoices, ThemeChoices } from "../settings/AppearanceChoices";
import { StepFrame, StepNote } from "./StepFrame";

export function WelcomeStep(): ReactElement {
  const { t, locale } = useI18n();
  const settingsLoaded = useGuildStore((state) => state.settings !== null);
  const savedName = useGuildStore((state) => state.settings?.preferredUserName ?? "");
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const [nameDraft, setNameDraft] = useState(savedName);
  useEffect(() => setNameDraft(savedName), [savedName]);
  const commitName = (): void => {
    const cleaned = cleanText(nameDraft, PERSONA_LIMITS.address);
    setNameDraft(cleaned);
    if (cleaned !== savedName) void updateSettings({ preferredUserName: cleaned });
  };
  return (
    <StepFrame heading={t("setup.welcome.heading")} body={t("setup.welcome.body")}>
      <div className="flex min-w-0 flex-col gap-2">
        <h4 className="pcr-display text-[14px] text-ink">{t("settings.theme")}</h4>
        <ThemeChoices />
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <h4 className="pcr-display text-[14px] text-ink">{t("settings.lightingMood")}</h4>
        <LightingChoices />
      </div>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <GuildSelect
          size="sm"
          label={t("setup.welcome.language")}
          value={locale}
          options={LOCALE_REGISTRY.map(({ code, nativeName }) => ({ value: code, label: nativeName }))}
          onChange={selectLocale}
        />
        <GuildTextField
          label={t("settings.defaults.userName.label")}
          placeholder={t("settings.defaults.userName.placeholder")}
          description={t("settings.defaults.userName.description")}
          value={nameDraft}
          maxLength={PERSONA_LIMITS.address}
          disabled={!settingsLoaded}
          onValueChange={(value) => setNameDraft(limitText(value, PERSONA_LIMITS.address))}
          onBlur={commitName}
        />
      </div>
    </StepFrame>
  );
}

export function ClisStep(): ReactElement {
  const { t } = useI18n();
  const health = useHarnessHealth((state) => state.health);
  return (
    <StepFrame heading={t("setup.clis.heading")} body={t("setup.clis.body")}>
      <HarnessHealthList />
      {health !== null && !health.some(isUsable) ? <StepNote>{t("setup.clis.none")}</StepNote> : null}
    </StepFrame>
  );
}

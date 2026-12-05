/** Setup steps that need no project yet: the welcome (how the room looks, language) and the CLI check. */
import type { ReactElement } from "react";

import { LOCALE_REGISTRY, useI18n } from "../../i18n";
import { selectLocale, useHarnessHealth } from "../../stores";
import { GuildSelect } from "../../ui";
import { HarnessHealthList, isUsable } from "../harness";
import { LightingChoices, ThemeChoices } from "../settings/AppearanceChoices";
import { StepFrame, StepNote } from "./StepFrame";

export function WelcomeStep(): ReactElement {
  const { t, locale } = useI18n();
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
      <GuildSelect
        size="sm"
        className="max-w-[16rem]"
        label={t("setup.welcome.language")}
        value={locale}
        options={LOCALE_REGISTRY.map(({ code, nativeName }) => ({ value: code, label: nativeName }))}
        onChange={selectLocale}
      />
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

/** One switch per CLI that can suggest the next prompt. A CLI whose suggestions cost real usage asks first. */
import type { PromptPredictionCapability } from "@acr/shared-types";
import { TextCursorInput } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { isPredictionEnabled, useGuildStore, usePromptPredictionStore, withPredictionChoice } from "../../stores";
import { GuildButton, GuildPopover, GuildToggle } from "../../ui";
import { SettingsSection } from "./SettingsSection";

function PredictionSwitch({ capability, disabled }: { capability: PromptPredictionCapability; disabled: boolean }): ReactElement {
  const { t } = useI18n();
  const settings = useGuildStore((state) => state.settings);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const rowRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState(false);
  const name = t(`settings.harness.name.${capability.harness}`);
  const save = (enabled: boolean): void => {
    setConfirming(false);
    void updateSettings({ promptPredictions: withPredictionChoice(settings?.promptPredictions, capability, enabled) });
  };

  return (
    <div ref={rowRef}>
      <GuildToggle
        checked={isPredictionEnabled(capability, settings)}
        disabled={disabled}
        label={name}
        onChange={(enabled) => (enabled && capability.confirmUsage ? setConfirming(true) : save(enabled))}
      />
      <GuildPopover
        open={confirming}
        onClose={() => setConfirming(false)}
        anchorRef={rowRef}
        initialFocusRef={cancelRef}
        align="end"
        label={t("settings.prediction.confirm.title", { name })}
        className="w-[19rem] max-w-[calc(100vw-1rem)]"
      >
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

export function PromptPredictionSection({ disabled }: { disabled: boolean }): ReactElement | null {
  const { t } = useI18n();
  const capabilities = usePromptPredictionStore((state) => state.capabilities);
  const loadCapabilities = usePromptPredictionStore((state) => state.loadCapabilities);
  useEffect(() => {
    void loadCapabilities();
  }, [loadCapabilities]);
  if (!capabilities?.length) return null;
  return (
    <SettingsSection title={t("settings.prediction.title")} description={t("settings.prediction.subtitle")} icon={<TextCursorInput size={16} />}>
      <div className="grid min-w-0 gap-x-6 gap-y-3 sm:grid-cols-2">
        {capabilities.map((capability) => (
          <PredictionSwitch key={capability.harness} capability={capability} disabled={disabled} />
        ))}
      </div>
    </SettingsSection>
  );
}

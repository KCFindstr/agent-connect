/** Keeping the PC awake while agents work. */
import { MonitorCog } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildToggle } from "../../ui";
import { SettingsSection } from "./SettingsSection";

export function ThisComputerSection(): ReactElement | null {
  const { t } = useI18n();
  const settings = useGuildStore((state) => state.settings);
  const keepAwake = useGuildStore((state) => state.capabilities.keepAwake);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  if (!keepAwake) return null;
  return (
    <SettingsSection title={t("settings.pc.title")} icon={<MonitorCog size={16} />}>
      <GuildToggle
        tone="mint"
        checked={settings?.keepAwakeOnAc ?? false}
        disabled={settings === null}
        onChange={(keepAwakeOnAc) => void updateSettings({ keepAwakeOnAc })}
        label={t("settings.pc.keepAwake")}
        description={t("settings.pc.keepAwake.description")}
      />
    </SettingsSection>
  );
}

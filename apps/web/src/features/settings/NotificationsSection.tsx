/** Which events show a desktop notification while the window is in the background. */
import { BellRing } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { NOTICE_KINDS, noticesOff, setNoticeOn } from "../../stores/noticeChoices";
import { GuildToggle } from "../../ui";
import { SettingsSection } from "./SettingsSection";

export function NotificationsSection(): ReactElement | null {
  const { t } = useI18n();
  const supported = useGuildStore((state) => state.capabilities.desktopNotifications);
  const [off, setOff] = useState(noticesOff);
  if (!supported) return null;
  return (
    <SettingsSection title={t("settings.notices.title")} description={t("settings.notices.description")} icon={<BellRing size={16} />}>
      <div className="grid min-w-0 gap-x-4 gap-y-2 sm:grid-cols-2">
        {NOTICE_KINDS.map((kind) => (
          <GuildToggle key={kind} tone="sky" checked={!off.includes(kind)} onChange={(on) => setOff(setNoticeOn(kind, on))} label={t(`settings.notices.${kind}`)} />
        ))}
      </div>
    </SettingsSection>
  );
}

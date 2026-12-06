/** Desktop window display settings (native full screen). Hidden in browser and Companion mode. */
import { Maximize2 } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildToggle } from "../../ui";
import { SettingsSection } from "./SettingsSection";
import { useWindowFullscreenStore } from "./windowFullscreen";

export function WindowSection(): ReactElement | null {
  const { t } = useI18n();
  const supported = useGuildStore((state) => state.capabilities.windowFullscreen);
  const fullscreen = useWindowFullscreenStore((state) => state.fullscreen);
  const pending = useWindowFullscreenStore((state) => state.pending);
  const refresh = useWindowFullscreenStore((state) => state.refresh);
  const setFullscreen = useWindowFullscreenStore((state) => state.setFullscreen);

  useEffect(() => {
    if (supported) void refresh();
  }, [supported, refresh]);

  if (!supported) return null;

  return (
    <SettingsSection title={t("settings.window.title")} icon={<Maximize2 size={16} />}>
      <GuildToggle
        tone="sky"
        checked={fullscreen}
        disabled={pending}
        onChange={(next) => void setFullscreen(next)}
        label={t("settings.window.fullscreen")}
        description={t("settings.window.fullscreen.description")}
      />
    </SettingsSection>
  );
}

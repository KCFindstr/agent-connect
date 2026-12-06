/** Guildhouse Settings: CLIs & Trust, Agents & Teamwork, Appearance & Audio, Shortcuts, Remote Companion, Data & Health, and About. */
import { Database, Info, Keyboard, Palette, PlugZap, Smartphone, Waves } from "lucide-react";
import type { ReactElement } from "react";
import { useId } from "react";

import { useI18n } from "../../i18n";
import type { SettingsTab } from "../../stores";
import { useGuildStore, useUiStore, useUpdateStore } from "../../stores";
import type { GuildTabItem } from "../../ui";
import { GuildAssetIcon, GuildModal, GuildTabPanel, GuildTabs } from "../../ui";
import { AboutTab } from "./AboutTab";
import { AppearanceAudioTab } from "./AppearanceAudioTab";
import { DataHealthTab } from "./DataHealthTab";
import { HarnessesTrustTab } from "./HarnessesTrustTab";
import { RemoteCompanionTab } from "./RemoteCompanionTab";
import { ShortcutsTab } from "./ShortcutsTab";
import { TeamworkTab } from "./TeamworkTab";

export function SettingsModal(): ReactElement {
  const { t } = useI18n();
  const idBase = useId();
  const open = useUiStore((state) => state.settingsOpen);
  const requested = useUiStore((state) => state.settingsTab);
  const hasData = useGuildStore((state) => state.capabilities.diagnostics);
  const hasUpdate = useUpdateStore((state) => state.result?.status === "update_available");
  const tab: SettingsTab = requested === "data" && !hasData ? "harnesses" : requested;
  const setSettingsOpen = useUiStore((state) => state.setSettingsOpen);

  const tabs: GuildTabItem<SettingsTab>[] = [
    { id: "harnesses", label: t("settings.tab.harnesses"), icon: <PlugZap size={14} /> },
    { id: "swarm", label: t("settings.tab.swarm"), icon: <Waves size={14} /> },
    { id: "appearance", label: t("settings.tab.appearance"), icon: <Palette size={14} /> },
    { id: "shortcuts", label: t("settings.tab.shortcuts"), icon: <Keyboard size={14} /> },
    { id: "companion", label: t("settings.tab.companion"), icon: <Smartphone size={14} /> },
    ...(hasData ? [{ id: "data" as const, label: t("settings.tab.data"), icon: <Database size={14} /> }] : []),
    { id: "about", label: t("settings.tab.about"), icon: <Info size={14} />, badge: hasUpdate ? 1 : null },
  ];

  return (
    <GuildModal
      open={open}
      onClose={() => setSettingsOpen(false)}
      size="xl"
      fixedHeight
      title={t("settings.title")}
      emblem={<GuildAssetIcon name="shield" size={30} />}
      tone="sky"
      subHeader={
        <GuildTabs
          idBase={idBase}
          items={tabs}
          value={tab}
          onChange={(next) => setSettingsOpen(true, next)}
          variant="ribbon"
          aria-label={t("settings.tabs")}
          className="pcr-no-scrollbar w-full overflow-x-auto [&_.pcr-tab]:px-2"
        />
      }
      bodyClassName="flex flex-col gap-3"
    >
      <GuildTabPanel idBase={idBase} tabId="harnesses" active={tab === "harnesses"}>
        <HarnessesTrustTab />
      </GuildTabPanel>
      <GuildTabPanel idBase={idBase} tabId="swarm" active={tab === "swarm"}>
        <TeamworkTab />
      </GuildTabPanel>
      <GuildTabPanel idBase={idBase} tabId="appearance" active={tab === "appearance"}>
        <AppearanceAudioTab />
      </GuildTabPanel>
      <GuildTabPanel idBase={idBase} tabId="shortcuts" active={tab === "shortcuts"}>
        <ShortcutsTab />
      </GuildTabPanel>
      <GuildTabPanel idBase={idBase} tabId="companion" active={tab === "companion"}>
        <RemoteCompanionTab />
      </GuildTabPanel>
      <GuildTabPanel idBase={idBase} tabId="data" active={tab === "data"}>
        <DataHealthTab />
      </GuildTabPanel>
      <GuildTabPanel idBase={idBase} tabId="about" active={tab === "about"}>
        <AboutTab />
      </GuildTabPanel>
    </GuildModal>
  );
}

export default SettingsModal;

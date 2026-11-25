/** Compact Pocket HUD: Guild Crest, Guild Coins, Lock / Unlock pill, and the EN / 中文 toggle. */
import { LockKeyhole, LockKeyholeOpen } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useGuildCoins, useGuildStore, useUiStore } from "../../stores";
import { GuildAssetIcon, GuildBadge, GuildButton } from "../../ui";
import { useFormatters } from "../shared/format";
import { signOutThisTab } from "./unlockFlow";

export function PocketTopBar(): ReactElement {
  const { t, locale, setLocale } = useI18n();
  const { compact } = useFormatters();
  const coins = useGuildCoins();
  const transportMode = useGuildStore((state) => state.transportMode);
  const connectionState = useGuildStore((state) => state.connectionState);
  const setStatsOpen = useUiStore((state) => state.setStatsOpen);
  const setCompanionLockPreview = useUiStore((state) => state.setCompanionLockPreview);
  const setCompanionUnlocked = useUiStore((state) => state.setCompanionUnlocked);
  const lockNow = (): void => {
    if (transportMode === "companion") {
      // A real lock: drop this tab's write key; re-entry goes through the daemon again.
      signOutThisTab();
      setCompanionUnlocked(false);
      return;
    }
    setCompanionLockPreview(true);
  };
  const nextLocale = locale === "en" ? "zh-CN" : "en";

  return (
    <header className="pcr-panel pcr-panel--glass flex flex-none flex-row items-center gap-2 rounded-none border-x-0 border-t-0 px-3 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2">
      <GuildAssetIcon name="shield" size={30} alt="" />
      <div className="min-w-0 flex-1">
        <p className="pcr-display truncate text-[14px] leading-tight text-ink">{t("hud.guildName")}</p>
        <GuildBadge
          size="sm"
          tone={connectionState === "connected" ? "mint" : connectionState === "reconnecting" ? "gold" : "rose"}
          shape="circle"
          title={t(`hud.daemon.${connectionState}`)}
        >
          {t(`hud.mode.${transportMode}`)}
        </GuildBadge>
      </div>
      <GuildButton size="sm" variant="ghost" leadingIcon={<GuildAssetIcon name="coin" size={16} />} aria-label={`${t("hud.guildCoins")}: ${coins}`} onClick={() => setStatsOpen(true, "careers")} className="pcr-tabular">
        {compact(coins)}
      </GuildButton>
      <GuildButton size="sm" variant="wood" iconOnly aria-label={t("pocket.lockNow")} onClick={lockNow}>
        {transportMode === "companion" ? <LockKeyholeOpen /> : <LockKeyhole />}
      </GuildButton>
      <GuildButton size="sm" variant="ghost" lang={nextLocale} aria-label={`${t("hud.language")}: ${t(`settings.language.${nextLocale}`)}`} onClick={() => setLocale(nextLocale)}>
        {nextLocale === "en" ? "EN" : "中文"}
      </GuildButton>
    </header>
  );
}

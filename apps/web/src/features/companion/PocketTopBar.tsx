/** Compact Pocket HUD: Guild Crest, Guild Coins, history search, session action, and the globe language picker. */
import { LockKeyhole, LogOut, RefreshCw, Search } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useCoinBalance, useGuildStore, useUiStore } from "../../stores";
import { GuildAssetIcon, GuildBadge, GuildButton } from "../../ui";
import { LanguageMenu } from "../hud/LanguageMenu";
import { useFormatters } from "../shared/format";
import { useAnimatedCount } from "../shared/useAnimatedCount";

export function PocketTopBar({ live, onSessionAction }: { live: boolean; onSessionAction: () => void }): ReactElement {
  const { t } = useI18n();
  const { compact } = useFormatters();
  const coins = useCoinBalance();
  const shownCoins = useAnimatedCount(coins);
  const transportMode = useGuildStore((state) => state.transportMode);
  const connectionState = useGuildStore((state) => state.connectionState);
  const hydration = useGuildStore((state) => state.hydration);
  const rehydrate = useGuildStore((state) => state.rehydrate);
  const showRetry = connectionState === "offline" || hydration === "error";
  const setStatsOpen = useUiStore((state) => state.setStatsOpen);
  const canSearch = useGuildStore((state) => state.capabilities.historySearch);

  return (
    <header data-campus-hud-obstacle="true" className="pcr-panel pcr-panel--glass flex flex-none flex-row items-center gap-2 rounded-none border-x-0 border-t-0 px-3 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2">
      <GuildAssetIcon name="shield" size={30} alt="" />
      <div className="min-w-0 flex-1">
        <p className="pcr-display truncate text-[14px] leading-tight text-ink">{t("hud.guildName")}</p>
        <div className="flex items-center gap-1.5">
          <GuildBadge
            size="sm"
            tone={hydration === "error" ? "rose" : connectionState === "connected" ? "mint" : connectionState === "reconnecting" ? "gold" : "rose"}
            shape="circle"
            title={t(`hud.daemon.${connectionState}`)}
          >
            {t(`hud.mode.${transportMode}`)}
          </GuildBadge>
          {showRetry ? (
            <GuildButton size="xs" variant="rose" leadingIcon={<RefreshCw size={12} />} onClick={() => void rehydrate()}>
              {t("panel.retry")}
            </GuildButton>
          ) : null}
        </div>
      </div>
      <GuildButton size="sm" variant="ghost" leadingIcon={<span data-coin-total-icon="" className="inline-flex"><GuildAssetIcon name="coin" size={16} /></span>} aria-label={`${t("hud.guildCoins")}: ${coins}`} onClick={() => setStatsOpen(true, "careers")} className="pcr-tabular" data-coin-total-anchor="">
        {compact(shownCoins)}
      </GuildButton>
      {canSearch ? (
        <GuildButton size="sm" variant="wood" iconOnly aria-label={t("search.title")} title={t("search.title")} onClick={() => useUiStore.getState().setSearchOpen(true)}><Search /></GuildButton>
      ) : null}
      {live ? (
        <GuildButton size="sm" variant="wood" iconOnly aria-label={t("pocket.signOut")} title={t("pocket.signOut")} onClick={onSessionAction}><LogOut /></GuildButton>
      ) : (
        <GuildButton size="sm" variant="wood" iconOnly aria-label={t("settings.companion.lockPreview")} onClick={onSessionAction}>
          <LockKeyhole />
        </GuildButton>
      )}
      <LanguageMenu />
    </header>
  );
}

/** Compact Guild Crest pill: guild name, live transport mode, Guild Coins treasury, active seats. */
import { RefreshCw, Users } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { ConnectionState, TransportMode } from "../../services";
import { useActiveSeatCounts, useCoinBalance, useGuildStore, useUiStore } from "../../stores";
import type { JewelTone } from "../../ui";
import { GuildAssetIcon, GuildBadge, GuildButton, GuildPanel, GuildTooltip, cssVars } from "../../ui";
import { useFormatters } from "../shared/format";
import { useAnimatedCount } from "../shared/useAnimatedCount";

const CONNECTION_TONE: Readonly<Record<ConnectionState, JewelTone>> = {
  connected: "mint",
  reconnecting: "gold",
  offline: "rose",
  unauthorized: "rose",
};

const MODE_TONE: Readonly<Record<TransportMode, JewelTone>> = { tauri: "mint", companion: "sky", demo: "lavender" };

export function TopLeftGuildCrest(): ReactElement {
  const { t } = useI18n();
  const { compact } = useFormatters();
  const transportMode = useGuildStore((state) => state.transportMode);
  const connectionState = useGuildStore((state) => state.connectionState);
  const hydration = useGuildStore((state) => state.hydration);
  const rehydrate = useGuildStore((state) => state.rehydrate);
  const setStatsOpen = useUiStore((state) => state.setStatsOpen);
  const coins = useCoinBalance();
  const shownCoins = useAnimatedCount(coins);
  const seats = useActiveSeatCounts();
  const showRetry = connectionState === "offline" || hydration === "error";
  const tone = hydration === "error" ? "rose" : connectionState === "connected" ? MODE_TONE[transportMode] : CONNECTION_TONE[connectionState];
  const modeHint = transportMode === "demo" ? `${t(`hud.daemon.${connectionState}`)} · ${t("hud.mode.demoHint")}` : t(`hud.daemon.${connectionState}`);

  return (
    <GuildPanel
      as="div"
      variant="glass"
      padding="none"
      flourishes={false}
      innerBorder={false}
      className="pcr-hud-crest pointer-events-auto max-w-full overflow-hidden rounded-full shadow-lg"
      style={cssVars({ "--panel-radius": "999px" })}
      bodyClassName="flex min-w-0 items-center gap-1 py-1 ps-1 pe-1.5 lg:gap-2 lg:ps-1.5 lg:pe-2"
    >
      <GuildAssetIcon name="shield" size={30} alt="" className="shrink-0 max-lg:size-7" />
      <span className="pcr-display hidden min-w-[4.5rem] max-w-[8.5rem] shrink truncate text-[13px] leading-[1.25] text-ink sm:inline lg:min-w-0 lg:max-w-[11rem] lg:text-[14px]">
        {t("hud.guildName")}
      </span>
      <GuildTooltip content={modeHint} side="bottom">
        <GuildBadge
          tabIndex={0}
          size="sm"
          tone={tone}
          shape="circle"
          aria-label={modeHint}
          className={`shrink-0 max-lg:max-w-[5.25rem] max-lg:px-1.5 ${connectionState === "reconnecting" ? "animate-pulse" : ""}`}
        >
          <span className="min-w-0 truncate">{t(`hud.mode.${transportMode}`)}</span>
        </GuildBadge>
      </GuildTooltip>
      {showRetry ? (
        <GuildButton
          size="xs"
          variant="rose"
          leadingIcon={<RefreshCw size={12} />}
          onClick={() => void rehydrate()}
          className="shrink-0"
        >
          {t("panel.retry")}
        </GuildButton>
      ) : null}
      <GuildTooltip content={t("hud.openTreasury")} side="bottom">
        <GuildButton
          size="xs"
          variant="ghost"
          leadingIcon={
            <span data-coin-total-icon="" className="inline-flex">
              <GuildAssetIcon name="coin" size={16} />
            </span>
          }
          aria-label={`${t("hud.guildCoins")}: ${coins}`}
          onClick={() => setStatsOpen(true)}
          className="pcr-tabular shrink-0 max-lg:!px-1.5"
          // Campus flies collected coins to this element's coin icon (`data-coin-total-icon`).
          data-coin-total-anchor=""
        >
          {compact(shownCoins)}
        </GuildButton>
      </GuildTooltip>
      <GuildBadge
        size="sm"
        tone="mint"
        variant="outline"
        icon={<Users size={12} strokeWidth={2.6} />}
        title={t("hud.seatsActive", { active: seats.active, total: seats.total })}
        className="pcr-tabular shrink-0 max-lg:px-1.5"
      >
        {seats.active}/{seats.total}
      </GuildBadge>
    </GuildPanel>
  );
}

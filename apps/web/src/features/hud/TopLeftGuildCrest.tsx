/** Compact Guild Crest pill: guild name, live transport mode, Guild Coins treasury, active seats. */
import { Users } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { ConnectionState, TransportMode } from "../../services";
import { useActiveSeatCounts, useGuildCoins, useGuildStore, useUiStore } from "../../stores";
import type { JewelTone } from "../../ui";
import { GuildAssetIcon, GuildBadge, GuildButton, GuildPanel, GuildTooltip, cssVars } from "../../ui";
import { useFormatters } from "../shared/format";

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
  const setStatsOpen = useUiStore((state) => state.setStatsOpen);
  const coins = useGuildCoins();
  const seats = useActiveSeatCounts();
  const tone = connectionState === "connected" ? MODE_TONE[transportMode] : CONNECTION_TONE[connectionState];
  const modeHint = transportMode === "demo" ? `${t(`hud.daemon.${connectionState}`)} · ${t("hud.mode.demoHint")}` : t(`hud.daemon.${connectionState}`);

  return (
    <GuildPanel
      as="div"
      variant="glass"
      padding="none"
      flourishes={false}
      innerBorder={false}
      className="pointer-events-auto rounded-full shadow-lg"
      style={cssVars({ "--panel-radius": "999px" })}
      bodyClassName="flex items-center gap-2 py-1 ps-1.5 pe-2"
    >
      <GuildAssetIcon name="shield" size={30} alt="" />
      <span className="pcr-display hidden max-w-[11rem] truncate text-[14px] leading-[1.25] text-ink sm:inline">{t("hud.guildName")}</span>
      <GuildTooltip content={modeHint} side="bottom">
        <GuildBadge tabIndex={0} size="sm" tone={tone} shape="circle" aria-label={modeHint} className={connectionState === "reconnecting" ? "animate-pulse" : undefined}>
          {t(`hud.mode.${transportMode}`)}
        </GuildBadge>
      </GuildTooltip>
      <GuildTooltip content={t("hud.openTreasury")} side="bottom">
        <GuildButton
          size="xs"
          variant="ghost"
          leadingIcon={<GuildAssetIcon name="coin" size={16} />}
          aria-label={`${t("hud.guildCoins")}: ${coins}`}
          onClick={() => setStatsOpen(true)}
          className="pcr-tabular"
        >
          {compact(coins)}
        </GuildButton>
      </GuildTooltip>
      <GuildBadge
        size="sm"
        tone="mint"
        variant="outline"
        icon={<Users size={12} strokeWidth={2.6} />}
        title={t("hud.seatsActive", { active: seats.active, total: seats.total })}
        className="pcr-tabular"
      >
        {seats.active}/{seats.total}
      </GuildBadge>
    </GuildPanel>
  );
}

/** Compact Guild Crest pill: a dot for the connection, guild name where there is room, Guild Coins, active seats. */
import { RefreshCw, Users } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { ConnectionState, TransportMode } from "../../services";
import { useActiveSeatCounts, useCoinBalance, useGuildStore, useUiStore } from "../../stores";
import type { JewelTone } from "../../ui";
import { GuildAssetIcon, GuildButton, GuildPanel, GuildTooltip, cssVars, cx, toneClass } from "../../ui";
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
  const openRoster = useUiStore((state) => state.openRoster);
  const coins = useCoinBalance();
  const shownCoins = useAnimatedCount(coins);
  const seats = useActiveSeatCounts();
  const showRetry = connectionState === "offline" || hydration === "error";
  const tone = hydration === "error" ? "rose" : connectionState === "connected" ? MODE_TONE[transportMode] : CONNECTION_TONE[connectionState];
  const modeHint = `${t(`hud.mode.${transportMode}`)} · ${t(transportMode === "demo" && connectionState === "connected" ? "hud.mode.demoHint" : `hud.daemon.${connectionState}`)}`;
  const seatsLabel = t("hud.seatsActive", { active: seats.active, total: seats.total });

  return (
    <GuildPanel
      as="div"
      variant="glass"
      padding="none"
      flourishes={false}
      innerBorder={false}
      className="pcr-hud-crest pointer-events-auto max-w-full overflow-hidden rounded-full shadow-lg"
      style={cssVars({ "--panel-radius": "999px" })}
      bodyClassName="flex items-center gap-1.5 py-1 ps-1 pe-1.5 *:flex-none"
    >
      <GuildTooltip content={modeHint} side="bottom">
        <span tabIndex={0} role="img" aria-label={modeHint} className="relative inline-flex rounded-full outline-none focus-visible:ring-2 focus-visible:ring-sky">
          <GuildAssetIcon name="shield" size={30} alt="" className="max-lg:size-7" />
          <span
            aria-hidden="true"
            className={cx(
              toneClass(tone),
              "absolute -end-0.5 bottom-0 size-2.5 rounded-full border-[1.5px] border-parchment-elevated bg-[var(--tone)]",
              connectionState === "reconnecting" && "animate-pulse",
            )}
          />
        </span>
      </GuildTooltip>
      <span className="pcr-display hidden truncate text-[14px] leading-[1.25] text-ink @min-[62rem]/hud:inline">{t("hud.guildName")}</span>
      {showRetry ? (
        <GuildButton
          size="xs"
          variant="rose"
          leadingIcon={<RefreshCw size={12} />}
          onClick={() => void rehydrate()}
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
          className="pcr-tabular !px-2"
          // Campus flies collected coins to this element's coin icon (`data-coin-total-icon`).
          data-coin-total-anchor=""
        >
          {compact(shownCoins)}
        </GuildButton>
      </GuildTooltip>
      <GuildTooltip content={seatsLabel} side="bottom">
        <GuildButton size="xs" variant="ghost" leadingIcon={<Users size={14} strokeWidth={2.4} />} aria-label={seatsLabel} onClick={openRoster} className="pcr-tabular !px-2">
          {seats.active}/{seats.total}
        </GuildButton>
      </GuildTooltip>
    </GuildPanel>
  );
}

/**
 * Guild Treasury & Analytics: the four strictly separated ledgers (§5.3, §8.2) in their own tabs
 * (quotas, usage & cost, context fill, careers & rewards are never summed into one number), and the
 * history of turns and approvals.
 */
import { RefreshCw } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useState } from "react";

import { useI18n } from "../../i18n";
import type { StatsTab } from "../../stores";
import { useGuildCoins, useGuildStore, useUiStore } from "../../stores";
import type { GuildTabItem } from "../../ui";
import { GuildAssetIcon, GuildButton, GuildModal, GuildTabPanel, GuildTabs } from "../../ui";
import { ApprovalsLedgerTab } from "./ApprovalsLedgerTab";
import { CareerRewardsLedgerTab } from "./CareerRewardsLedgerTab";
import { ContextFillLedgerTab } from "./ContextFillLedgerTab";
import { QuotasLedgerTab } from "./QuotasLedgerTab";
import { TurnsLedgerTab } from "./TurnsLedgerTab";
import { UsageCostLedgerTab } from "./UsageCostLedgerTab";

export function StatsModal(): ReactElement {
  const { t } = useI18n();
  const idBase = useId();
  const open = useUiStore((state) => state.statsOpen);
  const chosenTab = useUiStore((state) => state.statsTab);
  const setStatsOpen = useUiStore((state) => state.setStatsOpen);
  const refreshLedgers = useGuildStore((state) => state.refreshLedgers);
  const hasLedgers = useGuildStore((state) => state.ledgers !== null);
  const turnHistory = useGuildStore((state) => state.capabilities.turnHistory);
  const approvalHistory = useGuildStore((state) => state.capabilities.approvalHistory);
  const coins = useGuildCoins();
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (open) void refreshLedgers();
  }, [open, refreshLedgers]);

  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    await refreshLedgers();
    setRefreshing(false);
  };

  const tabs: GuildTabItem<StatsTab>[] = [
    { id: "quotas", label: t("ledgers.accountQuota") },
    { id: "usage", label: t("ledgers.usageCost") },
    ...(turnHistory ? [{ id: "turns" as const, label: t("history.tab.turns") }] : []),
    ...(approvalHistory ? [{ id: "approvals" as const, label: t("history.tab.approvals") }] : []),
    { id: "context", label: t("ledgers.sessionContext") },
    { id: "careers", label: t("ledgers.rewards") },
  ];
  const tab = tabs.some(({ id }) => id === chosenTab) ? chosenTab : "quotas";

  return (
    <GuildModal
      open={open}
      onClose={() => setStatsOpen(false)}
      size="xl"
      fixedHeight
      title={t("stats.title")}
      subtitle={t("stats.subtitle", { coins })}
      emblem={<GuildAssetIcon name="coin" size={30} />}
      subHeader={
        <div className="flex flex-wrap items-center gap-2">
          <GuildTabs
            idBase={idBase}
            items={tabs}
            value={tab}
            onChange={(next) => setStatsOpen(true, next)}
            variant="ribbon"
            wrap
            dense
            aria-label={t("stats.ledgers")}
            className="min-w-0 flex-1"
          />
          <GuildButton size="sm" variant="ghost" leadingIcon={<RefreshCw />} loading={refreshing} onClick={() => void refresh()}>
            {t("stats.refresh")}
          </GuildButton>
        </div>
      }
      bodyClassName="flex flex-col gap-3"
    >
      {hasLedgers ? (
        <>
          <GuildTabPanel idBase={idBase} tabId="quotas" active={tab === "quotas"}>
            <QuotasLedgerTab />
          </GuildTabPanel>
          <GuildTabPanel idBase={idBase} tabId="usage" active={tab === "usage"}>
            <UsageCostLedgerTab />
          </GuildTabPanel>
          <GuildTabPanel idBase={idBase} tabId="turns" active={tab === "turns"}>
            <TurnsLedgerTab />
          </GuildTabPanel>
          <GuildTabPanel idBase={idBase} tabId="approvals" active={tab === "approvals"}>
            <ApprovalsLedgerTab />
          </GuildTabPanel>
          <GuildTabPanel idBase={idBase} tabId="context" active={tab === "context"}>
            <ContextFillLedgerTab />
          </GuildTabPanel>
          <GuildTabPanel idBase={idBase} tabId="careers" active={tab === "careers"}>
            <CareerRewardsLedgerTab />
          </GuildTabPanel>
        </>
      ) : (
        <p className="py-10 text-center text-[13px] text-ink-muted">{t("common.loading")}</p>
      )}
    </GuildModal>
  );
}

export default StatsModal;

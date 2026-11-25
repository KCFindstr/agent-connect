/**
 * Guild Pocket Companion — the phone (<640px) game HUD: compact top bar, one tab panel, and five
 * bottom tabs (Squad · Approvals · Chat · Campus · Stats). Modals (Whiteboard, Treasury, Settings)
 * still open on top as full-screen sheets.
 */
import type { ReactElement } from "react";
import { useId } from "react";

import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { cx } from "../../ui";
import { MobileApprovalsTab } from "./MobileApprovalsTab";
import { MobileCampusTab } from "./MobileCampusTab";
import { MobileChatTab } from "./MobileChatTab";
import { MobileSquadTab } from "./MobileSquadTab";
import { MobileStatsTab } from "./MobileStatsTab";
import { PocketTabBar } from "./PocketTabBar";
import { PocketTopBar } from "./PocketTopBar";

export function PocketCompanionShell(): ReactElement {
  const { t } = useI18n();
  const panelId = useId();
  const tab = useUiStore((state) => state.mobileTab);
  const campus = tab === "campus";

  return (
    <div className="pcr-sunlit fixed inset-0 flex flex-col bg-parchment">
      <PocketTopBar />
      <main id={panelId} aria-label={t(`mobile.tab.${tab}`)} className={cx("flex min-h-0 flex-1 flex-col", campus ? "overflow-hidden" : "pcr-scroll overflow-y-auto px-3 py-3")}>
        {tab === "squad" ? <MobileSquadTab /> : null}
        {tab === "approvals" ? <MobileApprovalsTab /> : null}
        {tab === "chat" ? <MobileChatTab /> : null}
        {campus ? <MobileCampusTab /> : null}
        {tab === "stats" ? <MobileStatsTab /> : null}
      </main>
      <PocketTabBar panelId={panelId} />
    </div>
  );
}

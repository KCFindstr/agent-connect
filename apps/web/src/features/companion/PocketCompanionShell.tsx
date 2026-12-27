/**
 * Guild Pocket Companion, the phone (<640px) game HUD: compact top bar, one tab panel, and five
 * bottom tabs (Squad · Approvals · Chat · Campus · Stats). Modals (Whiteboard, Treasury, Settings)
 * still open on top as full-screen sheets.
 */
import type { ReactElement } from "react";
import { useEffect, useId } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { applyPhonePageEdge, cx } from "../../ui";
import { MobileApprovalsTab } from "./MobileApprovalsTab";
import { MobileCampusTab } from "./MobileCampusTab";
import { MobileChatTab } from "./MobileChatTab";
import { MobileSquadTab } from "./MobileSquadTab";
import { MobileStatsTab } from "./MobileStatsTab";
import { PocketTabBar } from "./PocketTabBar";
import { PocketTopBar } from "./PocketTopBar";
import { PocketViewer } from "./PocketViewer";
import { useCompanionSignOut } from "./useCompanionSignOut";

export function PocketCompanionShell(): ReactElement {
  const { t } = useI18n();
  const panelId = useId();
  const tab = useUiStore((state) => state.mobileTab);
  // The campus and the chat lay out their own space; the other tabs scroll as one page.
  const fills = tab === "campus" || tab === "chat";
  const live = useGuildStore((state) => state.transportMode === "companion");
  const { ask, dialog } = useCompanionSignOut();
  const onSessionAction = (): void => {
    if (live) ask();
    else useUiStore.getState().setCompanionLockPreview(true);
  };
  useEffect(() => {
    useUiStore.getState().setPocketHosted(true);
    return () => useUiStore.getState().setPocketHosted(false);
  }, []);
  useEffect(applyPhonePageEdge, []);
  return (
    // Not `fixed`, for the color of the strip above the page in Safari (see `GuildPlayground`).
    <div className="pcr-sunlit absolute inset-0 isolate flex flex-col bg-parchment">
      <PocketTopBar live={live} onSessionAction={onSessionAction} />
      <main id={panelId} aria-label={t(`mobile.tab.${tab}`)} className={cx("flex min-h-0 flex-1 flex-col", fills ? "overflow-hidden" : "pcr-scroll overflow-y-auto px-3 py-3")}>
        {tab === "squad" ? <MobileSquadTab /> : null}
        {tab === "approvals" ? <MobileApprovalsTab /> : null}
        {tab === "chat" ? <MobileChatTab /> : null}
        {tab === "campus" ? <MobileCampusTab /> : null}
        {tab === "stats" ? <MobileStatsTab live={live} onSessionAction={onSessionAction} /> : null}
      </main>
      <PocketTabBar panelId={panelId} />
      <PocketViewer />
      {dialog}
    </div>
  );
}

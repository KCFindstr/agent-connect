/** Five big thumb-reachable game tabs along the bottom edge (with the pending-approval count). */
import type { LucideIcon } from "lucide-react";
import { BarChart3, BellRing, Map as MapIcon, MessagesSquare, Users } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { MobileTab } from "../../stores";
import { useChatUnreadStore, usePendingApprovals, useUiStore } from "../../stores";
import { CountBubble, cx } from "../../ui";

const TABS: ReadonlyArray<{ id: MobileTab; icon: LucideIcon }> = [
  { id: "squad", icon: Users },
  { id: "approvals", icon: BellRing },
  { id: "chat", icon: MessagesSquare },
  { id: "campus", icon: MapIcon },
  { id: "stats", icon: BarChart3 },
];

export function PocketTabBar({ panelId }: { panelId: string }): ReactElement {
  const { t } = useI18n();
  const active = useUiStore((state) => state.mobileTab);
  const setMobileTab = useUiStore((state) => state.setMobileTab);
  const pending = usePendingApprovals().length;
  const unreadChat = useChatUnreadStore((state) => state.totalUnread);

  return (
    <nav
      aria-label={t("pocket.tabs")}
      className="pcr-panel pcr-panel--no-inner pcr-wood-bar flex-none rounded-none border-x-0 border-b-0 border-t-2 border-gold-deep p-0 shadow-[inset_0_1px_0_rgb(255_249_238_/_0.4)]"
    >
      <ul className="relative z-[1] grid grid-cols-5 items-stretch">
        {TABS.map(({ id, icon: Icon }) => {
          const selected = id === active;
          const badgeCount = id === "approvals" ? pending : id === "chat" ? unreadChat : 0;
          return (
            <li key={id} className="min-w-0 border-s border-ink/25 first:border-s-0">
              <button
                type="button"
                aria-current={selected ? "page" : undefined}
                aria-controls={panelId}
                aria-label={badgeCount > 0 ? `${t(`mobile.tab.${id}`)} (${badgeCount})` : undefined}
                onClick={() => setMobileTab(id)}
                className={cx(
                  "relative flex h-full min-h-[64px] w-full min-w-0 flex-col items-center justify-center gap-1 rounded-none px-1 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] text-[10.5px] font-extrabold leading-tight transition-colors focus-visible:outline-offset-[-3px] sm:text-[11px]",
                  selected
                    ? "bg-parchment-elevated text-ink shadow-[inset_0_2px_0_var(--color-gold-hi)] [text-shadow:none]"
                    : "text-parchment-elevated hover:bg-oak-light/25",
                )}
              >
                <span className="inline-flex items-center justify-center">
                  <span className="relative inline-flex h-5 w-5 items-center justify-center">
                    <Icon size={20} strokeWidth={selected ? 2.6 : 2.1} aria-hidden="true" />
                    {badgeCount > 0 ? (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute -top-1.5 left-[calc(100%-4px)]"
                      >
                        <CountBubble count={badgeCount} />
                      </span>
                    ) : null}
                  </span>
                </span>
                <span className="max-w-full truncate">{t(`mobile.tab.${id}`)}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

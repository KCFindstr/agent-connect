/** Five big thumb-reachable game tabs along the bottom edge (with the pending-approval count). */
import type { LucideIcon } from "lucide-react";
import { BarChart3, BellRing, Map as MapIcon, MessagesSquare, Users } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { MobileTab } from "../../stores";
import { usePendingApprovals, useUiStore } from "../../stores";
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

  return (
    <nav aria-label={t("pocket.tabs")} className="pcr-panel pcr-panel--wood flex-none rounded-none border-x-0 border-b-0 px-2.5 pt-2.5 pb-[max(0.65rem,env(safe-area-inset-bottom))]">
      <ul className="relative z-[1] grid grid-cols-5 gap-1">
        {TABS.map(({ id, icon: Icon }) => {
          const selected = id === active;
          return (
            <li key={id}>
              <button
                type="button"
                aria-current={selected ? "page" : undefined}
                aria-controls={panelId}
                onClick={() => setMobileTab(id)}
                className={cx(
                  "relative flex min-h-13 w-full flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 text-[11px] font-extrabold leading-tight transition-colors",
                  selected ? "bg-parchment-elevated text-ink shadow-sm [text-shadow:none]" : "text-parchment-elevated/90",
                )}
              >
                <Icon size={22} strokeWidth={selected ? 2.6 : 2.1} aria-hidden="true" />
                {t(`mobile.tab.${id}`)}
                {id === "approvals" && pending > 0 ? <CountBubble count={pending} className="absolute top-1 right-[18%]" /> : null}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

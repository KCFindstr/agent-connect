/** A seat's `/btw` side chat in its own workbench tab. Closing the tab ends the side chat (see `btwTabSync`). */
import { MessageSquare, X } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useBtwStore, useSeat, useUiStore } from "../../stores";
import { CharacterPortraitFrame, GuildButton, seatVisualFamily } from "../../ui";
import { BtwChatView, useCanAskBtw } from "../inspector/BtwPanel";
import type { WorkbenchTab } from "./workbenchTypes";

export interface BtwTabPaneProps {
  groupId: string;
  tab: WorkbenchTab;
}

export function BtwTabPane({ groupId, tab }: BtwTabPaneProps): ReactElement {
  const { t } = useI18n();
  const seatId = tab.seatId ?? null;
  const seat = useSeat(seatId);
  const entry = useBtwStore((state) => (seatId ? (state.bySeat[seatId] ?? null) : null));
  const canAsk = useCanAskBtw(seat?.harness);
  if (!seat) return <p role="status" className="p-4 text-center text-[13px] text-ink-muted">{t("workbench.pane.unavailable")}</p>;
  return (
    <BtwChatView
      seat={seat}
      entry={entry}
      canAsk={canAsk}
      lead={
        <span title={seat.displayName} className="inline-flex max-w-full min-w-0 shrink items-center gap-1.5 rounded-pill border border-gold/50 bg-parchment-elevated py-0.5 ps-0.5 pe-2">
          <CharacterPortraitFrame family={seatVisualFamily(seat)} name={seat.displayName} seatRole={seat.seatRole} size={20} showCrown={false} framed={false} className="flex-none" />
          <span className="min-w-0 truncate text-[12.5px] font-extrabold text-ink">{seat.displayName}</span>
        </span>
      }
      actions={
        <>
          <GuildButton
            size="xs"
            variant="ghost"
            leadingIcon={<MessageSquare />}
            title={t("btw.openConversation")}
            aria-label={t("btw.openConversation")}
            onClick={() => useUiStore.getState().openWorkbenchTab({ kind: "seat_chat", seatId: seat.seatId, title: seat.displayName }, { preview: false })}
          >
            <span className="hidden @[34rem]:inline">{t("btw.openConversation")}</span>
          </GuildButton>
          <GuildButton size="xs" variant="ghost" iconOnly title={t("btw.dismiss")} aria-label={t("btw.dismiss")} onClick={() => useUiStore.getState().closeWorkbenchTab(groupId, tab.id)}>
            <X />
          </GuildButton>
        </>
      }
    />
  );
}

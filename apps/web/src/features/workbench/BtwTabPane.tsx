/** A `/btw` side chat in its own workbench tab. */
import { MessageSquare } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useSeat, useUiStore } from "../../stores";
import { CharacterPortraitFrame, GuildButton, seatVisualFamily } from "../../ui";
import { BtwChatView } from "../inspector/BtwPanel";
import type { WorkbenchTab } from "./workbenchTypes";

export function BtwTabPane({ tab }: { tab: WorkbenchTab }): ReactElement {
  const { t } = useI18n();
  const seat = useSeat(tab.seatId ?? null);
  if (!seat || tab.btwId === undefined) return <p role="status" className="p-4 text-center text-[13px] text-ink-muted">{t("workbench.pane.unavailable")}</p>;
  return (
    <BtwChatView
      btwId={tab.btwId}
      seat={seat}
      lead={
        <span title={seat.displayName} className="inline-flex max-w-full min-w-0 shrink items-center gap-1.5 rounded-pill border border-gold/50 bg-parchment-elevated py-0.5 ps-0.5 pe-2">
          <CharacterPortraitFrame family={seatVisualFamily(seat)} name={seat.displayName} seatRole={seat.seatRole} size={20} showCrown={false} framed={false} className="flex-none" />
          <span className="min-w-0 truncate text-[12.5px] font-extrabold text-ink">{seat.displayName}</span>
        </span>
      }
      actions={
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          title={t("btw.openConversation")}
          aria-label={t("btw.openConversation")}
          onClick={() => useUiStore.getState().openWorkbenchTab({ kind: "seat_chat", seatId: seat.seatId, title: seat.displayName }, { preview: false })}
        >
          <MessageSquare />
        </GuildButton>
      }
    />
  );
}

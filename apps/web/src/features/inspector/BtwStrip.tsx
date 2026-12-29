/** The seat's open `/btw` side chats, above its message box: each opens on a click and stays until it is closed. */
import type { SeatId } from "@acr/shared-types";
import { X } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { isBtwActive, openBtw, seatBtws, useBtwStore } from "../../stores";
import { LiveLabel } from "../shared/WorkViews";
import { BtwBadge } from "./BtwPanel";

function BtwItem({ btwId }: { btwId: string }): ReactElement {
  const { t } = useI18n();
  const title = useBtwStore((state) => state.byId[btwId]?.title ?? "") || t("btw.title");
  const answering = useBtwStore((state) => isBtwActive(state.byId[btwId]));
  return (
    <li className="flex h-6 max-w-[16rem] min-w-0 items-center rounded-pill text-[12px] font-bold text-ink-soft hover:bg-vellum">
      <button
        type="button"
        title={answering ? `${title} · ${t("btw.status.streaming")}` : title}
        onClick={() => openBtw(btwId)}
        className="flex h-full min-w-0 cursor-pointer items-center rounded-pill ps-2 pe-1 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-sky"
      >
        <LiveLabel live={answering}>{title}</LiveLabel>
      </button>
      <button
        type="button"
        title={t("btw.dismiss")}
        aria-label={t("btw.dismiss")}
        onClick={() => useBtwStore.getState().confirmClose(btwId)}
        className="grid size-6 flex-none cursor-pointer place-items-center rounded-pill text-ink-muted hover:bg-rose/20 hover:text-rose-deep focus-visible:outline-2 focus-visible:outline-sky"
      >
        <X size={12} strokeWidth={2.6} aria-hidden="true" />
      </button>
    </li>
  );
}

export function BtwStrip({ seatId }: { seatId: SeatId }): ReactElement | null {
  const { t } = useI18n();
  // As text, so an answer that streams in does not draw the list again.
  const ids = useBtwStore((state) => seatBtws(state.byId, seatId).map(({ btwId }) => btwId).join("\n"));
  if (ids === "") return null;
  return (
    <div className="flex w-full min-w-0 items-start gap-1 rounded-xl border border-sky/50 bg-parchment-elevated/85 py-0.5 ps-2 pe-1">
      <span className="flex h-6 flex-none items-center">
        <BtwBadge />
      </span>
      <ul aria-label={t("btw.list")} className="pcr-scroll flex max-h-[4.5rem] min-w-0 flex-1 flex-wrap overflow-y-auto">
        {ids.split("\n").map((btwId) => (
          <BtwItem key={btwId} btwId={btwId} />
        ))}
      </ul>
    </div>
  );
}

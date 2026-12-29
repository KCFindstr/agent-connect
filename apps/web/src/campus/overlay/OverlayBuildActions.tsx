import type { ObjectId } from "@acr/shared-types";
import { Archive, Move, RefreshCw, RotateCw, Trash2 } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import { useI18n } from "../../i18n";
import { GuildButton, GuildToolbar, cx } from "../../ui";
import type { BuildActionsOverlayItem } from "../types";

export interface OverlayBuildActionsProps {
  item: BuildActionsOverlayItem;
  onTurn: (objectId: ObjectId, quarterTurns: 1 | 2) => boolean;
  onMove: (objectId: ObjectId, clientX?: number, clientY?: number) => void;
  onRemove: (objectId: ObjectId) => void;
  onHoverChange: (hovered: boolean) => void;
}

/** Build Mode quick actions standing above the selected or hovered piece of furniture or Project Carpet. */
export function OverlayBuildActions({ item, onTurn, onMove, onRemove, onHoverChange }: OverlayBuildActionsProps): ReactElement {
  const { t } = useI18n();
  const removeLabel = item.sendsToStorage ? t("build.sendToStorage") : t("build.remove");
  // The turn that did not fit, shown on its button while the red footprint flashes on the floor.
  // A fresh object per blocked click, so pressing again restarts the timer with the floor flash.
  const [blockedTurn, setBlockedTurn] = useState<{ turn: 1 | 2 } | null>(null);
  const blocked = blockedTurn?.turn ?? null;
  useEffect(() => {
    if (blockedTurn === null) return undefined;
    const timer = window.setTimeout(() => setBlockedTurn(null), 900);
    return () => window.clearTimeout(timer);
  }, [blockedTurn]);
  const turn = (quarterTurns: 1 | 2): void => {
    setBlockedTurn(onTurn(item.objectId, quarterTurns) ? null : { turn: quarterTurns });
  };
  const turnButton = (quarterTurns: 1 | 2, label: string, icon: ReactElement): ReactElement => {
    const title = blocked === quarterTurns ? t("build.turnBlocked") : label;
    return (
      <GuildButton size="xs" variant="ghost" iconOnly aria-label={label} title={title} onClick={() => turn(quarterTurns)} className={cx(blocked === quarterTurns && "bg-rose/25 text-rose-deep")}>
        {icon}
      </GuildButton>
    );
  };
  return (
    <div
      className="pointer-events-auto -translate-x-1/2 -translate-y-full pb-2"
      onPointerEnter={(event) => event.pointerType !== "touch" && onHoverChange(true)}
      onPointerLeave={(event) => event.pointerType !== "touch" && onHoverChange(false)}
    >
      <GuildToolbar aria-label={t("build.quickActions")}>
        {item.isCarpet ? null : (
          <>
            {turnButton(1, `${t("build.rotate")} (R)`, <RotateCw />)}
            {turnButton(2, t("build.flip"), <RefreshCw />)}
            <span role="status" className="sr-only">
              {blocked !== null ? t("build.turnBlocked") : ""}
            </span>
          </>
        )}
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-label={item.isCarpet ? t("build.carpet.moveRedraw") : t("build.move")}
          title={item.isCarpet ? t("build.carpet.moveRedraw") : t("build.move")}
          onClick={(event) =>
            onMove(
              item.objectId,
              event.detail > 0 ? event.clientX : undefined,
              event.detail > 0 ? event.clientY : undefined,
            )
          }
        >
          <Move />
        </GuildButton>
        {item.canRemove ? (
          <GuildButton size="xs" variant="ghost" iconOnly aria-label={removeLabel} title={removeLabel} onClick={() => onRemove(item.objectId)} className="text-rose-deep">
            {item.sendsToStorage ? <Archive /> : <Trash2 />}
          </GuildButton>
        ) : null}
      </GuildToolbar>
    </div>
  );
}

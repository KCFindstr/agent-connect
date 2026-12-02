/** Canonical mention handles with live campus spotlight. */
import type { SeatId } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import type { MentionDirectoryEntry } from "../../../services";
import { TargetSuggestions } from "../../shared/TargetSuggestions";

export interface MentionSuggestionsProps {
  listId: string;
  items: readonly MentionDirectoryEntry[];
  activeIndex: number;
  onHover: (index: number, seatId: SeatId | null) => void;
  onPick: (entry: MentionDirectoryEntry) => void;
}

export function MentionSuggestions({ listId, items, activeIndex, onHover, onPick }: MentionSuggestionsProps): ReactElement {
  const { t } = useI18n();
  return (
    <TargetSuggestions
      listId={listId}
      title={t("composer.mentions.title")}
      items={items.map((entry) => ({ ...entry, key: entry.seat.seatId, label: "@" + entry.handle }))}
      activeIndex={activeIndex}
      onHover={(index, entry) => onHover(index, entry?.seat.seatId ?? null)}
      onPick={onPick}
    />
  );
}

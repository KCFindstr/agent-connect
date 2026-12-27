/**
 * Ctrl+K / ⌘K command palette: fuzzy search across quick actions, seats, subagents, and Project Pods,
 * shown through the shared `SearchPicker`.
 */
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { CharacterPortraitFrame, GuildModal, PodShapeGlyph, seatVisualFamily } from "../../ui";
import { SearchPicker, usePickerOpening } from "../shared/SearchPicker";
import type { CanvasActions, PaletteVisual } from "./paletteItems";
import { usePaletteResults } from "./paletteItems";

function ItemVisual({ visual }: { visual: PaletteVisual }): ReactElement {
  switch (visual.kind) {
    case "action": {
      const Icon = visual.icon;
      return (
        <span className="pcr-palette-action-icon pcr-palette-icon grid size-8 flex-none place-items-center rounded-pill border-2 border-gold/60 bg-vellum text-oak">
          <Icon size={16} strokeWidth={2.4} aria-hidden="true" />
        </span>
      );
    }
    case "seat":
      return <CharacterPortraitFrame family={seatVisualFamily(visual.seat)} name={visual.seat.displayName} seatRole={visual.seat.seatRole} size={32} showCrown={false} framed={false} />;
    case "subagent":
      return <CharacterPortraitFrame family={visual.family} name={visual.name} size={28} showCrown={false} framed={false} className="mx-0.5" />;
    case "pod":
      return <PodShapeGlyph pod={visual.pod} size={28} className="mx-0.5" />;
  }
}

export interface CommandPaletteModalProps {
  canvas: CanvasActions;
}

export function CommandPaletteModal({ canvas }: CommandPaletteModalProps): ReactElement {
  const { t } = useI18n();
  const open = useUiStore((state) => state.paletteOpen);
  const setPaletteOpen = useUiStore((state) => state.setPaletteOpen);
  const { query, setQuery, opening } = usePickerOpening(open);
  const results = usePaletteResults(query, canvas);
  const items = useMemo(() => results.map((item) => ({ ...item, visual: <ItemVisual visual={item.visual} /> })), [results]);

  return (
    <GuildModal open={open} onClose={() => setPaletteOpen(false)} hideCloseButton size="lg" aria-label={t("palette.title")} className="pcr-palette-modal" bodyClassName="flex flex-col gap-2 pt-3">
      <SearchPicker
        opening={opening}
        label={t("palette.title")}
        placeholder={t("cmdk.placeholder")}
        empty={t("palette.empty")}
        query={query}
        onQueryChange={setQuery}
        items={items}
        groupLabel={(group) => t(`cmdk.group.${group}`)}
        onPick={(item) => {
          setPaletteOpen(false);
          item.run();
        }}
        onClose={() => setPaletteOpen(false)}
      />
    </GuildModal>
  );
}

/**
 * Ctrl+K / ⌘K command palette: IME-safe fuzzy search across quick actions, seats, subagents, and
 * Project Pods, with an ARIA combobox + grouped listbox and ↑/↓/Home/End/Enter navigation.
 */
import { CornerDownLeft, Search } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { CharacterPortraitFrame, GuildCloseButton, GuildModal, GuildTextField, PodShapeGlyph, cx } from "../../ui";
import type { CanvasActions, PaletteItem, PaletteVisual } from "./paletteItems";
import { usePaletteResults } from "./paletteItems";

function ItemVisual({ visual }: { visual: PaletteVisual }): ReactElement {
  switch (visual.kind) {
    case "action": {
      const Icon = visual.icon;
      return (
        <span className="pcr-palette-action-icon pcr-palette-icon grid size-8 flex-none place-items-center rounded-full border-2 border-gold/60 bg-vellum text-oak">
          <Icon size={16} strokeWidth={2.4} aria-hidden="true" />
        </span>
      );
    }
    case "seat":
      return <CharacterPortraitFrame family={visual.seat.canonicalModelFamily} name={visual.seat.displayName} seatRole={visual.seat.seatRole} size={32} showCrown={false} framed={false} />;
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
  const listId = useId();
  const open = useUiStore((state) => state.paletteOpen);
  const setPaletteOpen = useUiStore((state) => state.setPaletteOpen);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const results = usePaletteResults(query, canvas);
  const index = Math.min(active, Math.max(results.length - 1, 0));
  const activeItem = results[index];

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
  }, [open]);

  useEffect(() => {
    if (!activeItem) return;
    listRef.current?.querySelector(`[data-palette-id="${CSS.escape(activeItem.id)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeItem]);

  const run = (item: PaletteItem | undefined): void => {
    if (!item) return;
    setPaletteOpen(false);
    item.run();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    const count = results.length;
    if (count === 0) return;
    const moves: Partial<Record<string, number>> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: count - 1, PageDown: index + 5, PageUp: index - 5 };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setActive(event.key === "ArrowDown" || event.key === "ArrowUp" ? (next + count) % count : Math.min(Math.max(next, 0), count - 1));
  };

  return (
    <GuildModal open={open} onClose={() => setPaletteOpen(false)} hideCloseButton size="lg" aria-label={t("palette.title")} className="pcr-palette-modal" bodyClassName="flex flex-col gap-2 pt-3">
      <div className="flex items-center gap-2">
        <GuildTextField
          data-autofocus
          role="combobox"
          aria-label={t("palette.title")}
          aria-expanded={results.length > 0}
          aria-controls={results.length > 0 ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={activeItem ? `${listId}-${activeItem.id}` : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={t("cmdk.placeholder")}
          leadingIcon={<Search size={16} />}
          value={query}
          onValueChange={(value) => {
            setQuery(value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          onEnter={() => run(activeItem)}
          className="min-w-0 flex-1"
        />
        <GuildCloseButton onClick={() => setPaletteOpen(false)} className="flex-none" />
      </div>
      {results.length === 0 ? (
        <div role="status" aria-live="polite" className="pcr-palette-empty px-1 py-8 text-center text-[13px] text-ink-muted">
          {t("palette.empty")}
        </div>
      ) : (
        <div ref={listRef} id={listId} role="listbox" aria-label={t("palette.title")} className="pcr-palette-list pcr-scroll max-h-[55dvh] overflow-y-auto px-1">
          {[...new Set(results.map((item) => item.group))].map((group) => {
            const items = results.filter((item) => item.group === group);
            if (items.length === 0) return null;
            const headingId = `${listId}-group-${group}`;
            return (
              <div key={group} role="group" aria-labelledby={headingId} className="pcr-palette-group mb-1.5">
                <p id={headingId} role="presentation" className="pcr-palette-group-label px-2 pt-1.5 pb-1 text-[11px] font-extrabold tracking-wide text-ink-muted uppercase">
                  {t(`cmdk.group.${group}`)}
                </p>
                {items.map((item) => {
                  const selected = item === activeItem;
                  return (
                    <div
                      key={item.id}
                      id={`${listId}-${item.id}`}
                      data-palette-id={item.id}
                      role="option"
                      aria-selected={selected}
                      onMouseMove={() => setActive(results.indexOf(item))}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => run(item)}
                      className={cx(
                        "pcr-palette-option flex cursor-pointer items-center gap-2.5 rounded-xl border-2 px-2 py-1.5",
                        selected ? "border-sky/60 bg-sky/15" : "border-transparent hover:bg-vellum",
                      )}
                    >
                      <ItemVisual visual={item.visual} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13.5px] font-extrabold text-ink">{item.title}</span>
                        <span className="block truncate text-[11.5px] text-ink-muted">{item.subtitle}</span>
                      </span>
                      {selected ? <CornerDownLeft size={14} aria-hidden="true" className="flex-none text-ink-muted" /> : null}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
      <p className="pcr-palette-footer border-t border-gold/35 px-1 pt-2 text-[11px] text-ink-muted">{t("palette.hint")}</p>
    </GuildModal>
  );
}

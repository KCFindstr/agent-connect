/**
 * The search-and-pick list behind the command palette, for any set of things: a search box that owns
 * the keys (arrows, Home/End, Page Up/Down, Enter), an ARIA combobox over a grouped listbox, and a key
 * hint. Callers rank the items for the query (see `rankMatches`) and decide what picking one does.
 */
import { CornerDownLeft, Search } from "lucide-react";
import type { KeyboardEvent, ReactElement, ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { GuildCloseButton, GuildModal, GuildTextField, cx } from "../../ui";

export interface SearchPickerItem {
  id: string;
  title: string;
  subtitle: string;
  visual: ReactNode;
  /** Items sharing a group sit under one heading, in the order the groups first appear. */
  group?: string;
}

export interface SearchPickerProps<T extends SearchPickerItem> {
  label: string;
  placeholder: string;
  query: string;
  onQueryChange: (query: string) => void;
  /** Already ranked for `query`. */
  items: readonly T[];
  groupLabel?: (group: NonNullable<T["group"]>) => string;
  onPick: (item: T) => void;
  onClose: () => void;
  /** Key hint under the list; the palette's "Enter run" by default. */
  hint?: string;
  /** Shown when nothing matches; a plain "No matches" by default. */
  empty?: string;
  /** A new value puts the highlight back on the first item (each opening; see `usePickerOpening`). */
  opening?: number;
}

export function SearchPicker<T extends SearchPickerItem>({ label, placeholder, query, onQueryChange, items, groupLabel, onPick, onClose, hint, empty, opening }: SearchPickerProps<T>): ReactElement {
  const { t } = useI18n();
  const listId = useId();
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  // Keys walk the list as shown: grouped, in the order the groups first appear.
  const groups = [...new Set(items.map((item) => item.group))];
  const ordered = groups.flatMap((group) => items.filter((item) => item.group === group));
  const index = Math.min(active, Math.max(ordered.length - 1, 0));
  const activeItem = ordered[index];
  const activeId = activeItem?.id;

  useEffect(() => setActive(0), [opening]);

  useEffect(() => {
    if (activeId === undefined) return;
    listRef.current?.querySelector(`[data-picker-id="${CSS.escape(activeId)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    const count = ordered.length;
    if (count === 0) return;
    const moves: Partial<Record<string, number>> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: count - 1, PageDown: index + 5, PageUp: index - 5 };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setActive(event.key === "ArrowDown" || event.key === "ArrowUp" ? (next + count) % count : Math.min(Math.max(next, 0), count - 1));
  };

  return (
    <>
      <div className="flex items-center gap-2">
        <GuildTextField
          data-autofocus
          role="combobox"
          aria-label={label}
          aria-expanded={items.length > 0}
          aria-controls={items.length > 0 ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={activeItem ? `${listId}-${activeItem.id}` : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholder}
          leadingIcon={<Search size={16} />}
          value={query}
          onValueChange={(value) => {
            onQueryChange(value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          onEnter={() => {
            if (activeItem) onPick(activeItem);
          }}
          className="min-w-0 flex-1"
        />
        <GuildCloseButton onClick={onClose} className="flex-none" />
      </div>
      {items.length === 0 ? (
        <div role="status" aria-live="polite" className="pcr-palette-empty px-1 py-8 text-center text-[13px] text-ink-muted">
          {empty ?? t("picker.empty")}
        </div>
      ) : (
        <div ref={listRef} id={listId} role="listbox" aria-label={label} className="pcr-palette-list pcr-scroll max-h-[55dvh] overflow-y-auto px-1">
          {groups.map((group) => {
            const headingId = `${listId}-group-${group ?? ""}`;
            const labelled = group !== undefined && groupLabel !== undefined;
            return (
              <div key={group ?? ""} role={labelled ? "group" : "presentation"} aria-labelledby={labelled ? headingId : undefined} className="pcr-palette-group mb-1.5">
                {labelled ? (
                  <p id={headingId} role="presentation" className="pcr-palette-group-label px-2 pt-1.5 pb-1 text-[11px] font-extrabold tracking-wide text-ink-muted uppercase">
                    {groupLabel(group)}
                  </p>
                ) : null}
                {ordered
                  .filter((item) => item.group === group)
                  .map((item) => {
                    const selected = item === activeItem;
                    return (
                      <div
                        key={item.id}
                        id={`${listId}-${item.id}`}
                        data-picker-id={item.id}
                        role="option"
                        aria-selected={selected}
                        onMouseMove={() => setActive(ordered.indexOf(item))}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => onPick(item)}
                        className={cx(
                          "pcr-palette-option flex cursor-pointer items-center gap-2.5 rounded-xl border-2 px-2 py-1.5",
                          selected ? "border-sky/60 bg-sky/15" : "border-transparent hover:bg-vellum",
                        )}
                      >
                        {item.visual}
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
      <p className="pcr-palette-footer border-t border-gold/35 px-1 pt-2 text-[11px] text-ink-muted">{hint ?? t("palette.hint")}</p>
    </>
  );
}

export interface SearchPickerModalProps<T extends SearchPickerItem> extends Omit<SearchPickerProps<T>, "query" | "onQueryChange" | "items"> {
  open: boolean;
  /** Every item; the modal ranks them for what is typed. */
  items: readonly T[];
  rank: (items: readonly T[], query: string) => T[];
}

/** Clears the query on each opening and counts openings, for `SearchPicker`'s `opening`. */
export function usePickerOpening(open: boolean): { query: string; setQuery: (query: string) => void; opening: number } {
  const [query, setQuery] = useState("");
  const [opening, setOpening] = useState(0);
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setOpening((count) => count + 1);
  }, [open]);
  return { query, setQuery, opening };
}

/** A `SearchPicker` in its own modal, styled like the command palette. */
export function SearchPickerModal<T extends SearchPickerItem>({ open, items, rank, onClose, label, ...rest }: SearchPickerModalProps<T>): ReactElement {
  const { query, setQuery, opening } = usePickerOpening(open);
  return (
    <GuildModal open={open} onClose={onClose} hideCloseButton size="lg" aria-label={label} className="pcr-palette-modal" bodyClassName="flex flex-col gap-2 pt-3">
      <SearchPicker {...rest} opening={opening} label={label} query={query} onQueryChange={setQuery} items={rank(items, query)} onClose={onClose} />
    </GuildModal>
  );
}

/**
 * Shared type-to-filter agent picker built on `AgentChip` + `GuildPopover` + `TargetSuggestions`.
 * Replaces native `<select>` dropdowns for task assignees and assignee filters while matching the
 * exact character-portrait picker used by Quick Prompt and `@mentions`.
 */
import type { ProjectPod, SeatId, SeatInstance } from "@acr/shared-types";
import { Check, ChevronDown, Search, UserRound, UserX } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useId, useMemo, useRef, useState } from "react";

import { isImeComposing } from "../../hooks";
import { useI18n } from "../../i18n";
import { GuildPopover, cx, seatVisualFamily } from "../../ui";
import { AgentChip } from "./RichChips";
import { TargetSuggestions, type TargetSuggestion } from "./TargetSuggestions";

export interface AgentPickerExtraOption {
  key: string;
  label: string;
  active?: boolean;
  /** Icon hint for the non-seat row (`"unassigned"` or `"all"`). */
  iconKind?: "unassigned" | "all";
  onSelect: () => void;
}

export interface AgentPickerProps {
  seats: readonly SeatInstance[];
  pod?: ProjectPod | null;
  selectedSeat: SeatInstance | null;
  /** Fallback label when `selectedSeat` is null (e.g. "Unassigned" or "All assignees"). */
  placeholder: string;
  /** Optional raw seat id when the assigned seat is no longer in `seats` (e.g. retired). */
  fallbackSeatId?: SeatId | null;
  ariaLabel: string;
  title?: string;
  menuTitle: string;
  searchPlaceholder?: string;
  disabled?: boolean;
  prefer?: "above" | "below";
  className?: string;
  onSelectSeat: (seatId: SeatId) => void;
  /** Non-seat options appended below the filtered agents (such as "Unassigned" or "All assignees"). */
  extraOptions?: readonly AgentPickerExtraOption[];
}

interface SeatTargetItem extends TargetSuggestion {
  seat: SeatInstance;
}

export function AgentPicker({
  seats,
  pod = null,
  selectedSeat,
  placeholder,
  fallbackSeatId = null,
  ariaLabel,
  title,
  menuTitle,
  searchPlaceholder,
  disabled = false,
  prefer = "below",
  className,
  onSelectSeat,
  extraOptions = [],
}: AgentPickerProps): ReactElement {
  const { t } = useI18n();
  const listId = useId();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const isOpen = open && !disabled;

  const trimmed = query.trim().toLowerCase();

  const seatItems = useMemo<SeatTargetItem[]>(() => {
    const filtered = trimmed
      ? seats.filter((seat) =>
          seat.displayName.toLowerCase().includes(trimmed) ||
          seat.seatId.toLowerCase().includes(trimmed) ||
          seat.harness.toLowerCase().includes(trimmed) ||
          seat.modelSlug.toLowerCase().includes(trimmed),
        )
      : seats;
    return filtered.map((seat) => ({
      key: seat.seatId,
      label: seat.displayName,
      seat,
      pod,
    }));
  }, [pod, seats, trimmed]);

  const visibleExtras = useMemo(
    () => (trimmed ? extraOptions.filter((opt) => opt.label.toLowerCase().includes(trimmed)) : extraOptions),
    [extraOptions, trimmed],
  );

  const totalCount = seatItems.length + visibleExtras.length;
  const clampedActive = totalCount === 0 ? -1 : Math.min(activeIndex, totalCount - 1);

  const close = (): void => {
    setOpen(false);
    setQuery("");
    setActiveIndex(0);
  };

  const toggle = (): void => {
    if (disabled) return;
    if (open) {
      close();
    } else {
      setQuery("");
      setActiveIndex(0);
      setOpen(true);
    }
  };

  const pickIndex = (index: number): void => {
    if (index < 0 || index >= totalCount) return;
    if (index < seatItems.length) {
      const picked = seatItems[index];
      if (picked) onSelectSeat(picked.seat.seatId);
    } else {
      const extra = visibleExtras[index - seatItems.length];
      extra?.onSelect();
    }
    close();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(event)) return;
    if (event.key === "ArrowDown" && totalCount > 0) {
      event.preventDefault();
      setActiveIndex((current) => (current + 1) % totalCount);
    } else if (event.key === "ArrowUp" && totalCount > 0) {
      event.preventDefault();
      setActiveIndex((current) => (current - 1 + totalCount) % totalCount);
    } else if (event.key === "Enter" && clampedActive >= 0) {
      event.preventDefault();
      pickIndex(clampedActive);
    }
  };

  const chevron = !disabled ? <ChevronDown size={11} strokeWidth={2.8} aria-hidden="true" className="ms-0.5 flex-none opacity-75" /> : null;
  const hasAssigned = selectedSeat !== null || fallbackSeatId !== null;

  return (
    <>
      {hasAssigned ? (
        <AgentChip
          label={selectedSeat?.displayName ?? fallbackSeatId ?? placeholder}
          modelFamily={selectedSeat ? seatVisualFamily(selectedSeat) : null}
          interactive={!disabled}
          onOpen={toggle}
          buttonRef={anchorRef}
          ariaLabel={ariaLabel}
          ariaHasPopup="dialog"
          ariaExpanded={isOpen}
          title={title ?? ariaLabel}
          trailing={chevron}
          className={cx("max-w-[11rem] text-[11.5px]", className)}
        />
      ) : (
        <button
          ref={anchorRef}
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          aria-haspopup="dialog"
          aria-expanded={isOpen}
          title={title ?? ariaLabel}
          onClick={toggle}
          className={cx(
            "rc-chip max-w-[11rem] cursor-pointer border-gold/45 bg-vellum/80 text-[11.5px] text-ink-soft hover:border-gold hover:bg-vellum hover:text-ink disabled:cursor-default disabled:opacity-70",
            className,
          )}
        >
          <UserRound size={11} strokeWidth={2.3} aria-hidden="true" className="flex-none opacity-75" />
          <span className="min-w-0 truncate">{placeholder}</span>
          {chevron}
        </button>
      )}
      <GuildPopover
        open={isOpen}
        onClose={close}
        anchorRef={anchorRef}
        initialFocusRef={inputRef}
        prefer={prefer}
        label={menuTitle}
        className="w-[17rem]"
      >
        <div className="flex items-center gap-1.5 border-b border-gold/35 px-2.5 py-1.5">
          <Search size={13} strokeWidth={2.4} aria-hidden="true" className="flex-none text-ink-muted" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder={searchPlaceholder ?? t("whiteboard.quests.pickAgentPlaceholder")}
            aria-label={menuTitle}
            aria-controls={listId}
            aria-activedescendant={clampedActive >= 0 ? `${listId}-${clampedActive}` : undefined}
            className="min-w-0 flex-1 bg-transparent text-[12px] font-semibold text-ink placeholder:text-ink-muted focus:outline-none"
          />
        </div>
        {totalCount === 0 ? (
          <p className="px-3 py-3 text-center text-[11.5px] text-ink-muted">
            {t("whiteboard.quests.noMatchingAgents")}
          </p>
        ) : (
          <TargetSuggestions
            inline
            hideHeader
            listId={listId}
            title={menuTitle}
            items={seatItems}
            activeIndex={clampedActive}
            onHover={(index) => setActiveIndex(index)}
            onPick={(item) => {
              onSelectSeat(item.seat.seatId);
              close();
            }}
          >
            {visibleExtras.map((extra, offset) => {
              const index = seatItems.length + offset;
              const active = index === clampedActive;
              return (
                <li
                  key={extra.key}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={active}
                  onMouseEnter={() => setActiveIndex(index)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    extra.onSelect();
                    close();
                  }}
                  className={cx(
                    "flex cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-[12px] font-bold text-ink-soft",
                    active ? "bg-lavender/15 text-ink" : "hover:bg-vellum hover:text-ink",
                    seatItems.length > 0 && offset === 0 && "mt-0.5 border-t border-gold/25 pt-2",
                  )}
                >
                  {extra.iconKind === "unassigned" ? (
                    <UserX size={14} strokeWidth={2.2} aria-hidden="true" className="flex-none text-ink-muted" />
                  ) : (
                    <UserRound size={14} strokeWidth={2.2} aria-hidden="true" className="flex-none text-ink-muted" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{extra.label}</span>
                  {extra.active ? <Check size={13} strokeWidth={2.8} aria-hidden="true" className="flex-none text-oak" /> : null}
                </li>
              );
            })}
          </TargetSuggestions>
        )}
      </GuildPopover>
    </>
  );
}

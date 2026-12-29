/**
 * Collapsible Quick-Prompt / Project-Talk pill. Expands on click or `/` while the canvas owns the
 * keyboard (never Ctrl+K: that chord belongs to the command palette alone). An empty composer
 * collapses after send, Escape, a click outside, or Tab out, so the canvas stays wide open.
 */
import type { DispatchTarget } from "@acr/shared-types";
import { ChevronDown, MessageCircle } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { isCanvasHotkeyAllowed } from "../../hooks";
import { useI18n } from "../../i18n";
import { useGuildStore, useMentionDirectory, useUiStore } from "../../stores";
import { getDevicePref } from "../../stores/devicePrefs";
import { GuildButton, GuildPanel } from "../../ui";
import { ComposerBar } from "../inspector/ComposerBar";
import { seatSupportsBtw } from "../inspector/composer/composerModel";
import { TargetSuggestions } from "../shared/TargetSuggestions";
import { useQuickPromptTemplates } from "./quickPromptTemplates";

type TargetKey = `seat:${string}` | `pod:${string}`;

function toTarget(key: TargetKey): DispatchTarget {
  return key.startsWith("pod:") ? { kind: "project_talk", projectId: key.slice(4) } : { kind: "seat", seatId: key.slice(5) };
}

/** Typed text or attached files keep the panel open when focus or a click goes elsewhere. */
function holdsDraft(panel: Element): boolean {
  return Boolean(panel.querySelector("textarea")?.value.trim()) || panel.querySelector("[data-draft-files]") !== null;
}

export function QuickPromptPill(): ReactElement {
  const { t } = useI18n();
  const expanded = useUiStore((state) => state.quickPromptExpanded);
  const setExpanded = useUiStore((state) => state.setQuickPromptExpanded);
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const directory = useMentionDirectory();
  const pods = useGuildStore((state) => state.snapshot?.projects);
  const [targetKey, setTargetKey] = useState<TargetKey | null>(null);
  const starters = useQuickPromptTemplates();
  const listId = useId();
  const pickerRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [cursor, setCursor] = useState(0);

  const options = useMemo(
    () => [
      ...directory.map(({ seat, pod }) => ({ key: ("seat:" + seat.seatId) as TargetKey, label: seat.displayName, seat, pod })),
      ...(pods ?? [])
        .filter((pod) => pod.orphanedAt === null)
        .map((pod) => ({ key: ("pod:" + pod.id) as TargetKey, label: pod.name, seat: null, pod })),
    ],
    [directory, pods],
  );
  const activeOption = options.find((option) => option.key === targetKey)
    ?? options.find((option) => option.seat?.seatId === selectedSeatId)
    ?? options[0];
  const activeKey = activeOption?.key ?? null;
  const target = useMemo(() => (activeKey ? toTarget(activeKey) : null), [activeKey]);
  const activeIndex = Math.max(0, Math.min(cursor, options.length - 1));
  const toggleMenu = (): void => {
    if (!menuOpen && activeOption) setCursor(options.indexOf(activeOption));
    setMenuOpen(!menuOpen);
  };
  const pick = (item: (typeof options)[number]): void => {
    setTargetKey(item.key);
    setMenuOpen(false);
  };
  const onTargetKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!menuOpen) toggleMenu();
      else setCursor((activeIndex + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
    } else if (menuOpen && event.key === "Enter") {
      event.preventDefault();
      const item = options[activeIndex];
      if (item) pick(item);
    } else if (menuOpen && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      // Canvas scope only, never from an editable field, never mid-IME composition.
      if (!isCanvasHotkeyAllowed(event)) return;
      event.preventDefault();
      setExpanded(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setExpanded]);

  useEffect(() => {
    if (!expanded || !menuOpen) return;
    const closeOnOutside = (event: PointerEvent): void => {
      if (event.target instanceof Node && !pickerRef.current?.contains(event.target)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutside, true);
    return () => document.removeEventListener("pointerdown", closeOnOutside, true);
  }, [expanded, menuOpen]);

  useEffect(() => {
    if (!expanded) return;
    const collapseOnOutside = (event: PointerEvent): void => {
      const panel = pickerRef.current?.closest(".pcr-quick-prompt");
      if (!panel || !(event.target instanceof Node) || panel.contains(event.target)) return;
      if (!holdsDraft(panel)) setExpanded(false);
    };
    document.addEventListener("pointerdown", collapseOnOutside, true);
    return () => document.removeEventListener("pointerdown", collapseOnOutside, true);
  }, [expanded, setExpanded]);

  if (!expanded || !target || !activeOption) {
    return (
      <GuildButton
        variant="ghost"
        size="sm"
        leadingIcon={<MessageCircle />}
        aria-keyshortcuts="/"
        onClick={() => setExpanded(true)}
        className="pointer-events-auto shadow-md"
      >
        {t("hud.quickPrompt.open")}
      </GuildButton>
    );
  }

  const targetLabel = activeOption.seat ? activeOption.label : t("hud.quickPrompt.podTarget", { name: activeOption.label });
  return (
    <GuildPanel
      as="div"
      variant="glass"
      padding="sm"
      flourishes={false}
      className="pcr-quick-prompt pointer-events-auto w-[min(560px,calc(100vw_-_1.5rem))] max-w-full shadow-xl"
      bodyClassName="flex flex-col gap-2"
      onBlur={(event) => {
        // Clicks land here with no next target; only focus moving to another control (Tab) counts.
        const next = event.relatedTarget;
        if (next && !event.currentTarget.contains(next) && !holdsDraft(event.currentTarget)) setExpanded(false);
      }}
    >
      <div ref={pickerRef} className="relative">
        {menuOpen ? (
          <TargetSuggestions
            listId={listId}
            title={t("hud.quickPrompt.target")}
            items={options}
            activeIndex={activeIndex}
            onHover={(index, item) => { if (item) setCursor(index); }}
            onPick={pick}
          />
        ) : null}
        <GuildButton
          type="button"
          size="sm"
          variant="ghost"
          role="combobox"
          aria-label={t("hud.quickPrompt.target") + " · " + targetLabel}
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? listId : undefined}
          aria-activedescendant={menuOpen ? listId + "-" + activeIndex : undefined}
          onClick={toggleMenu}
          onBlur={() => setMenuOpen(false)}
          onKeyDown={onTargetKeyDown}
          trailingIcon={<ChevronDown />}
          className="w-full justify-between"
        >
          {targetLabel}
        </GuildButton>
      </div>
      <ComposerBar
        key={activeKey}
        target={target}
        commandSeatId={target.kind === "seat" ? target.seatId : null}
        placeholder={t("composer.placeholder.quick")}
        starters={starters}
        compact
        autoFocus
        onSubmitted={() => {
          if (getDevicePref("chat.quickPromptCloses")) setExpanded(false);
        }}
        // The composer already opened the seat's `/btw` workbench tab: just get out of the way.
        onBtw={activeOption.seat && seatSupportsBtw(activeOption.seat.harness) ? () => setExpanded(false) : undefined}
        onEscape={() => {
          setExpanded(false);
          return true;
        }}
      />
    </GuildPanel>
  );
}

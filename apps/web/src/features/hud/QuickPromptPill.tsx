/**
 * Collapsible Quick-Prompt / Project-Talk pill. Expands on click or `/` while the canvas owns the
 * keyboard (never Ctrl+K — that chord belongs to the command palette alone), collapses after send,
 * Escape, or when focus leaves an empty composer — so the canvas stays wide open.
 */
import type { DispatchTarget } from "@acr/shared-types";
import { MessageCircle } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useMemo, useState } from "react";

import { isCanvasHotkeyAllowed } from "../../hooks";
import { useI18n } from "../../i18n";
import { useGuildStore, useLiveSeats, useUiStore } from "../../stores";
import type { GuildSelectOption } from "../../ui";
import { GuildButton, GuildPanel, GuildSelect } from "../../ui";
import { ComposerBar } from "../inspector/ComposerBar";
import { useQuickPromptTemplates } from "./quickPromptTemplates";

type TargetKey = `seat:${string}` | `pod:${string}`;

function toTarget(key: TargetKey): DispatchTarget {
  return key.startsWith("pod:") ? { kind: "project_talk", projectId: key.slice(4) } : { kind: "seat", seatId: key.slice(5) };
}

export function QuickPromptPill(): ReactElement {
  const { t } = useI18n();
  const expanded = useUiStore((state) => state.quickPromptExpanded);
  const setExpanded = useUiStore((state) => state.setQuickPromptExpanded);
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const seats = useLiveSeats();
  const pods = useGuildStore((state) => state.snapshot?.projects);
  const [targetKey, setTargetKey] = useState<TargetKey | null>(null);
  const starters = useQuickPromptTemplates();

  const options = useMemo<GuildSelectOption<TargetKey>[]>(
    () => [
      ...seats.map((seat) => ({ value: `seat:${seat.seatId}` as const, label: seat.displayName })),
      ...(pods ?? [])
        .filter((pod) => pod.orphanedAt === null)
        .map((pod) => ({ value: `pod:${pod.id}` as const, label: t("hud.quickPrompt.podTarget", { name: pod.name }) })),
    ],
    [seats, pods, t],
  );
  const fallback: TargetKey | null = selectedSeatId ? `seat:${selectedSeatId}` : (options[0]?.value ?? null);
  const activeKey = targetKey && options.some((option) => option.value === targetKey) ? targetKey : fallback;
  const target = useMemo(() => (activeKey ? toTarget(activeKey) : null), [activeKey]);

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

  if (!expanded || !target || !activeKey) {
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

  return (
    <GuildPanel
      as="div"
      variant="glass"
      padding="sm"
      flourishes={false}
      className="pointer-events-auto w-[min(560px,calc(100vw_-_1.5rem))] shadow-xl"
      bodyClassName="flex flex-col gap-2"
      onBlur={(event) => {
        const next = event.relatedTarget;
        const composer = event.currentTarget.querySelector("textarea");
        if (!event.currentTarget.contains(next) && !composer?.value.trim()) setExpanded(false);
      }}
    >
      <GuildSelect<TargetKey>
        size="sm"
        aria-label={t("hud.quickPrompt.target")}
        value={activeKey}
        options={options}
        onChange={setTargetKey}
      />
      <ComposerBar
        key={activeKey}
        target={target}
        commandSeatId={target.kind === "seat" ? target.seatId : null}
        placeholder={t("composer.placeholder.quick")}
        starters={starters}
        compact
        autoFocus
        onSubmitted={() => setExpanded(false)}
        onEscape={() => {
          setExpanded(false);
          return true;
        }}
      />
    </GuildPanel>
  );
}

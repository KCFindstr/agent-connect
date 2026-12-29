/**
 * Slim right-edge Activity Rail: 1-click view openers on top, layout controls (split, expand / dock,
 * close) below a divider. Those layout controls live here and nowhere else (never on the tab strip).
 */
import { Columns2, Maximize2, PanelRight, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { liveSeats, useGuildStore, useUiStore } from "../../stores";
import { GuildTooltip, cx } from "../../ui";
import { openWorkbenchView } from "./workbenchOpeners";
import { activeWorkbenchTab } from "./workbenchSelectors";
import { WORKBENCH_RAIL_PX } from "./workbenchTypes";
import { isWorkbenchViewAvailable, railControlState, useWorkbenchViews } from "./workbenchViews";

interface RailButtonProps {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  active?: boolean;
  pressed?: boolean;
  disabled?: boolean;
}

function RailButton({ label, icon: Icon, onClick, active = false, pressed, disabled = false }: RailButtonProps): ReactElement {
  return (
    <GuildTooltip content={label} side="left" disabled={disabled}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onClick}
        className={cx(
          "relative grid size-8 place-items-center rounded-xl text-ink-soft transition-colors",
          "hover:bg-parchment-elevated hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky",
          "disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-ink-soft",
          active && "bg-parchment-elevated text-ink",
        )}
      >
        {active ? <span aria-hidden="true" className="absolute -end-[4px] inset-y-1 w-[3px] rounded-pill bg-gold-deep" /> : null}
        <Icon size={17} strokeWidth={2.1} aria-hidden="true" />
      </button>
    </GuildTooltip>
  );
}

export function WorkbenchActivityRail(): ReactElement {
  const { t } = useI18n();
  const mode = useUiStore((state) => state.workbench.mode);
  const groupCount = useUiStore((state) => state.workbench.groups.length);
  const activeKind = useUiStore((state) => activeWorkbenchTab(state.workbench)?.kind ?? null);
  const splitRight = useUiStore((state) => state.splitWorkbenchTabRight);
  const setMode = useUiStore((state) => state.setWorkbenchMode);
  const hasSeat = useGuildStore((state) => liveSeats(state.snapshot).length > 0);
  const hasPod = useGuildStore((state) => state.snapshot?.projects.some((pod) => pod.orphanedAt === null) ?? false);
  const controls = railControlState({ mode, groupCount, hasActiveTab: activeKind !== null });
  const availability = { hasSeat, hasPod };
  const views = useWorkbenchViews();

  return (
    <div
      role="toolbar"
      aria-orientation="vertical"
      aria-label={t("workbench.rail.label")}
      style={{ width: WORKBENCH_RAIL_PX }}
      className="pcr-no-scrollbar flex min-h-0 flex-none flex-col items-center overflow-x-hidden overflow-y-auto border-s-2 border-gold/50 bg-vellum/70 py-1.5"
    >
      <div className="flex flex-col items-center gap-1">
        {views.map(({ view, labelKey, icon, kinds }) => {
          const active = activeKind !== null && kinds.includes(activeKind);
          return (
            <RailButton
              key={view}
              label={t(labelKey)}
              icon={icon}
              active={active}
              pressed={active}
              disabled={!isWorkbenchViewAvailable(view, availability)}
              onClick={() => openWorkbenchView(view)}
            />
          );
        })}
      </div>
      <div className="mt-auto flex flex-col items-center gap-1 border-t border-gold/40 pt-1.5">
        <RailButton
          label={t("workbench.rail.splitRight")}
          icon={Columns2}
          disabled={controls.splitDisabled}
          onClick={() => splitRight()}
        />
        <RailButton
          label={t(controls.toggleLabelKey)}
          icon={controls.fullscreen ? PanelRight : Maximize2}
          onClick={() => setMode(controls.fullscreen ? "docked" : "fullscreen")}
        />
        <RailButton label={t("workbench.rail.close")} icon={X} onClick={() => setMode("closed")} />
      </div>
    </div>
  );
}

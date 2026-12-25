/**
 * Top-right HUD toolbar rail: uniform Lucide orbs grouped into two theme-crafted clusters.
 *   - Guild Views : projects, whiteboard, activity feed, build
 *   - System      : history search, settings, and the More menu (treasury, roster, minimap, Zen Mode,
 *                   command palette, Companion, language)
 * Each cluster is its own wrap unit, so narrow viewports reflow whole clusters instead of loose orbs.
 * Clusters never clip overflow, so count bubbles stay fully visible.
 */
import {
  Activity,
  ArrowUpCircle,
  ClipboardList,
  Command,
  EyeOff,
  FolderKanban,
  Hammer,
  LogOut,
  Map as MapIcon,
  MoreHorizontal,
  Search,
  Settings,
  Smartphone,
  Trophy,
  Users,
} from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useRef, useState } from "react";

import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore, useUpdateStore } from "../../stores";
import { useActivityStore } from "../../stores/activityStore";
import { GuildButton, GuildMenu, GuildTooltip } from "../../ui";
import { isWorkbenchVisible } from "../workbench/workbenchChrome";
import { activeWorkbenchTab } from "../workbench/workbenchSelectors";
import { HudOrbButton } from "./HudOrbButton";
import { useLanguageMenuEntries } from "./LanguageMenu";
import { useCompanionSignOut } from "../companion/useCompanionSignOut";

export type TopRightOrbClusterProps = Record<never, never>;

/** Pod the whiteboard orb opens: the inspected seat's pod, else the first live pod. */
function useWhiteboardPod(): { podId: string | null; unread: number; latestSeq: number } {
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const seenSeq = useUiStore((state) => state.whiteboardSeenSeq);
  const snapshot = useGuildStore((state) => state.snapshot);
  const boards = useGuildStore((state) => state.whiteboardsByProject);
  return useMemo(() => {
    const seatPod = snapshot?.seats.find((seat) => seat.seatId === selectedSeatId)?.projectId ?? null;
    const podId = seatPod ?? snapshot?.projects.find((pod) => pod.orphanedAt === null)?.id ?? null;
    const board = podId ? boards[podId] : undefined;
    const posts = [...(board?.guildPosts ?? []), ...(board?.nativeProjectionPosts ?? [])];
    const seen = podId ? (seenSeq[podId] ?? 0) : 0;
    const latestSeq = posts.reduce((max, post) => Math.max(max, post.seq), 0);
    return { podId, unread: posts.filter((post) => post.seq > seen).length, latestSeq };
  }, [selectedSeatId, seenSeq, snapshot, boards]);
}

export function UpdateAvailablePill({
  version,
  ready = false,
  t,
  onClick,
}: {
  version: string;
  ready?: boolean;
  t: TranslateFn;
  onClick: () => void;
}): ReactElement {
  const hint = ready ? t("hud.updateReadyHint", { version }) : t("hud.updateAvailableHint", { version });
  const label = ready ? t("hud.updateReady", { version }) : t("hud.updateAvailable", { version });
  return (
    <GuildTooltip content={hint} side="bottom">
      <GuildButton
        size="xs"
        variant="mint"
        leadingIcon={<ArrowUpCircle size={14} strokeWidth={2.3} />}
        aria-label={hint}
        onClick={onClick}
        className="pointer-events-auto shrink-0 shadow-md"
      >
        <span className="pcr-tabular leading-none">{label}</span>
      </GuildButton>
    </GuildTooltip>
  );
}

const MENU_ICON = { size: 14, strokeWidth: 2.2, className: "text-oak" } as const;

/** Everything the rail has no orb for. A paired device puts the same dot on the button and on its row. */
function MoreMenu(): ReactElement {
  const { t } = useI18n();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { ask, dialog } = useCompanionSignOut();
  const languageEntries = useLanguageMenuEntries();
  const minimapOpen = useUiStore((state) => state.minimapOpen);
  const liveCompanion = useGuildStore((state) => state.transportMode === "companion");
  const activeDevices = useGuildStore((state) => state.companionDevices.filter((device) => device.revokedAt === null).length);
  const paired = !liveCompanion && activeDevices > 0;
  const companionLabel = paired ? t("hud.companion.on", { count: activeDevices }) : t("hud.mode.companion");
  const ui = useUiStore.getState;

  return (
    <>
      <HudOrbButton
        ref={anchorRef}
        label={paired ? `${t("common.more")} · ${companionLabel}` : t("common.more")}
        icon={MoreHorizontal}
        statusDot={paired}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      />
      <GuildMenu
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        align="end"
        restoreFocusOnSelect
        label={t("common.more")}
        items={[
          { id: "treasury", label: t("hud.treasury"), icon: <Trophy {...MENU_ICON} />, onSelect: () => ui().setStatsOpen(true) },
          { id: "roster", label: t("hud.roster"), icon: <Users {...MENU_ICON} />, onSelect: () => ui().openRoster() },
          { kind: "separator", id: "canvas" },
          {
            kind: "checkbox",
            id: "minimap",
            label: t("hud.minimap"),
            icon: <MapIcon {...MENU_ICON} />,
            selected: minimapOpen,
            onSelect: () => ui().toggleMinimap(),
          },
          // Zen Mode hides this rail, so the row only ever turns it on.
          { id: "zen", label: t("hud.zen.enter"), icon: <EyeOff {...MENU_ICON} />, shortcut: "H", onSelect: () => ui().toggleZenMode() },
          { kind: "separator", id: "system" },
          { id: "palette", label: t("hud.openPalette"), icon: <Command {...MENU_ICON} />, shortcut: "Ctrl+K", onSelect: () => ui().setPaletteOpen(true) },
          liveCompanion
            ? { id: "companion", label: t("pocket.signOut"), icon: <LogOut {...MENU_ICON} />, onSelect: ask }
            : {
                id: "companion",
                label: companionLabel,
                icon: (
                  <span className="relative inline-flex">
                    <Smartphone {...MENU_ICON} />
                    {paired ? <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-mint" /> : null}
                  </span>
                ),
                onSelect: () => ui().setSettingsOpen(true, "companion"),
              },
          { kind: "separator", id: "language-group" },
          ...languageEntries,
        ]}
      />
      {liveCompanion ? dialog : null}
    </>
  );
}

export function TopRightOrbCluster(): ReactElement {
  const { t } = useI18n();
  const projectShowcaseOpen = useUiStore((state) => state.projectShowcaseOpen);
  const buildModeEnabled = useUiStore((state) => state.buildModeEnabled);
  const activeTabKind = useUiStore((state) => (isWorkbenchVisible(state) ? (activeWorkbenchTab(state.workbench)?.kind ?? null) : null));
  const activityUnread = useActivityStore((state) => state.unreadCount);
  const ui = useUiStore.getState;
  const whiteboard = useWhiteboardPod();
  const canSearch = useGuildStore((state) => state.capabilities.historySearch);
  const updateVersion = useUpdateStore((state) =>
    state.result?.status === "update_available" ? (state.result.latestVersion ?? null) : null,
  );
  const updateReady = useUpdateStore(
    (state) =>
      state.downloadPhase === "ready" &&
      state.downloadedVersion !== null &&
      state.downloadedVersion === state.result?.latestVersion,
  );

  return (
    <div role="toolbar" aria-label={t("hud.toolbar")} className="pcr-hud-rail pointer-events-none">
      <div role="group" aria-label={t("hud.rail.views")} className="pcr-hud-rail-group pointer-events-auto">
        <HudOrbButton
          label={t("hud.projects")}
          icon={FolderKanban}
          pressed={projectShowcaseOpen}
          onClick={() => (projectShowcaseOpen ? ui().closeProjectShowcase() : ui().openProjectShowcase())}
        />
        <HudOrbButton
          label={t("hud.whiteboard")}
          icon={ClipboardList}
          pressed={activeTabKind === "whiteboard"}
          badge={whiteboard.unread}
          disabled={whiteboard.podId === null}
          onClick={() => {
            if (!whiteboard.podId) return;
            ui().openWhiteboard(whiteboard.podId);
            ui().markWhiteboardSeen(whiteboard.podId, whiteboard.latestSeq);
          }}
        />
        <HudOrbButton
          label={t("hud.activity")}
          icon={Activity}
          pressed={activeTabKind === "activity"}
          badge={activityUnread}
          onClick={() => ui().openActivity()}
        />
        <HudOrbButton
          label={buildModeEnabled ? t("build.exit") : t("build.enter")}
          icon={Hammer}
          pressed={buildModeEnabled}
          onClick={() => ui().setBuildMode(!buildModeEnabled)}
        />
      </div>
      {updateVersion ? (
        <UpdateAvailablePill
          version={updateVersion}
          ready={updateReady}
          t={t}
          onClick={() => ui().setSettingsOpen(true, "about")}
        />
      ) : null}
      <div role="group" aria-label={t("hud.rail.system")} className="pcr-hud-rail-group pointer-events-auto">
        {canSearch ? <HudOrbButton label={`${t("search.title")} (Ctrl+Shift+F)`} icon={Search} aria-keyshortcuts="Control+Shift+F Meta+Shift+F" onClick={() => ui().setSearchOpen(true)} /> : null}
        <HudOrbButton
          label={t("hud.openSettings")}
          icon={Settings}
          statusDot={updateVersion !== null}
          onClick={() => ui().setSettingsOpen(true)}
        />
        <MoreMenu />
      </div>
    </div>
  );
}

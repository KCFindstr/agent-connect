/**
 * Top-right HUD toolbar rail: uniform Lucide orbs grouped into three theme-crafted clusters.
 *   - Guild Views      : projects, whiteboard, activity feed (optional), build, treasury, roster
 *   - Canvas Controls  : minimap, Zen Mode (H)
 *   - System           : Companion, history search, command palette, settings, language
 * Each cluster is its own wrap unit, so narrow viewports reflow whole clusters instead of loose orbs.
 * Clusters never clip overflow, so count bubbles and the language popover stay fully visible.
 */
import {
  Activity,
  ClipboardList,
  Command,
  Eye,
  EyeOff,
  FolderKanban,
  Hammer,
  Map as MapIcon,
  Search,
  Settings,
  Smartphone,
  Trophy,
  Users,
} from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { hudText } from "../../i18n/zh-CN.hud";
import { useGuildStore, useUiStore } from "../../stores";
import { HudOrbButton } from "./HudOrbButton";
import { LanguageMenu } from "./LanguageMenu";

export interface TopRightOrbClusterProps {
  /** Optional Activity Drawer open state (wired by coordinator). */
  activityOpen?: boolean;
  /** Optional unread badge count on the Activity Drawer orb button. */
  activityUnread?: number;
  /** Optional toggle callback; renders the Activity Feed orb button when provided. */
  onToggleActivity?: () => void;
}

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

export function TopRightOrbCluster({
  activityOpen = false,
  activityUnread = 0,
  onToggleActivity,
}: TopRightOrbClusterProps = {}): ReactElement {
  const { locale, t } = useI18n();
  const projectShowcaseOpen = useUiStore((state) => state.projectShowcaseOpen);
  const buildModeEnabled = useUiStore((state) => state.buildModeEnabled);
  const showMinimap = useUiStore((state) => state.showMinimap);
  const minimapOpen = useUiStore((state) => state.minimapOpen);
  const zenMode = useUiStore((state) => state.zenMode);
  const ui = useUiStore.getState;
  const activeDevices = useGuildStore((state) => state.companionDevices.filter((device) => device.revokedAt === null).length);
  const whiteboard = useWhiteboardPod();
  const canSearch = useGuildStore((state) => state.capabilities.historySearch);

  return (
    <div role="toolbar" aria-label={t("hud.toolbar")} className="pcr-hud-rail pointer-events-none">
      <div role="group" aria-label={hudText(locale, "hud.rail.views")} className="pcr-hud-rail-group pointer-events-auto">
        <HudOrbButton
          label={t("hud.projects")}
          icon={FolderKanban}
          pressed={projectShowcaseOpen}
          onClick={() => (projectShowcaseOpen ? ui().closeProjectShowcase() : ui().openProjectShowcase())}
        />
        <HudOrbButton
          label={t("hud.whiteboard")}
          icon={ClipboardList}
          badge={whiteboard.unread}
          disabled={whiteboard.podId === null}
          onClick={() => {
            if (!whiteboard.podId) return;
            ui().openWhiteboard(whiteboard.podId);
            ui().markWhiteboardSeen(whiteboard.podId, whiteboard.latestSeq);
          }}
        />
        {onToggleActivity ? (
          <HudOrbButton
            label={hudText(locale, "hud.activity")}
            icon={Activity}
            pressed={activityOpen}
            badge={activityUnread}
            onClick={onToggleActivity}
          />
        ) : null}
        <HudOrbButton
          label={buildModeEnabled ? t("build.exit") : t("build.enter")}
          icon={Hammer}
          pressed={buildModeEnabled}
          onClick={() => ui().setBuildMode(!buildModeEnabled)}
        />
        <HudOrbButton label={t("hud.treasury")} icon={Trophy} onClick={() => ui().setStatsOpen(true)} />
        <HudOrbButton label={t("hud.roster")} icon={Users} onClick={() => ui().setRosterOpen(true)} />
      </div>
      <div role="group" aria-label={hudText(locale, "hud.rail.canvas")} className="pcr-hud-rail-group pointer-events-auto">
        {showMinimap ? <HudOrbButton label={t("hud.minimap")} icon={MapIcon} pressed={minimapOpen} onClick={() => ui().toggleMinimap()} /> : null}
        <HudOrbButton
          label={zenMode ? hudText(locale, "hud.zen.exit") : hudText(locale, "hud.zen.enter")}
          icon={zenMode ? Eye : EyeOff}
          pressed={zenMode}
          aria-keyshortcuts="H"
          onClick={() => ui().toggleZenMode()}
        />
      </div>
      <div role="group" aria-label={hudText(locale, "hud.rail.system")} className="pcr-hud-rail-group pointer-events-auto">
        <HudOrbButton
          label={activeDevices > 0 ? t("hud.companion.on", { count: activeDevices }) : t("hud.companion.off")}
          icon={Smartphone}
          statusDot={activeDevices > 0}
          onClick={() => ui().setSettingsOpen(true, "companion")}
        />
        {canSearch ? <HudOrbButton label={`${t("search.title")} (Ctrl+Shift+F)`} icon={Search} aria-keyshortcuts="Control+Shift+F Meta+Shift+F" onClick={() => ui().setSearchOpen(true)} /> : null}
        <HudOrbButton label={`${t("hud.openPalette")} (Ctrl+K)`} icon={Command} aria-keyshortcuts="Control+K Meta+K" onClick={() => ui().setPaletteOpen(true)} />
        <HudOrbButton label={t("hud.openSettings")} icon={Settings} onClick={() => ui().setSettingsOpen(true)} />
        <LanguageMenu />
      </div>
    </div>
  );
}

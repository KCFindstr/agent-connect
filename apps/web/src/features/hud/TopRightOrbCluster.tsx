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
  ArrowUpCircle,
  ClipboardList,
  Command,
  Eye,
  EyeOff,
  FolderKanban,
  Hammer,
  LogOut,
  Map as MapIcon,
  Search,
  Settings,
  Smartphone,
  Trophy,
  Users,
} from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore, useUpdateStore } from "../../stores";
import { useActivityStore } from "../../stores/activityStore";
import { GuildButton, GuildTooltip } from "../../ui";
import { isWorkbenchVisible } from "../workbench/workbenchChrome";
import { activeWorkbenchTab } from "../workbench/workbenchSelectors";
import { HudOrbButton } from "./HudOrbButton";
import { LanguageMenu } from "./LanguageMenu";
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

export function TopRightOrbCluster(): ReactElement {
  const { t } = useI18n();
  const liveCompanion = useGuildStore((state) => state.transportMode === "companion");
  const { ask, dialog } = useCompanionSignOut();
  const projectShowcaseOpen = useUiStore((state) => state.projectShowcaseOpen);
  const buildModeEnabled = useUiStore((state) => state.buildModeEnabled);
  const minimapOpen = useUiStore((state) => state.minimapOpen);
  const zenMode = useUiStore((state) => state.zenMode);
  const activeTabKind = useUiStore((state) => (isWorkbenchVisible(state) ? (activeWorkbenchTab(state.workbench)?.kind ?? null) : null));
  const activityUnread = useActivityStore((state) => state.unreadCount);
  const ui = useUiStore.getState;
  const activeDevices = useGuildStore((state) => state.companionDevices.filter((device) => device.revokedAt === null).length);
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
        <HudOrbButton label={t("hud.treasury")} icon={Trophy} onClick={() => ui().setStatsOpen(true)} />
        <HudOrbButton
          label={t("hud.roster")}
          icon={Users}
          pressed={activeTabKind === "roster"}
          onClick={() => ui().openRoster()}
        />
      </div>
      <div role="group" aria-label={t("hud.rail.canvas")} className="pcr-hud-rail-group pointer-events-auto">
        <HudOrbButton label={t("hud.minimap")} icon={MapIcon} pressed={minimapOpen} onClick={() => ui().toggleMinimap()} />
        <HudOrbButton
          label={zenMode ? t("hud.zen.exit") : t("hud.zen.enter")}
          icon={zenMode ? Eye : EyeOff}
          pressed={zenMode}
          aria-keyshortcuts="H"
          onClick={() => ui().toggleZenMode()}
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
        <HudOrbButton
          label={liveCompanion ? t("pocket.signOut") : activeDevices > 0 ? t("hud.companion.on", { count: activeDevices }) : t("hud.companion.off")}
          icon={liveCompanion ? LogOut : Smartphone}
          statusDot={!liveCompanion && activeDevices > 0}
          onClick={liveCompanion ? ask : () => ui().setSettingsOpen(true, "companion")}
        />
        {canSearch ? <HudOrbButton label={`${t("search.title")} (Ctrl+Shift+F)`} icon={Search} aria-keyshortcuts="Control+Shift+F Meta+Shift+F" onClick={() => ui().setSearchOpen(true)} /> : null}
        <HudOrbButton label={`${t("hud.openPalette")} (Ctrl+K)`} icon={Command} aria-keyshortcuts="Control+K Meta+K" onClick={() => ui().setPaletteOpen(true)} />
        <HudOrbButton
          label={t("hud.openSettings")}
          icon={Settings}
          statusDot={updateVersion !== null}
          onClick={() => ui().setSettingsOpen(true)}
        />
        <LanguageMenu />
        {liveCompanion ? dialog : null}
      </div>
    </div>
  );
}

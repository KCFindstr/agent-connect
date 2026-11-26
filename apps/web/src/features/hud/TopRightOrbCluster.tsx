/**
 * Top-right HUD toolbar: uniform Lucide orbs for projects, whiteboard, build, treasury, roster,
 * minimap, Companion, palette, settings, and the language globe.
 */
import { ClipboardList, Command, FolderKanban, Hammer, Map as MapIcon, Settings, Smartphone, Trophy, Users } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { HudOrbButton } from "./HudOrbButton";
import { LanguageMenu } from "./LanguageMenu";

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

export function TopRightOrbCluster(): ReactElement {
  const { t } = useI18n();
  const projectShowcaseOpen = useUiStore((state) => state.projectShowcaseOpen);
  const buildModeEnabled = useUiStore((state) => state.buildModeEnabled);
  const minimapOpen = useUiStore((state) => state.minimapOpen);
  const ui = useUiStore.getState;
  const activeDevices = useGuildStore((state) => state.companionDevices.filter((device) => device.revokedAt === null).length);
  const whiteboard = useWhiteboardPod();

  return (
    <div role="toolbar" aria-label={t("hud.toolbar")} className="pointer-events-none flex flex-wrap items-center justify-end gap-1 lg:gap-2">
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
      <HudOrbButton
        label={buildModeEnabled ? t("build.exit") : t("build.enter")}
        icon={Hammer}
        pressed={buildModeEnabled}
        onClick={() => ui().setBuildMode(!buildModeEnabled)}
      />
      <HudOrbButton label={t("hud.treasury")} icon={Trophy} onClick={() => ui().setStatsOpen(true)} />
      <HudOrbButton label={t("hud.roster")} icon={Users} onClick={() => ui().setRosterOpen(true)} />
      <HudOrbButton label={t("hud.minimap")} icon={MapIcon} pressed={minimapOpen} onClick={() => ui().toggleMinimap()} />
      <HudOrbButton
        label={activeDevices > 0 ? t("hud.companion.on", { count: activeDevices }) : t("hud.companion.off")}
        icon={Smartphone}
        statusDot={activeDevices > 0}
        onClick={() => ui().setSettingsOpen(true, "companion")}
      />
      <HudOrbButton label={`${t("hud.openPalette")} (Ctrl+K)`} icon={Command} aria-keyshortcuts="Control+K Meta+K" onClick={() => ui().setPaletteOpen(true)} />
      <HudOrbButton label={t("hud.openSettings")} icon={Settings} onClick={() => ui().setSettingsOpen(true)} />
      <LanguageMenu />
    </div>
  );
}

/** Jewel orb cluster: whiteboard, build, treasury, roster, minimap, Companion, palette, settings, language. */
import { Command, Map as MapIcon, Settings, Smartphone, Users } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { GuildAssetIcon, GuildButton, GuildTooltip } from "../../ui";
import { HudOrbButton } from "./HudOrbButton";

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
  const { t, locale, setLocale } = useI18n();
  const buildModeEnabled = useUiStore((state) => state.buildModeEnabled);
  const minimapOpen = useUiStore((state) => state.minimapOpen);
  const ui = useUiStore.getState;
  const devices = useGuildStore((state) => state.companionDevices);
  const activeDevices = devices.filter((device) => device.revokedAt === null).length;
  const whiteboard = useWhiteboardPod();
  const nextLocale = locale === "en" ? "zh-CN" : "en";

  return (
    <div role="toolbar" aria-label={t("hud.toolbar")} className="pointer-events-none flex flex-wrap items-center justify-end gap-1.5">
      <HudOrbButton
        label={t("hud.whiteboard")}
        icon={<GuildAssetIcon name="quest" size={20} />}
        badge={whiteboard.unread}
        onClick={() => {
          if (!whiteboard.podId) return;
          ui().openWhiteboard(whiteboard.podId);
          ui().markWhiteboardSeen(whiteboard.podId, whiteboard.latestSeq);
        }}
      />
      <HudOrbButton
        label={buildModeEnabled ? t("build.exit") : t("build.enter")}
        icon={<GuildAssetIcon name="build" size={20} />}
        active={buildModeEnabled}
        onClick={() => ui().setBuildMode(!buildModeEnabled)}
      />
      <HudOrbButton label={t("hud.treasury")} icon={<GuildAssetIcon name="crown" size={20} />} onClick={() => ui().setStatsOpen(true)} />
      <HudOrbButton label={t("hud.roster")} icon={<Users />} onClick={() => ui().setRosterOpen(true)} />
      <HudOrbButton label={t("hud.minimap")} icon={<MapIcon />} active={minimapOpen} onClick={() => ui().toggleMinimap()} />
      <HudOrbButton
        label={activeDevices > 0 ? t("hud.companion.on", { count: activeDevices }) : t("hud.companion.off")}
        icon={<Smartphone />}
        variant={activeDevices > 0 ? "sky" : "ghost"}
        onClick={() => ui().setSettingsOpen(true, "companion")}
      />
      <HudOrbButton label={`${t("hud.openPalette")} (Ctrl+K)`} icon={<Command />} onClick={() => ui().setPaletteOpen(true)} />
      <HudOrbButton label={t("hud.openSettings")} icon={<Settings />} onClick={() => ui().setSettingsOpen(true)} />
      <GuildTooltip content={t("hud.language")} side="bottom">
        <GuildButton
          size="sm"
          variant="ghost"
          lang={nextLocale}
          aria-label={`${t("hud.language")}: ${t(`settings.language.${nextLocale}`)}`}
          onClick={() => setLocale(nextLocale)}
          className="pointer-events-auto shadow-md"
        >
          {nextLocale === "en" ? "EN" : "中文"}
        </GuildButton>
      </GuildTooltip>
    </div>
  );
}

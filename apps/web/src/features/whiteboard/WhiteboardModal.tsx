/**
 * Full-screen Guild Whiteboard modal for the Pocket Companion: wraps the shared `WhiteboardView`. On the
 * campus the same view lives in a Guild Workbench tab instead.
 */
import type { ReactElement } from "react";

import { useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { GuildAssetIcon, GuildModal } from "../../ui";
import { WhiteboardView, useWhiteboardPod } from "./WhiteboardView";

export function WhiteboardModal(): ReactElement {
  const { t } = useI18n();
  const { isDesktop } = useViewport();
  const podId = useUiStore((state) => state.whiteboardPodId);
  const openWhiteboard = useUiStore((state) => state.openWhiteboard);
  const closeWhiteboard = useUiStore((state) => state.closeWhiteboard);
  const pod = useWhiteboardPod(podId);

  const placeBoard = (): void => {
    const ui = useUiStore.getState();
    ui.closeWhiteboard();
    ui.setBuildMode(true);
    ui.setBuildDraft({ assetId: "whiteboard", stationKind: "guild_whiteboard", rot: 0, movingObjectId: null, projectId: podId });
  };

  return (
    <GuildModal
      open={podId !== null}
      onClose={closeWhiteboard}
      size="full"
      title={t("whiteboard.title")}
      subtitle={pod?.name}
      emblem={<GuildAssetIcon name="quest" size={30} />}
      bodyClassName="flex flex-col gap-3"
    >
      <WhiteboardView podId={podId} layout={isDesktop ? "columns" : "tabs"} onSelectPod={openWhiteboard} onPlaceBoard={placeBoard} />
    </GuildModal>
  );
}

export default WhiteboardModal;

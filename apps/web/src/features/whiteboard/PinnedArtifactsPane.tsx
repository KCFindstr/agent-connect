/**
 * Pinned project artifacts pane on the Guild Whiteboard, backed by the shared `ArtifactList`.
 */
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { WhiteboardSnapshot } from "../../services";
import { ArtifactList } from "../shared/ArtifactCard";

export function PinnedArtifactsPane({ board }: { board: WhiteboardSnapshot | undefined }): ReactElement {
  const { t } = useI18n();
  return (
    <div data-scroll-id="wb-artifacts" className="pcr-scroll min-h-[10rem] flex-1 overflow-y-auto px-1">
      <ArtifactList
        artifacts={board?.artifacts ?? []}
        emptyMessage={t("whiteboard.artifacts.empty")}
        ariaLabel={t("whiteboard.pane.artifacts")}
      />
    </div>
  );
}

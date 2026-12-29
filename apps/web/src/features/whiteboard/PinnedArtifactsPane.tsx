/** The project's artifacts on the Guild Whiteboard. */
import type { ReactElement } from "react";

import type { WhiteboardSnapshot } from "../../services";
import { ArtifactBrowser } from "../shared/ArtifactBrowser";

const NO_ARTIFACTS: WhiteboardSnapshot["artifacts"] = [];

export function PinnedArtifactsPane({ board }: { board: WhiteboardSnapshot | undefined }): ReactElement {
  return (
    <div data-scroll-id="wb-artifacts" className="pcr-scroll min-h-[10rem] flex-1 overflow-y-auto px-1">
      <ArtifactBrowser artifacts={board?.artifacts ?? NO_ARTIFACTS} />
    </div>
  );
}

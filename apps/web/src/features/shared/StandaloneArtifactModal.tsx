import type { WhiteboardArtifact } from "@acr/shared-types";
import { type ReactElement, useState } from "react";

import { ArtifactFullscreenModal, type HtmlViewMode, useArtifactContent } from "./artifactPreview";

/** One artifact in the fullscreen viewer, loaded on open: the preview where no workbench can host a tab. */
export default function StandaloneArtifactModal({ artifact, onClose }: { artifact: WhiteboardArtifact; onClose: () => void }): ReactElement {
  const content = useArtifactContent(artifact, true);
  const [htmlMode, setHtmlMode] = useState<HtmlViewMode>("rendered");
  return <ArtifactFullscreenModal artifact={artifact} content={content} open onClose={onClose} htmlMode={htmlMode} onHtmlModeChange={setHtmlMode} />;
}

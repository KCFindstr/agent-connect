import type { WhiteboardArtifact } from "@acr/shared-types";
import { lazy, type ReactElement, Suspense, useState } from "react";

// A Markdown embed may itself open a Markdown document. Load the full viewer only on demand.
export function ArtifactPreviewModal(props: { artifact: WhiteboardArtifact; onClose: () => void }): ReactElement {
  // A retry remounts this wrapper; a failed chunk promise must not poison later opens.
  const [StandaloneArtifactModal] = useState(() => lazy(() => import("./StandaloneArtifactModal")));
  return <Suspense fallback={null}><StandaloneArtifactModal {...props} /></Suspense>;
}

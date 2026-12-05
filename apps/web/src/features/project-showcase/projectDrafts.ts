/**
 * Editor drafts for the Project Showcase and the minimal `UpdateProjectRequest` patches they produce.
 * Patch semantics mirror the daemon's `Option<Option<T>>`: unchanged keys are omitted, and a nullable
 * field is sent as `null` only when it is being cleared.
 */
import type { ProjectPod, UpdateProjectRequest } from "@acr/shared-types";

import { sameAccent } from "../shared/podIdentityPalette";

export interface IdentityDraft {
  name: string;
  repoPath: string;
  accentColor: string;
  shapeGlyph: string;
}

/** Remount key: keyed ONLY on confirmed identity fields so other saves preserve unsaved identity edits (P2 #5). */
export function identityDraftKey(pod: ProjectPod): string {
  return [pod.id, pod.name, pod.repoPath ?? "", pod.accentColor, pod.shapeGlyph].join("|");
}

export function identityDraftOf(pod: ProjectPod): IdentityDraft {
  return { name: pod.name, repoPath: pod.repoPath ?? "", accentColor: pod.accentColor, shapeGlyph: pod.shapeGlyph };
}

/** Changed identity fields only; `repoPath` only where the transport may bind it (blank clears it). */
export function identityPatch(pod: ProjectPod, draft: IdentityDraft, repoEditable: boolean): UpdateProjectRequest {
  const name = draft.name.trim();
  const repoPath = draft.repoPath.trim() || null;
  return {
    projectId: pod.id,
    ...(name !== pod.name ? { name } : {}),
    ...(repoEditable && repoPath !== pod.repoPath ? { repoPath } : {}),
    ...(sameAccent(draft.accentColor, pod.accentColor) ? {} : { accentColor: draft.accentColor }),
    ...(draft.shapeGlyph === pod.shapeGlyph ? {} : { shapeGlyph: draft.shapeGlyph }),
  };
}

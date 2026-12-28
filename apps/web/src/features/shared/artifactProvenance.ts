import type { WhiteboardArtifact } from "@acr/shared-types";

export interface ResolvedArtifactProvenance {
  branch: string | null;
  commit: string | null;
  relPath: string;
  producer: string | null;
}

/** Normalizes repository vs generated provenance fields across wire and demo artifacts. */
export function resolveArtifactProvenance(artifact: WhiteboardArtifact): ResolvedArtifactProvenance {
  const provenance = artifact.provenance;
  if (provenance?.kind === "generated") {
    return {
      branch: null,
      commit: null,
      relPath: provenance.relPath || artifact.sourceRelPath,
      producer: provenance.producer,
    };
  }
  return {
    branch: provenance?.kind === "repository" ? provenance.branch : artifact.sourceBranch,
    commit: provenance?.kind === "repository" ? provenance.commitSha : artifact.sourceCommitSha,
    relPath: provenance?.relPath ?? artifact.sourceRelPath,
    producer: null,
  };
}

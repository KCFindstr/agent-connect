import type { ProjectId, WhiteboardArtifact, WhiteboardSnapshot } from "@acr/shared-types";

/** The pinned artifact on its project's board. Only a caller without a project looks through every loaded board. */
export function findArtifact(
  boards: Readonly<Record<ProjectId, WhiteboardSnapshot>>,
  projectId: ProjectId | undefined,
  artifactId: string,
): WhiteboardArtifact | null {
  const candidates = projectId !== undefined ? [boards[projectId]] : Object.values(boards);
  for (const board of candidates) {
    const found = board?.artifacts.find((artifact) => artifact.artifactId === artifactId);
    if (found) return found;
  }
  return null;
}

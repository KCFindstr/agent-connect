import type { UpdateProjectRequest } from "@acr/shared-types";
import { updateDemoProject } from "./demo/podEdits";
import { createDemoWorld } from "./demo/world";
import { DaemonClientError } from "./errors";
import { assertValidProjectPatch, hasDesktopProjectChanges, hasProjectChanges } from "./projectPatch";

export function runProjectPatchTests(): { passed: number } {
  const world = createDemoWorld();
  const pod = world.snapshot.projects[0];
  if (!pod) throw new Error("Demo project missing");
  const projectId = pod.id;
  for (const request of [
    { projectId, worktreeBaseBranch: "main..next" },
    { projectId, worktreeBranchPrefix: "my branches/" },
    { projectId, maxConcurrentTurns: 17 },
    { projectId, wakeDebounceSeconds: 301 },
    { projectId, customInstructionsMd: "\u00e9".repeat(4097) },
  ]) {
    try {
      assertValidProjectPatch(request);
      throw new Error("Invalid project policy patch passed");
    } catch (error) {
      if (!(error instanceof DaemonClientError) || error.code !== "INVALID_INPUT") throw error;
    }
  }
  const request: UpdateProjectRequest = {
    projectId, customInstructionsMd: "  Prefer\u202e small edits. ", worktreeBaseBranch: "main",
    worktreeBranchPrefix: "review/", autoCleanupWorktreesOnRetire: true,
    defaultAutonomyMode: "silent", wakeDebounceSeconds: 0, maxConcurrentTurns: 16,
  };
  if (!hasProjectChanges(request) || !hasDesktopProjectChanges(request) ||
      !hasProjectChanges({ projectId, maxConcurrentTurns: null }) ||
      hasDesktopProjectChanges({ projectId, defaultAutonomyMode: null })) {
    throw new Error("Policy changes must preserve null-clears and desktop-only boundaries");
  }
  const updated = updateDemoProject(world, request);
  const stable = updateDemoProject(world, { ...request, customInstructionsMd: "Prefer small edits." });
  const cleared = updateDemoProject(world, { projectId, customInstructionsMd: null, worktreeBaseBranch: null, maxConcurrentTurns: null });
  if (updated.customInstructionsMd !== "Prefer small edits." || updated.worktreeBranchPrefix !== "review/" ||
      updated.wakeDebounceSeconds !== 0 || stable.policyRevision !== updated.policyRevision ||
      cleared.customInstructionsMd !== null || cleared.worktreeBaseBranch !== null || cleared.maxConcurrentTurns !== null ||
      cleared.defaultAutonomyMode !== "silent" || cleared.policyRevision !== updated.policyRevision + 1) {
    throw new Error("Demo patch should normalize, revise and clear policies consistently");
  }
  return { passed: 2 };
}

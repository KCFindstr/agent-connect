/**
 * Project Carpet workspace projection (`ProjectWorkspaceSummary`), mirroring
 * `acr_core::sqlite::world::assemble_project_workspace_summaries`. The demo sandbox derives its
 * snapshot summaries here, and the Project Showcase falls back to it when a transport omits
 * `projectWorkspaces` (e.g. the scoped Companion summary).
 */
import type {
  CampusSnapshot,
  ProjectId,
  ProjectPod,
  ProjectRugBounds,
  ProjectWorkspaceSummary,
  StationKind,
  TownObject,
  UsageSample,
  WhiteboardSnapshot,
} from "@acr/shared-types";

import { podUsageWindow } from "./usageLedger";

const utf8Encoder = new TextEncoder();

/** UTF-8 byte-wise comparator matching SQLite's `BINARY` collation (`U+E000` < `U+10000`, P3). */
export function compareUtf8Bytes(a: string, b: string): number {
  if (a === b) return 0;
  const ba = utf8Encoder.encode(a);
  const bb = utf8Encoder.encode(b);
  const len = Math.min(ba.length, bb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (ba[i] ?? 0) - (bb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return ba.length - bb.length;
}

/** Objects that anchor a Project Pod on the floor (the daemon's `kind IN ('coding_desk', 'rug_pod')`). */
const PROJECT_ANCHOR_KINDS: ReadonlySet<StationKind> = new Set<StationKind>(["coding_desk", "rug_pod"]);

/** While a pod keeps at least one anchor it stays on the campus; losing the last one shelves it. */
export function isProjectAnchorKind(kind: StationKind): boolean {
  return PROJECT_ANCHOR_KINDS.has(kind);
}

/** True when removing `target` leaves its project with zero campus anchors (sending it to Project Storage). */
export function isLastProjectAnchor(
  objects: readonly Pick<TownObject, "id" | "kind" | "projectId">[],
  target: Pick<TownObject, "id" | "kind" | "projectId">,
): boolean {
  if (!isProjectAnchorKind(target.kind) || target.projectId === null) return false;
  return !objects.some(
    (object) =>
      object.id !== target.id &&
      object.projectId === target.projectId &&
      isProjectAnchorKind(object.kind),
  );
}

const RUG_DEFAULT_SPAN = 4;
const RUG_MAX_SPAN = 32;

function rugSpan(metadata: Readonly<Record<string, unknown>>, key: string, alias: string): number {
  const raw = metadata[key] ?? metadata[alias];
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= RUG_MAX_SPAN ? raw : RUG_DEFAULT_SPAN;
}

/** Carpet footprint; quarter turns (`1=SW`, `3=NE`) swap width and height along the iso axes. */
function rugBoundsOf(rug: TownObject): ProjectRugBounds {
  const w = rugSpan(rug.metadata, "w", "width");
  const h = rugSpan(rug.metadata, "h", "height");
  const quarterTurn = rug.rot % 2 === 1;
  return { gx: rug.gx, gz: rug.gz, w: quarterTurn ? h : w, h: quarterTurn ? w : h };
}

/** Branch of the newest repository-provenance artifact pinned to a pod's whiteboard. */
export function latestArtifactBranch(board: WhiteboardSnapshot | undefined): string | null {
  let newest: { at: string; branch: string } | null = null;
  for (const artifact of board?.artifacts ?? []) {
    const branch = artifact.provenance?.kind === "repository" ? artifact.provenance.branch : artifact.sourceBranch;
    if (branch && (!newest || artifact.createdAt > newest.at)) newest = { at: artifact.createdAt, branch };
  }
  return newest?.branch ?? null;
}

export interface WorkspaceSources {
  snapshot: CampusSnapshot;
  whiteboards: Readonly<Record<ProjectId, WhiteboardSnapshot>>;
  usageSamples: readonly UsageSample[];
  now: number;
}

/** Repository facts only the host can observe; callers supply them (or report them as unknown). */
export interface WorkspaceRepoFacts {
  gitBranch: string | null;
  activeWorktreeCount: number;
}

export function deriveProjectWorkspace(pod: ProjectPod, sources: WorkspaceSources, repo: WorkspaceRepoFacts): ProjectWorkspaceSummary {
  const { snapshot } = sources;
  const activeSeatIds = new Set(
    snapshot.seats.filter((seat) => seat.projectId === pod.id && seat.lifecycleState !== "retired").map((seat) => seat.seatId),
  );
  // Mirror Rust `sum_project_spend_since_tx`: include retired seats of this project in budget usage windows.
  const allProjectSeatIds = new Set(snapshot.seats.filter((seat) => seat.projectId === pod.id).map((seat) => seat.seatId));
  const pendingApprovalCount = snapshot.runtimes
    .filter((runtime) => activeSeatIds.has(runtime.seatId))
    .reduce((sum, runtime) => sum + runtime.pendingApprovals.filter((approval) => approval.state === "pending").length, 0);
  const openQuestCount = (sources.whiteboards[pod.id]?.tasks ?? []).filter((task) => task.status !== "done").length;
  const rug =
    snapshot.objects
      .filter((object) => object.kind === "rug_pod" && object.projectId === pod.id)
      .sort((a, b) => compareUtf8Bytes(a.id, b.id))[0] ?? null;
  const usage = podUsageWindow(sources.usageSamples, allProjectSeatIds, sources.now);
  return {
    projectId: pod.id,
    repoPath: pod.repoPath,
    gitBranch: repo.gitBranch,
    activeWorktreeCount: repo.activeWorktreeCount,
    activeSeatCount: activeSeatIds.size,
    pendingApprovalCount,
    openQuestCount,
    rugObjectId: rug?.id ?? null,
    rugBounds: rug ? rugBoundsOf(rug) : null,
    spendTodayUsd: usage.spendUsdToday,
    turnsThisHour: usage.turnsLastHour,
  };
}

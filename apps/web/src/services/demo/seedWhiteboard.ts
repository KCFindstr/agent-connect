/** Guild Whiteboards: guild posts, UI-only native projection feed, Quest tasks, pinned artifacts. */
import type {
  ProjectId,
  SeatId,
  WhiteboardArtifact,
  WhiteboardChannel,
  WhiteboardPost,
  WhiteboardTask,
  WhiteboardTaskStatus,
} from "@agc/shared-types";

import type { WhiteboardSnapshot } from "../types";
import {
  DAY_MS,
  DEMO_BRANCH,
  HOUR_MS,
  MINUTE_MS,
  POD_ART,
  POD_CORE,
  SEAT_ARCHIVIST,
  SEAT_CLAUDE,
  SEAT_GPT,
  SEAT_HAGEMI,
  isoAgo,
  pseudoSha256,
} from "./constants";

function post(
  projectId: ProjectId,
  seq: number,
  channel: WhiteboardChannel,
  author: SeatId | null,
  authorLabel: string,
  contentMd: string,
  agoMs: number,
  mentionSeatIds: SeatId[] = [],
): WhiteboardPost {
  return {
    postId: `post-${projectId}-${seq}`,
    seq,
    projectId,
    channel,
    sourceInstanceId: channel === "native_projection" ? `native-${author ?? "human"}` : null,
    nativeObjectId: channel === "native_projection" ? `todo-${seq}` : null,
    nativeWatermark: channel === "native_projection" ? `wm-${seq}` : null,
    authorSeatId: author,
    authorLabel,
    contentMd,
    mentionSeatIds,
    rootCausalId: null,
    createdAt: isoAgo(agoMs),
  };
}

function task(
  projectId: ProjectId,
  index: number,
  title: string,
  status: WhiteboardTaskStatus,
  claimedBySeatId: SeatId | null,
  descriptionMd: string,
): WhiteboardTask {
  return {
    taskId: `task-${projectId}-${index}`,
    projectId,
    title,
    descriptionMd,
    status,
    version: status === "todo" ? 1 : 3,
    claimedBySeatId,
    createdAt: isoAgo((10 - index) * HOUR_MS),
    updatedAt: isoAgo(index * 7 * MINUTE_MS),
  };
}

function artifact(
  projectId: ProjectId,
  title: string,
  relPath: string,
  mimeType: string,
  byteSize: number,
  pinnedBy: SeatId,
  agoMs: number,
): WhiteboardArtifact {
  const commitSha = pseudoSha256(`${relPath}-commit`).slice(0, 40);
  return {
    artifactId: `art-${pseudoSha256(relPath).slice(0, 12)}`,
    projectId,
    title,
    sha256: pseudoSha256(`${relPath}-${byteSize}`),
    byteSize,
    mimeType,
    provenance: { kind: "repository", branch: DEMO_BRANCH, commitSha, relPath },
    sourceBranch: DEMO_BRANCH,
    sourceCommitSha: commitSha,
    sourceRelPath: relPath,
    pinnedBySeatId: pinnedBy,
    createdAt: isoAgo(agoMs),
  };
}

function coreWhiteboard(): WhiteboardSnapshot {
  return {
    projectId: POD_CORE,
    hasPhysicalWhiteboard: true,
    guildPosts: [
      post(POD_CORE, 1, "guild", null, "Guild Master", "Phase C · Wave 1 kicks off today! **HUD**, **Inspector**, **Project Talk**. 🎉", 3 * HOUR_MS),
      post(POD_CORE, 2, "guild", SEAT_CLAUDE, "Claude", "Approval payloads must never be truncated on phones. @GPT·Core please verify in the suite.", 40 * MINUTE_MS, [SEAT_GPT]),
      post(POD_CORE, 3, "guild", SEAT_HAGEMI, "Hagemi", "Edge HUD pills are in review — the canvas stays wide open ✨", 12 * MINUTE_MS),
    ],
    nativeProjectionPosts: [
      post(POD_CORE, 4, "native_projection", SEAT_GPT, "GPT · Codex plan", "- [x] Spawn Test Runner\n- [ ] Run workspace suite\n- [ ] Report coverage", 5 * MINUTE_MS),
      post(POD_CORE, 5, "native_projection", SEAT_CLAUDE, "Claude · TodoWrite", "- [x] Map Companion routes\n- [ ] Ask about test runner\n- [ ] Draft approval gate", 4 * MINUTE_MS),
    ],
    tasks: [
      task(POD_CORE, 1, "Wire the minimap viewport rectangle", "todo", null, "Read `getMinimapState()` and pan on click."),
      task(POD_CORE, 2, "Strict IME guard on every composer", "todo", null, "Enter / Tab / Escape must respect `useImeGuard()`."),
      task(POD_CORE, 3, "Edge HUD pills", "in_progress", SEAT_HAGEMI, "Crest, orb cluster, approval seal, party strip."),
      task(POD_CORE, 4, "Workspace verification pipeline", "in_progress", SEAT_GPT, "cargo test + web typecheck + build."),
      task(POD_CORE, 5, "Companion View-Full-Command gate", "review", SEAT_CLAUDE, "Approve stays disabled until the full payload is opened."),
      task(POD_CORE, 6, "Merge conflict: `guildStore.ts` vs `campusStore.ts`", "blocked", null, "Both branches touched the store re-exports."),
      task(POD_CORE, 7, "Design-system primitives", "done", SEAT_HAGEMI, "Phase A shipped 🎀"),
    ],
    artifacts: [
      artifact(POD_CORE, "HUD layout spec", "docs/hud-layout.md", "text/markdown", 8_412, SEAT_HAGEMI, 50 * MINUTE_MS),
      artifact(POD_CORE, "Approval gate diff", "crates/agc-daemon/src/companion.rs", "text/x-rust", 41_870, SEAT_CLAUDE, 6 * MINUTE_MS),
      artifact(POD_CORE, "Crest mock", "assets/mocks/crest.webp", "image/webp", 182_331, SEAT_HAGEMI, 2 * DAY_MS),
    ],
  };
}

function artWhiteboard(): WhiteboardSnapshot {
  return {
    projectId: POD_ART,
    hasPhysicalWhiteboard: false,
    guildPosts: [
      post(POD_ART, 1, "guild", SEAT_ARCHIVIST, "Archivist", "Palette research filed. Pod has no physical whiteboard yet — place one in Build Mode!", 2 * HOUR_MS),
    ],
    nativeProjectionPosts: [],
    tasks: [
      task(POD_ART, 1, "Collect PCR-style lighting references", "done", SEAT_ARCHIVIST, "Morning · afternoon · lantern evening."),
      task(POD_ART, 2, "Sketch subagent mini-chibi poses", "todo", null, "0.58× scale, readable silhouettes."),
    ],
    artifacts: [
      artifact(POD_ART, "Lighting mood board", "research/lighting-moods.md", "text/markdown", 5_120, SEAT_ARCHIVIST, 2 * HOUR_MS),
    ],
  };
}

export function seedWhiteboards(): Record<ProjectId, WhiteboardSnapshot> {
  return { [POD_CORE]: coreWhiteboard(), [POD_ART]: artWhiteboard() };
}

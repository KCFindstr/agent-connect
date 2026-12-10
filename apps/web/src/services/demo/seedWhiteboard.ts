/** Guild Whiteboards: guild posts, UI-only native projection feed, Quest tasks, pinned artifacts. */
import type {
  ProjectId,
  SeatId,
  WhiteboardArtifact,
  WhiteboardChannel,
  WhiteboardPost,
  WhiteboardTask,
  WhiteboardTaskStatus,
} from "@acr/shared-types";

import type { Locale } from "../../i18n";
import { translate } from "../../i18n";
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
  SEAT_GEMINI,
  SEAT_GPT,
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
  seenByAssignee = status !== "todo",
): WhiteboardTask {
  const version = status === "todo" ? 1 : 3;
  return {
    taskId: `task-${projectId}-${index}`,
    projectId,
    title,
    descriptionMd,
    status,
    version,
    claimedBySeatId,
    assigneeSeenVersion: claimedBySeatId && seenByAssignee ? version : 0,
    createdAt: isoAgo((10 - index) * HOUR_MS),
    updatedAt: isoAgo(index * 7 * MINUTE_MS),
  };
}

function artifactIdentity(projectId: ProjectId, relPath: string, mimeType: string, byteSize: number) {
  return {
    artifactId: `art-${pseudoSha256(relPath).slice(0, 12)}`,
    projectId,
    relPath,
    mimeType,
    byteSize,
    sha256: pseudoSha256(`${relPath}-${byteSize}`),
    branch: DEMO_BRANCH,
    commitSha: pseudoSha256(`${relPath}-commit`).slice(0, 40),
  };
}

export const DEMO_ARTIFACTS = {
  telemetryReport: artifactIdentity(POD_CORE, "reports/sprint-telemetry.html", "text/html", 6_920),
  hudLayout: artifactIdentity(POD_CORE, "docs/hud-layout.md", "text/markdown", 8_412),
  companion: artifactIdentity(POD_CORE, "crates/acr-daemon/src/companion.rs", "text/x-rust", 41_870),
  crest: artifactIdentity(POD_CORE, "assets/mocks/crest.webp", "image/webp", 182_331),
  lightingMoods: artifactIdentity(POD_ART, "research/lighting-moods.md", "text/markdown", 5_120),
};

function artifact(
  identity: ReturnType<typeof artifactIdentity>,
  title: string,
  pinnedBy: SeatId,
  agoMs: number,
): WhiteboardArtifact {
  const { artifactId, projectId, sha256, byteSize, mimeType, branch, commitSha, relPath } = identity;
  return {
    artifactId,
    projectId,
    title,
    sha256,
    byteSize,
    mimeType,
    provenance: { kind: "repository", branch, commitSha, relPath },
    sourceBranch: branch,
    sourceCommitSha: commitSha,
    sourceRelPath: relPath,
    pinnedBySeatId: pinnedBy,
    createdAt: isoAgo(agoMs),
  };
}

function coreWhiteboard(locale: Locale): WhiteboardSnapshot {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  return {
    projectId: POD_CORE,
    hasPhysicalWhiteboard: true,
    guildPosts: [
      { ...post(POD_CORE, 1, "guild", null, t("demo.wb.author.guildMaster"), t("demo.wb.core.post1"), 3 * HOUR_MS, [SEAT_GPT]), undelivered: [SEAT_GPT] },
      post(POD_CORE, 2, "guild", SEAT_CLAUDE, "Claude", t("demo.wb.core.post2"), 40 * MINUTE_MS, [SEAT_GPT]),
      post(POD_CORE, 3, "guild", SEAT_GEMINI, "Gemini", t("demo.wb.core.post3"), 12 * MINUTE_MS),
    ],
    nativeProjectionPosts: [
      post(POD_CORE, 4, "native_projection", SEAT_GPT, t("demo.wb.author.gptPlan"), t("demo.wb.core.native1"), 5 * MINUTE_MS),
      post(POD_CORE, 5, "native_projection", SEAT_CLAUDE, t("demo.wb.author.claudeTodo"), t("demo.wb.core.native2"), 4 * MINUTE_MS),
    ],
    tasks: [
      task(POD_CORE, 1, t("demo.wb.core.task1.title"), "todo", SEAT_CLAUDE, t("demo.wb.core.task1.desc"), false),
      task(POD_CORE, 2, t("demo.wb.core.task2.title"), "todo", null, t("demo.wb.core.task2.desc"), false),
      task(POD_CORE, 3, t("demo.wb.core.task3.title"), "in_progress", SEAT_GEMINI, t("demo.wb.core.task3.desc"), true),
      task(POD_CORE, 4, t("demo.wb.core.task4.title"), "in_progress", SEAT_GPT, t("demo.wb.core.task4.desc"), false),
      task(POD_CORE, 5, t("demo.wb.core.task5.title"), "review", SEAT_CLAUDE, t("demo.wb.core.task5.desc"), true),
      task(POD_CORE, 6, t("demo.wb.core.task6.title"), "blocked", null, t("demo.wb.core.task6.desc"), false),
      task(POD_CORE, 7, t("demo.wb.core.task7.title"), "done", SEAT_GEMINI, t("demo.wb.core.task7.desc"), true),
    ],
    artifacts: [
      artifact(DEMO_ARTIFACTS.telemetryReport, t("demo.wb.core.art4"), SEAT_GEMINI, 2 * MINUTE_MS),
      artifact(DEMO_ARTIFACTS.hudLayout, t("demo.wb.core.art1"), SEAT_GEMINI, 50 * MINUTE_MS),
      artifact(DEMO_ARTIFACTS.companion, t("demo.wb.core.art2"), SEAT_CLAUDE, 6 * MINUTE_MS),
      artifact(DEMO_ARTIFACTS.crest, t("demo.wb.core.art3"), SEAT_GEMINI, 2 * DAY_MS),
    ],
  };
}

function artWhiteboard(locale: Locale): WhiteboardSnapshot {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  return {
    projectId: POD_ART,
    hasPhysicalWhiteboard: false,
    guildPosts: [
      post(POD_ART, 1, "guild", SEAT_ARCHIVIST, t("demo.seat.archivist"), t("demo.wb.art.post1"), 2 * HOUR_MS),
    ],
    nativeProjectionPosts: [],
    tasks: [
      task(POD_ART, 1, t("demo.wb.art.task1.title"), "done", SEAT_ARCHIVIST, t("demo.wb.art.task1.desc")),
      task(POD_ART, 2, t("demo.wb.art.task2.title"), "todo", null, t("demo.wb.art.task2.desc")),
    ],
    artifacts: [
      artifact(DEMO_ARTIFACTS.lightingMoods, t("demo.wb.art.art1"), SEAT_ARCHIVIST, 2 * HOUR_MS),
    ],
  };
}

export function seedWhiteboards(locale: Locale = "en"): Record<ProjectId, WhiteboardSnapshot> {
  return { [POD_CORE]: coreWhiteboard(locale), [POD_ART]: artWhiteboard(locale) };
}

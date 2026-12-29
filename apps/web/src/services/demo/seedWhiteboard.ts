/** Guild Whiteboards: guild posts, UI-only native projection feed, Quest tasks, pinned artifacts. */
import type {
  ProjectId,
  SeatId,
  WhiteboardArtifact,
  WhiteboardNotice,
  WhiteboardChannel,
  WhiteboardPost,
  WhiteboardTask,
  WhiteboardTaskStatus,
} from "@acr/shared-types";
import { treatPrice } from "@acr/shared-types";

import type { Locale } from "../../i18n";
import { noticeFallbackMd } from "../../features/whiteboard/whiteboardNotices";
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

/** A Guild notice post as the daemon writes it (guild channel, no author seat, fallback `contentMd`). */
function noticePost(projectId: ProjectId, seq: number, postId: string, notice: WhiteboardNotice, agoMs: number, locale: Locale): WhiteboardPost {
  return {
    ...post(projectId, seq, "guild", null, "Guild", noticeFallbackMd(notice, locale), agoMs),
    postId,
    notice,
  };
}

/** Seeded notices mirror the demo coin history (`treat-seed-*`) and arcade bests (Claude 6,800). */
function coreNotices(locale: Locale): Record<"trophy" | "arcade" | "parfait" | "gift" | "headpat", WhiteboardPost> {
  const treat = (seq: number, treatId: string, seatId: SeatId, name: string, kind: "mvp_trophy" | "mana_parfait" | "headpat", agoMs: number, note: string | null) =>
    noticePost(
      POD_CORE,
      seq,
      `notice-${treatId}`,
      {
        kind: kind === "headpat" ? "headpat_received" : "treat_received",
        recipientSeatId: seatId,
        recipientName: name,
        metadata: { treatId, treatKind: kind, coins: treatPrice(kind), note },
      },
      agoMs,
      locale,
    );
  return {
    trophy: treat(1, "treat-seed-2", SEAT_CLAUDE, "Claude", "mvp_trophy", 5 * HOUR_MS, null),
    arcade: noticePost(
      POD_CORE,
      3,
      "notice-arcade-seed-1",
      { kind: "arcade_record", recipientSeatId: SEAT_CLAUDE, recipientName: "Claude", metadata: { score: 6_800, previousBest: 5_250 } },
      2 * HOUR_MS,
      locale,
    ),
    parfait: treat(5, "treat-seed-3", SEAT_GEMINI, "Gemini", "mana_parfait", 35 * MINUTE_MS, translate(locale, "demo.wb.core.treatNote")),
    gift: noticePost(
      POD_CORE,
      6,
      "notice-gift-seed-1",
      {
        kind: "peer_gift_received",
        recipientSeatId: SEAT_GPT,
        recipientName: "GPT",
        metadata: { senderSeatId: SEAT_CLAUDE, senderName: "Claude", giftKind: "coffee", coins: 0, note: null },
      },
      22 * MINUTE_MS,
      locale,
    ),
    headpat: treat(10, "treat-seed-4", SEAT_GPT, "GPT", "headpat", 2 * MINUTE_MS, null),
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
  paletteNotes: artifactIdentity(POD_ART, "notes/palette-scratch.md", "text/markdown", 640),
};

function artifact(
  identity: ReturnType<typeof artifactIdentity>,
  title: string,
  pinnedBy: SeatId,
  agoMs: number,
  extra: Partial<Pick<WhiteboardArtifact, "pinned" | "version" | "updatedAt">> = {},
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
    ...extra,
  };
}

function coreWhiteboard(locale: Locale): WhiteboardSnapshot {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const notices = coreNotices(locale);
  return {
    projectId: POD_CORE,
    hasPhysicalWhiteboard: true,
    // One seq per project across both channels: notices interleave with the discussion by time.
    guildPosts: [
      notices.trophy,
      { ...post(POD_CORE, 2, "guild", null, t("demo.wb.author.guildMaster"), t("demo.wb.core.post1"), 3 * HOUR_MS, [SEAT_GPT]), undelivered: [SEAT_GPT] },
      notices.arcade,
      post(POD_CORE, 4, "guild", SEAT_CLAUDE, "Claude", t("demo.wb.core.post2"), 40 * MINUTE_MS, [SEAT_GPT]),
      notices.parfait,
      notices.gift,
      post(POD_CORE, 7, "guild", SEAT_GEMINI, "Gemini", t("demo.wb.core.post3"), 12 * MINUTE_MS),
      notices.headpat,
    ],
    nativeProjectionPosts: [
      post(POD_CORE, 8, "native_projection", SEAT_GPT, t("demo.wb.author.gptPlan"), t("demo.wb.core.native1"), 5 * MINUTE_MS),
      post(POD_CORE, 9, "native_projection", SEAT_CLAUDE, t("demo.wb.author.claudeTodo"), t("demo.wb.core.native2"), 4 * MINUTE_MS),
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
      artifact(DEMO_ARTIFACTS.hudLayout, t("demo.wb.core.art1"), SEAT_GEMINI, 50 * MINUTE_MS, { version: 3, updatedAt: isoAgo(9 * MINUTE_MS) }),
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
      artifact(DEMO_ARTIFACTS.paletteNotes, "Palette scratch notes", SEAT_ARCHIVIST, 25 * MINUTE_MS, { pinned: false }),
    ],
  };
}

export function seedWhiteboards(locale: Locale = "en"): Record<ProjectId, WhiteboardSnapshot> {
  return { [POD_CORE]: coreWhiteboard(locale), [POD_ART]: artWhiteboard(locale) };
}

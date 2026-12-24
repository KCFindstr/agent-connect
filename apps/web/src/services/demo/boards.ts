/** Sandbox Whiteboard quests and posts. */
import type {
  SeatId,
  SeatInstance,
  SendWhiteboardTasksResult,
  TreatRecord,
  WhiteboardNotice,
  WhiteboardPost,
  WhiteboardPostResult,
  WhiteboardTask,
} from "@acr/shared-types";

import { noticeFallbackMd } from "../../features/whiteboard/whiteboardNotices";
import { DEFAULT_LOCALE, isLocale, translateCurrent } from "../../i18n";
import { agentMessage } from "../chatFactory";
import { DaemonClientError } from "../errors";
import { randomId } from "../requestId";
import { seatThreadKey } from "../threadKeys";
import type {
  CreateWhiteboardTaskArgs,
  DeleteWhiteboardTaskArgs,
  PostWhiteboardMessageArgs,
  SendWhiteboardTasksArgs,
  TransitionWhiteboardTaskArgs,
  UpdateWhiteboardTaskArgs,
  WhiteboardSnapshot,
} from "../types";
import { POD_CORE, SEAT_GPT, nowIso } from "./constants";
import { requireSeat, wakeSeatIfSleeping, type SandboxContext } from "./context";
import { cloneOut } from "./world";

export function demoWhiteboard(ctx: SandboxContext, projectId: string): WhiteboardSnapshot {
  const board = ctx.world.whiteboards[projectId];
  if (!board) throw new DaemonClientError("NOT_FOUND", `No whiteboard for ${projectId}`);
  return board;
}

function emitBoard(ctx: SandboxContext, board: WhiteboardSnapshot): void {
  ctx.world.whiteboards[board.projectId] = board;
  ctx.emitter.emit({ kind: "whiteboard", snapshot: cloneOut(board) });
}

function worldPeers(ctx: SandboxContext, projectId: string, seatId: SeatId): SeatId[] {
  return ctx.world.snapshot.seats.filter((seat) => seat.projectId === projectId && seat.seatId !== seatId).map((seat) => seat.seatId);
}

/**
 * The project's next Whiteboard seq across both channels. Monotonic like the daemon's: the counter
 * starts from the highest seeded seq and never goes back, so a retracted post's seq is not reused.
 */
function nextSeq(ctx: SandboxContext, board: WhiteboardSnapshot): number {
  const surviving = Math.max(0, ...board.guildPosts.map((post) => post.seq), ...board.nativeProjectionPosts.map((post) => post.seq));
  const seq = Math.max(surviving, ctx.world.whiteboardSeqs.get(board.projectId) ?? 0) + 1;
  ctx.world.whiteboardSeqs.set(board.projectId, seq);
  return seq;
}

/** Deterministic id of a treat's notice post, so undoing the treat can retract it. */
export function demoTreatNoticePostId(treatId: string): string {
  return `notice-${treatId}`;
}

/**
 * Adds a Guild notice post to a project's Whiteboard, as the daemon does: guild channel, no author
 * seat, a `contentMd` fallback in the sandbox locale (note quoted). No-op (`null`) when the project has no board.
 */
export function postDemoNotice(
  ctx: SandboxContext,
  projectId: string,
  postId: string,
  notice: WhiteboardNotice,
  createdAt: string = nowIso(),
): WhiteboardPost | null {
  const board = ctx.world.whiteboards[projectId];
  if (!board) return null;
  const post: WhiteboardPost = {
    postId,
    seq: nextSeq(ctx, board),
    projectId,
    channel: "guild",
    sourceInstanceId: null,
    nativeObjectId: null,
    authorSeatId: null,
    authorLabel: "Guild",
    contentMd: noticeFallbackMd(notice, isLocale(ctx.world.settings.locale) ? ctx.world.settings.locale : DEFAULT_LOCALE),
    mentionSeatIds: [],
    rootCausalId: null,
    createdAt,
    notice,
  };
  emitBoard(ctx, { ...board, guildPosts: [...board.guildPosts.filter((candidate) => candidate.postId !== postId), post] });
  return post;
}

/** The treat (or headpat) notice for `treat`, on the recipient's project Whiteboard. */
export function postDemoTreatNotice(ctx: SandboxContext, treat: TreatRecord, recipient: SeatInstance): WhiteboardPost | null {
  if (!recipient.projectId) return null;
  return postDemoNotice(
    ctx,
    recipient.projectId,
    demoTreatNoticePostId(treat.treatId),
    {
      kind: treat.treat === "headpat" ? "headpat_received" : "treat_received",
      recipientSeatId: recipient.seatId,
      recipientName: recipient.displayName,
      metadata: { treatId: treat.treatId, treatKind: treat.treat, coins: treat.coins, note: treat.note },
    },
    treat.createdAt,
  );
}

/** Removes a notice post from whichever board holds it; `false` when none did (nothing is emitted). */
export function retractDemoNotice(ctx: SandboxContext, postId: string): boolean {
  let removed = false;
  for (const board of Object.values(ctx.world.whiteboards)) {
    if (!board.guildPosts.some((post) => post.postId === postId)) continue;
    emitBoard(ctx, { ...board, guildPosts: board.guildPosts.filter((post) => post.postId !== postId) });
    removed = true;
  }
  return removed;
}

export function postDemoWhiteboard(ctx: SandboxContext, args: PostWhiteboardMessageArgs): WhiteboardPostResult {
  const board = demoWhiteboard(ctx, args.projectId);
  const post: WhiteboardPost = {
    postId: randomId("post"),
    seq: nextSeq(ctx, board),
    projectId: args.projectId,
    channel: "guild",
    sourceInstanceId: null,
    nativeObjectId: null,
    authorSeatId: null,
    authorLabel: args.authorLabel,
    contentMd: args.contentMd,
    mentionSeatIds: args.mentionSeatIds,
    rootCausalId: randomId("root"),
    createdAt: nowIso(),
  };
  const undelivered: WhiteboardPostResult["undelivered"] = args.projectId === POD_CORE ? args.mentionSeatIds.filter((id) => id === SEAT_GPT) : [];
  emitBoard(ctx, { ...board, guildPosts: [...board.guildPosts, { ...post, undelivered }] });
  const pod = ctx.world.snapshot.projects.find((candidate) => candidate.id === args.projectId);
  for (const seatId of args.mentionSeatIds) {
    if (undelivered.includes(seatId)) continue;
    const seat = requireSeat(ctx, seatId);
    wakeSeatIfSleeping(ctx, seatId);
    if (pod?.coordinatorSeatId && pod.coordinatorSeatId !== seatId) {
      ctx.emitter.emit({ kind: "agent_exchange", fromSeatId: pod.coordinatorSeatId, toSeatId: seatId });
    }
    ctx.scheduler.after(1500, () => {
      const current = demoWhiteboard(ctx, args.projectId);
      const reply: WhiteboardPost = {
        ...post,
        postId: randomId("post"),
        seq: nextSeq(ctx, current),
        authorSeatId: seatId,
        authorLabel: seat.displayName,
        contentMd: translateCurrent("demo.reply.whiteboardAck", { seq: post.seq }),
        mentionSeatIds: post.contentMd.includes("demo: board mentions")
          ? worldPeers(ctx, post.projectId, seatId) : [],
        createdAt: nowIso(),
      };
      emitBoard(ctx, { ...current, guildPosts: [...current.guildPosts, reply] });
      ctx.emitter.emit({ kind: "chime", chime: "mention" });
    });
  }
  return { ...post, undelivered };
}

export function createDemoTask(ctx: SandboxContext, args: CreateWhiteboardTaskArgs): WhiteboardTask {
  const board = demoWhiteboard(ctx, args.projectId);
  const title = args.title.trim();
  if (!title) throw new DaemonClientError("INVALID_INPUT", "Quest title is required");
  if (args.claimedBySeatId) {
    const seat = requireSeat(ctx, args.claimedBySeatId);
    if (seat.projectId !== args.projectId || seat.lifecycleState !== "active") {
      throw new DaemonClientError("INVALID_INPUT", "Assignee must be an active seat in this project");
    }
  }
  const task: WhiteboardTask = {
    taskId: randomId("task"),
    projectId: args.projectId,
    title,
    descriptionMd: args.descriptionMd,
    status: "todo",
    version: 1,
    claimedBySeatId: args.claimedBySeatId ?? null,
    assigneeSeenVersion: 0,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  emitBoard(ctx, { ...board, tasks: [...board.tasks, task] });
  scheduleQuestProgress(ctx, task);
  return task;
}

function scheduleQuestProgress(ctx: SandboxContext, task: WhiteboardTask): void {
  if (task.status !== "todo" && task.status !== "in_progress") return;
  const claiming = task.status === "todo";
  ctx.scheduler.after(claiming ? 2500 : 2000, () => {
    const current = ctx.world.whiteboards[task.projectId]?.tasks.find(({ taskId }) => taskId === task.taskId);
    if (current?.status !== task.status || current.version !== task.version) return;
    const seats = ctx.world.snapshot.seats.filter(
      (seat) => seat.projectId === task.projectId && seat.lifecycleState === "active",
    );
    const seat = seats.find(({ seatId }) => seatId === current.claimedBySeatId) ?? seats[0];
    if (!seat) return;
    transitionDemoTask(ctx, {
      taskId: task.taskId,
      expectedVersion: current.version,
      status: claiming ? "in_progress" : "review",
      claimSeatId: seat.seatId,
    });
    ctx.scheduler.emitSnapshot();
  }, claiming ? undefined : task.claimedBySeatId ?? undefined);
}

export function transitionDemoTask(ctx: SandboxContext, args: TransitionWhiteboardTaskArgs): WhiteboardTask {
  for (const board of Object.values(ctx.world.whiteboards)) {
    const task = board.tasks.find((candidate) => candidate.taskId === args.taskId);
    if (!task) continue;
    if (task.version !== args.expectedVersion) {
      throw new DaemonClientError("CONFLICT", `Quest moved to version ${task.version}: refresh and retry`);
    }
    const nextVersion = task.version + 1;
    const nextAssignee = args.status === "todo" ? null : args.claimSeatId ?? task.claimedBySeatId;
    const next: WhiteboardTask = {
      ...task,
      status: args.status,
      version: nextVersion,
      claimedBySeatId: nextAssignee,
      assigneeSeenVersion:
        nextAssignee === null
          ? 0
          : args.claimSeatId && args.claimSeatId === nextAssignee
            ? nextVersion
            : nextAssignee !== task.claimedBySeatId
              ? 0
              : task.assigneeSeenVersion >= task.version
                ? nextVersion
                : task.assigneeSeenVersion,
      updatedAt: nowIso(),
    };
    emitBoard(ctx, { ...board, tasks: board.tasks.map((candidate) => (candidate.taskId === task.taskId ? next : candidate)) });
    scheduleQuestProgress(ctx, next);
    return next;
  }
  throw new DaemonClientError("NOT_FOUND", `Unknown quest ${args.taskId}`);
}

export function updateDemoTask(ctx: SandboxContext, args: UpdateWhiteboardTaskArgs): WhiteboardTask {
  for (const board of Object.values(ctx.world.whiteboards)) {
    const task = board.tasks.find((candidate) => candidate.taskId === args.taskId);
    if (!task) continue;
    if (task.version !== args.expectedVersion) {
      throw new DaemonClientError("CONFLICT", `Quest moved to version ${task.version}: refresh and retry`);
    }
    const nextTitle = args.title === undefined ? task.title : args.title.trim();
    if (!nextTitle) throw new DaemonClientError("INVALID_INPUT", "Quest title is required");
    let nextAssignee = task.claimedBySeatId;
    if (args.claimedBySeatId !== undefined) {
      if (args.claimedBySeatId === null) {
        nextAssignee = null;
      } else {
        const seat = requireSeat(ctx, args.claimedBySeatId);
        if (seat.projectId !== task.projectId || seat.lifecycleState !== "active") {
          throw new DaemonClientError("INVALID_INPUT", "Assignee must be an active seat in this project");
        }
        nextAssignee = seat.seatId;
      }
    }
    const nextDesc = args.descriptionMd === undefined ? task.descriptionMd : args.descriptionMd;
    const nextVersion = task.version + 1;
    const assigneeChanged = nextAssignee !== task.claimedBySeatId;
    const contentChanged = nextTitle !== task.title || nextDesc !== task.descriptionMd;
    const nextSeen =
      nextAssignee === null || assigneeChanged
        ? 0
        : contentChanged
          ? task.assigneeSeenVersion
          : task.assigneeSeenVersion >= task.version
            ? nextVersion
            : task.assigneeSeenVersion;
    const next: WhiteboardTask = {
      ...task,
      title: nextTitle,
      descriptionMd: nextDesc,
      status: args.status ?? task.status,
      claimedBySeatId: nextAssignee,
      assigneeSeenVersion: nextSeen,
      version: nextVersion,
      updatedAt: nowIso(),
    };
    emitBoard(ctx, { ...board, tasks: board.tasks.map((candidate) => (candidate.taskId === task.taskId ? next : candidate)) });
    return next;
  }
  throw new DaemonClientError("NOT_FOUND", `Unknown quest ${args.taskId}`);
}

export function deleteDemoTask(ctx: SandboxContext, args: DeleteWhiteboardTaskArgs): string {
  for (const board of Object.values(ctx.world.whiteboards)) {
    const task = board.tasks.find((candidate) => candidate.taskId === args.taskId);
    if (!task) continue;
    if (task.version !== args.expectedVersion) {
      throw new DaemonClientError("CONFLICT", `Quest moved to version ${task.version}: refresh and retry`);
    }
    emitBoard(ctx, { ...board, tasks: board.tasks.filter((candidate) => candidate.taskId !== task.taskId) });
    return task.projectId;
  }
  throw new DaemonClientError("NOT_FOUND", `Unknown quest ${args.taskId}`);
}

export function sendDemoTasksToOwners(ctx: SandboxContext, args: SendWhiteboardTasksArgs): SendWhiteboardTasksResult {
  const board = demoWhiteboard(ctx, args.projectId);
  const requested = new Set(args.taskIds);
  if (requested.size === 0) {
    throw new DaemonClientError("INVALID_INPUT", "Select at least one quest to send");
  }
  let skippedUnassigned = 0;
  const byOwner = new Map<SeatId, WhiteboardTask[]>();
  for (const task of board.tasks) {
    if (!requested.has(task.taskId) || task.status === "archived") continue;
    if (!task.claimedBySeatId) {
      skippedUnassigned += 1;
      continue;
    }
    const list = byOwner.get(task.claimedBySeatId) ?? [];
    list.push(task);
    byOwner.set(task.claimedBySeatId, list);
  }
  const sentSeatIds: SeatId[] = [];
  const seenIds = new Set<string>();
  let sentTaskCount = 0;
  for (const [seatId, tasks] of byOwner) {
    const seat = requireSeat(ctx, seatId);
    wakeSeatIfSleeping(ctx, seatId);
    sentSeatIds.push(seatId);
    sentTaskCount += tasks.length;
    for (const task of tasks) seenIds.add(task.taskId);
    const summary = tasks.map((task) => `- ${task.title} (${task.taskId})`).join("\n");
    ctx.scheduler.after(900, () => {
      ctx.scheduler.upsertChat(
        seatThreadKey(seatId),
        agentMessage(seatId, seat.displayName, `Received ${tasks.length} whiteboard task(s):\n${summary}`),
      );
    });
  }
  if (seenIds.size > 0) {
    emitBoard(ctx, {
      ...board,
      tasks: board.tasks.map((task) =>
        seenIds.has(task.taskId) ? { ...task, assigneeSeenVersion: task.version } : task,
      ),
    });
  }
  return { sentTaskCount, sentSeatIds, skippedUnassigned, undeliveredSeatIds: [] };
}

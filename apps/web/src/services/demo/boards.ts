/** Sandbox Whiteboard quests/posts and Guild Master rewards (Ledger 4). */
import type { ModelCareerView, RewardEvent, SeatId, SendWhiteboardTasksResult, WhiteboardPost, WhiteboardPostResult, WhiteboardTask } from "@acr/shared-types";

import { translateCurrent } from "../../i18n";
import { agentMessage } from "../chatFactory";
import { DaemonClientError } from "../errors";
import { randomId } from "../requestId";
import { seatThreadKey } from "../threadKeys";
import type {
  AwardRewardArgs,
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

function nextSeq(board: WhiteboardSnapshot): number {
  return Math.max(0, ...board.guildPosts.map((post) => post.seq), ...board.nativeProjectionPosts.map((post) => post.seq)) + 1;
}

export function postDemoWhiteboard(ctx: SandboxContext, args: PostWhiteboardMessageArgs): WhiteboardPostResult {
  const board = demoWhiteboard(ctx, args.projectId);
  const post: WhiteboardPost = {
    postId: randomId("post"),
    seq: nextSeq(board),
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
        seq: nextSeq(current),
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

function updateCareer(careers: ModelCareerView[], event: RewardEvent): ModelCareerView[] {
  const existing = careers.find((career) => career.canonicalModelFamily === event.canonicalModelFamily);
  const base: ModelCareerView = existing ?? {
    canonicalModelFamily: event.canonicalModelFamily,
    coinsBalance: 0,
    totalRewardsCount: 0,
    averageRating: null,
    lastRewardedAt: null,
  };
  const count = base.totalRewardsCount + 1;
  const averageRating =
    event.rating === null
      ? base.averageRating
      : Number((((base.averageRating ?? event.rating) * base.totalRewardsCount + event.rating) / count).toFixed(2));
  const next: ModelCareerView = {
    ...base,
    coinsBalance: base.coinsBalance + event.amount,
    totalRewardsCount: count,
    averageRating,
    lastRewardedAt: event.createdAt,
  };
  return existing ? careers.map((career) => (career === existing ? next : career)) : [...careers, next];
}

export function awardDemoReward(ctx: SandboxContext, args: AwardRewardArgs): RewardEvent {
  if (!Number.isFinite(args.amount) || args.amount <= 0) throw new DaemonClientError("INVALID_INPUT", "Rewards must be positive");
  const seat = requireSeat(ctx, args.seatId);
  const event: RewardEvent = {
    rewardId: randomId("rw"),
    harness: seat.harness,
    modelSlug: seat.modelSlug,
    canonicalModelFamily: seat.canonicalModelFamily,
    seatId: seat.seatId,
    amount: Math.round(args.amount),
    snackType: args.snackType,
    rating: args.rating,
    note: args.note,
    createdAt: nowIso(),
  };
  ctx.world.rewardEvents = [event, ...ctx.world.rewardEvents];
  ctx.world.ledgers.modelCareers = updateCareer(ctx.world.ledgers.modelCareers, event);
  ctx.emitter.emit({ kind: "ledgers", ledgers: cloneOut(ctx.world.ledgers) });
  // Anti-gaming: work-focused seats never learn about rewards, so they can't optimize for them.
  if (seat.autonomyMode === "living") {
    ctx.scheduler.after(900, () =>
      ctx.scheduler.upsertChat(seatThreadKey(seat.seatId), agentMessage(seat.seatId, seat.displayName, translateCurrent("demo.reply.rewardThanks"))),
    );
  }
  return event;
}

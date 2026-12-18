/** What happened between two snapshots that a person away from the window would want to know. */
import type { ApprovalRecord, AuthState, CampusSnapshot, CoreRejection, HarnessKind, IsoTimestamp, OperationKind, OperationRecord, ProjectId, SeatId, SeatRuntimeSnapshot } from "@acr/shared-types";

import type { DaemonClientEvent, WhiteboardSnapshot } from "../../services/types";

export type MentionNotice = { kind: "mention"; key: string; author: string; targets: string[]; text: string; seatId?: SeatId; projectId?: ProjectId };

type SnapshotNotice =
  | { kind: "approval" | "question"; key: string; seatId: SeatId; approvalId: string; text: string }
  | { kind: "turn_ended"; key: string; seatId: SeatId; operation: OperationRecord }
  | { kind: "cli_limit"; key: string; harness: HarnessKind; resetAt: IsoTimestamp | null };

export type NoticeEvent = SnapshotNotice | MentionNotice | { kind: "turn_failed"; seatId: SeatId; rejection: CoreRejection };

const STARTED_BY_USER: ReadonlySet<OperationKind> = new Set(["user_prompt", "slash_command", "project_talk", "subagent_direct_turn", "subagent_relay_steer"]);

export function startedByUser(operation: OperationRecord): boolean {
  return STARTED_BY_USER.has(operation.kind);
}

function limited(auth: AuthState): { bucket: string; resetAt: IsoTimestamp | null } | null {
  return auth.kind === "rate_limited" || auth.kind === "quota_exhausted" ? { bucket: auth.bucket, resetAt: auth.resetAt } : null;
}

function isOpen(approval: ApprovalRecord): boolean {
  return approval.state === "pending";
}

function questionOf(approval: ApprovalRecord): string | null {
  const payload = approval.requestPayload;
  if (payload?.kind === "user_input_questions") return payload.questions[0]?.prompt ?? "";
  return approval.questions && approval.questions.length > 0 ? (approval.questions[0]?.prompt ?? "") : null;
}

/** A terminal record still shown as the active one has ended too. */
function running(runtime: SeatRuntimeSnapshot | undefined): OperationRecord | null {
  const operation = runtime?.activeOperation ?? null;
  return operation !== null && operation.terminalAt === null ? operation : null;
}

/** Nothing is reported across a restart of the daemon: its first picture is where counting starts. */
export function noticesBetween(previous: CampusSnapshot | null, current: CampusSnapshot | null): SnapshotNotice[] {
  if (previous === null || current === null || previous === current || previous.daemonEpoch !== current.daemonEpoch) return [];
  const before = new Map(previous.runtimes.map((runtime) => [runtime.seatId, runtime] as const));
  const harnessOf = new Map(current.seats.map((seat) => [seat.seatId, seat.harness] as const));
  const events: SnapshotNotice[] = [];
  const limits = new Set<string>();
  for (const runtime of current.runtimes) {
    const old = before.get(runtime.seatId);
    if (!old) continue;
    const known = new Set(old.pendingApprovals.map(({ approvalId }) => approvalId));
    for (const approval of runtime.pendingApprovals) {
      if (known.has(approval.approvalId) || !isOpen(approval)) continue;
      const question = questionOf(approval);
      events.push({ kind: question === null ? "approval" : "question", key: `approval:${approval.approvalId}`, seatId: runtime.seatId, approvalId: approval.approvalId, text: question || approval.title });
    }
    const ended = running(old);
    if (ended !== null && running(runtime)?.opId !== ended.opId) {
      const last = runtime.activeOperation?.opId === ended.opId ? runtime.activeOperation : ended;
      events.push({ kind: "turn_ended", key: `turn:${ended.opId}`, seatId: runtime.seatId, operation: last });
    }
    const limit = limited(runtime.authState);
    const harness = harnessOf.get(runtime.seatId);
    if (limit !== null && harness !== undefined && limited(old.authState) === null) {
      const key = `limit:${harness}:${limit.bucket}:${limit.resetAt ?? ""}`;
      if (!limits.has(key)) events.push({ kind: "cli_limit", key, harness, resetAt: limit.resetAt });
      limits.add(key);
    }
  }
  return events;
}

function firstLine(text: string): string {
  const [line = ""] = text.trimStart().split(/\r?\n/, 1);
  const characters = Array.from(line.trimEnd());
  return characters.length > 120 ? characters.slice(0, 119).join("") + "…" : characters.join("");
}

export function noticeFromEvent(event: DaemonClientEvent, snapshot: CampusSnapshot): NoticeEvent | null {
  if (event.kind === "harness_launch_rejected" && event.daemonEpoch === snapshot.daemonEpoch) {
    return { kind: "turn_failed", seatId: event.seatId, rejection: event.rejection };
  }
  if (event.kind !== "agent_message" || event.mode !== "mention" || event.fromSeatId === "human" || !event.inboxId) return null;
  const author = snapshot.seats.find((seat) => seat.seatId === event.fromSeatId)?.displayName;
  const target = snapshot.seats.find((seat) => seat.seatId === event.toSeatId)?.displayName;
  return author && target ? { kind: "mention", key: "inbox:" + event.inboxId, author, targets: [target], text: firstLine(event.preview), seatId: event.toSeatId } : null;
}

export function whiteboardMentionNotices(
  previous: WhiteboardSnapshot | undefined, board: WhiteboardSnapshot, snapshot: CampusSnapshot,
): MentionNotice[] {
  if (!previous || previous === board) return [];
  const known = new Set(previous.guildPosts.map((post) => post.postId));
  const projectSeats = new Map(snapshot.seats.filter((seat) => seat.projectId === board.projectId).map((seat) => [seat.seatId, seat.displayName]));
  return board.guildPosts.flatMap((post) => {
    if (known.has(post.postId) || post.authorSeatId === null) return [];
    const targets = [...new Set(post.mentionSeatIds)].flatMap((id) => {
      const name = projectSeats.get(id);
      return name === undefined ? [] : [name];
    });
    if (targets.length === 0) return [];
    known.add(post.postId);
    return [{ kind: "mention", key: "post:" + post.postId, author: post.authorLabel, targets, text: firstLine(post.contentMd), projectId: board.projectId }];
  });
}

/** Keep a bounded window of delivered notices for the current daemon scope. */
export function rememberNotice(seen: Set<string>, key: string): boolean {
  if (seen.has(key)) return false;
  seen.add(key);
  const oldest = seen.values().next().value;
  if (seen.size > 400 && oldest !== undefined) seen.delete(oldest);
  return true;
}

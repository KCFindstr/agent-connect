import type {
  ArtifactId,
  DeliveryId,
  GrantId,
  IsoTimestamp,
  PolicyRevision,
  ProjectId,
  RootCausalId,
  SeatId,
  TaskId,
} from "./ids";

export type WhiteboardChannel = "guild" | "native_projection";

export interface WhiteboardPost {
  postId: string;
  seq: number;
  projectId: ProjectId;
  channel: WhiteboardChannel;
  sourceInstanceId: string | null;
  nativeObjectId: string | null;
  nativeWatermark?: string | null;
  authorSeatId: SeatId | null;
  authorLabel: string;
  contentMd: string;
  mentionSeatIds: SeatId[];
  rootCausalId: RootCausalId | null;
  createdAt: IsoTimestamp;
}

export interface GuildBoardDeltaPage {
  projectId: ProjectId;
  seatId: SeatId;
  previousCursorSeq: number;
  nextCursorSeq: number;
  truncatedSummary: string | null;
  posts: WhiteboardPost[];
}

export type WhiteboardTaskStatus =
  | "todo"
  | "in_progress"
  | "review"
  | "blocked"
  | "done";

export interface WhiteboardTask {
  taskId: TaskId;
  projectId: ProjectId;
  title: string;
  descriptionMd: string;
  status: WhiteboardTaskStatus;
  version: number;
  claimedBySeatId: SeatId | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export type ArtifactProvenance =
  | { kind: "repository"; branch: string; commitSha: string; relPath: string }
  | { kind: "generated"; producer: string; relPath: string };

/**
 * Public immutable SHA-256 content-addressed artifact metadata (P1-9).
 * Omits internal host `blobPath` — clients fetch content via authorized `artifactId`.
 */
export interface WhiteboardArtifact {
  artifactId: ArtifactId;
  projectId: ProjectId;
  title: string;
  sha256: string;
  byteSize: number;
  mimeType: string;
  provenance?: ArtifactProvenance;
  sourceBranch: string | null;
  sourceCommitSha: string | null;
  sourceRelPath: string;
  pinnedBySeatId: SeatId | null;
  createdAt: IsoTimestamp;
}

export type MessageMode = "notify" | "ask" | "handoff";

export type OutboxDeliveryStatus =
  | "pending"
  | "delivered"
  | "acked"
  | "expired";

export interface OutboxDelivery {
  deliveryId: DeliveryId;
  idempotencyKey: string;
  rootId: RootCausalId;
  parentDeliveryId: DeliveryId | null;
  branchAncestors?: SeatId[];
  fromSeatId: SeatId;
  toSeatId: SeatId;
  effectKind: MessageMode;
  payload: Record<string, unknown>;
  policyRevision: PolicyRevision;
  status: OutboxDeliveryStatus;
  createdAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
}

export interface CrossProjectGrant {
  grantId: GrantId;
  fromSeatId: SeatId;
  toSeatId: SeatId;
  action: string;
  payloadDigest: string;
  artifactIds: ArtifactId[];
  policyRevision: PolicyRevision;
  consumedAt: IsoTimestamp | null;
  expiresAt: IsoTimestamp;
}

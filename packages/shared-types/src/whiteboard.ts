import type {
  ArtifactId,
  IsoTimestamp,
  ProjectId,
  RootCausalId,
  SeatId,
  TaskId,
} from "./ids";
import type { GiftKind, TreatKind } from "./coins";

export type WhiteboardChannel = "guild" | "native_projection";

/** Non-interrupting Guild notice the daemon posts on the Whiteboard for a light, non-work event. */
export type NoticeKind = "treat_received" | "headpat_received" | "peer_gift_received" | "arcade_record";

export const NOTICE_KINDS: readonly NoticeKind[] = ["treat_received", "headpat_received", "peer_gift_received", "arcade_record"];

export interface WhiteboardNoticeMetadata {
  /** `treat_received` / `headpat_received`. */
  treatId?: string;
  treatKind?: TreatKind;
  /** Coins that went to the purse (`0` for a headpat, a drink or a snack). */
  coins?: number;
  /** The giver's optional note on a treat or gift. */
  note?: string | null;
  /** `peer_gift_received`. */
  senderSeatId?: string;
  senderName?: string;
  /** Missing on gifts from before agents chose them, which were snacks. */
  giftKind?: GiftKind;
  outingId?: string;
  /** The arcade machine. */
  objectId?: string;
  /** `arcade_record`. */
  score?: number;
  /** `arcade_record`: `0` when it is the first score on the machine. */
  previousBest?: number;
  /** What the notice is about (the treat or outing id); an undone treat's notice is retracted by it. */
  sourceRef?: string;
}

export interface WhiteboardNotice {
  kind: NoticeKind;
  recipientSeatId: SeatId;
  recipientName: string;
  metadata: WhiteboardNoticeMetadata;
}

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
  /** Set on a Guild notice post; `contentMd` then holds an English fallback line. */
  notice?: WhiteboardNotice | null;
}

export interface GuildBoardDeltaPage {
  projectId: ProjectId;
  seatId: SeatId;
  previousCursorSeq: number;
  nextCursorSeq: number;
  truncatedSummary: string | null;
  posts: WhiteboardPost[];
}

export interface WhiteboardPostsPage {
  projectId: ProjectId;
  channel: WhiteboardChannel | null;
  items: WhiteboardPost[];
  nextBeforeSeq: number | null;
  hasMore: boolean;
}

export type WhiteboardTaskStatus =
  | "todo"
  | "in_progress"
  | "review"
  | "blocked"
  | "done"
  | "archived";

export interface UpdateWhiteboardTaskRequest {
  taskId: TaskId;
  expectedVersion: number;
  title?: string;
  descriptionMd?: string;
  status?: WhiteboardTaskStatus;
  /** Omitted keeps the current assignee; `null` unassigns; `SeatId` assigns. */
  claimedBySeatId?: SeatId | null;
}

export interface WhiteboardTask {
  taskId: TaskId;
  projectId: ProjectId;
  title: string;
  descriptionMd: string;
  status: WhiteboardTaskStatus;
  version: number;
  claimedBySeatId: SeatId | null;
  /** Task `version` last seen by the current assignee (`0` when unseen or newly reassigned). */
  assigneeSeenVersion: number;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface SendWhiteboardTasksResult {
  sentTaskCount: number;
  sentSeatIds: SeatId[];
  skippedUnassigned: number;
  undeliveredSeatIds: SeatId[];
}

export type ArtifactProvenance =
  | { kind: "repository"; branch: string; commitSha: string; relPath: string }
  | { kind: "generated"; producer: string; relPath: string };

/**
 * Public SHA-256 content-addressed artifact metadata (P1-9).
 * Omits internal host `blobPath`: clients fetch content via authorized `artifactId`.
 * An update keeps `artifactId` and adds a version, so every link opens the newest one.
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
  /** Missing means pinned. Unpinned artifacts stay readable through their links. */
  pinned?: boolean;
  /** Newest version, counted from 1. Missing means 1. */
  version?: number;
  /** When the newest version was saved. Missing means `createdAt`. */
  updatedAt?: IsoTimestamp;
}

/** One saved version of an artifact. */
export interface ArtifactVersion {
  version: number;
  sha256: string;
  byteSize: number;
  mimeType: string;
  savedBySeatId: SeatId | null;
  createdAt: IsoTimestamp;
}

export type MessageMode = "notify" | "ask" | "handoff";

export interface WhiteboardPostResult extends WhiteboardPost {
  undelivered: SeatId[];
}

/** Phase 2 rich output & workspace inspection bounds shared across FE and bridges. */
export const MAX_CHECK_WORKSPACE_PATHS = 32;
export const MAX_INLINE_HTML_BYTES = 4 * 1024 * 1024;
export const MAX_MARKDOWN_CHARS = 64_000;
export const MAX_HIGHLIGHT_BYTES = 16 * 1024;
export const MAX_AUTO_EXPANDED_HTML_EMBEDS = 2;

/** A file the user can see in the app: in a workspace (or by absolute path), pinned, or sent with a message. */
export type FileSource =
  | { kind: "file"; projectId: ProjectId; seatId?: SeatId; path: string }
  /** The newest version, unless `version` names another. */
  | { kind: "artifact"; projectId: ProjectId; artifactId: string; version?: number }
  | { kind: "attachment"; attachmentId: string };

export interface DownloadInfo {
  name: string;
  byteSize: number;
  /** The `limits.downloadMb` setting in bytes; a larger file is refused. */
  limitBytes: number;
}

/** What came of saving a file on this computer. */
export type SaveFileOutcome =
  | { state: "saved"; path: string }
  | { state: "cancelled" }
  | { state: "too_large"; byteSize: number; limitBytes: number };

/** Containment-verified workspace file payload returned by `read_workspace_file`. */
export interface WorkspaceFileView {
  relPath: string;
  mimeType: string;
  byteSize: number;
  truncated: boolean;
  binary: boolean;
  text?: string;
  base64?: string;
  /** The path names a directory: nothing is read, and viewers offer the OS file manager instead. */
  isDirectory?: boolean;
}

/** Handle returned when registering an inline HTML preview with the desktop `acr-artifact` protocol. */
export interface InlineHtmlPreviewHandle {
  previewId: string;
  url: string;
  hasExternalUrls: boolean;
  externalAllowed: boolean;
}

/** Request to pin an in-memory generated artifact without writing to the project repository. */
export interface PinGeneratedArtifactRequest {
  projectId: ProjectId;
  /** Seat whose workspace supplies relative assets. */
  seatId?: SeatId;
  title: string;
  content: string;
  filename: string;
  mimeType?: string;
}

/** Request to upload and pin a user-selected file into the project whiteboard artifact store. */
export interface PinUploadedArtifactRequest {
  projectId: ProjectId;
  fileName: string;
  mimeType?: string;
  bytesBase64: string;
  title?: string;
}

/** Request to register an ephemeral inline HTML snippet for sandboxed iframe rendering. */
export interface RegisterInlineHtmlPreviewRequest {
  projectId: ProjectId;
  seatId?: SeatId;
  html: string;
  allowExternal?: boolean;
  /** Keep external HTTPS assets strictly blocked even when the project is trusted (standalone file previews). */
  strictOffline?: boolean;
  /** Verified workspace-relative source file path used to scope `<base href>` to the document's directory. */
  sourceRelPath?: string;
}

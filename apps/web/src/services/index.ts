export { connectDaemonClient } from "./daemonClient";
export type { ConnectOptions } from "./daemonClient";

export { createTauriClient, isTauriAvailable, tauriInvoke } from "./tauriBridge";
export {
  COMPANION_CSRF_HEADER,
  clearCompanionSession,
  enrollCompanionDevice,
  hasCompanionWriteKey,
  onCompanionUnauthorized,
  pinnedCompanionOrigin,
  probeCompanion,
  verifyCompanionSession,
} from "./companionBridge";
export { createCompanionClient } from "./companionClient";
export { dispatchDaemonEvent } from "./daemonEvents";
export { adaptCompanionSnapshot } from "./companionSnapshot";
export { isRemoteApprovalModeTransitionAllowed, remoteApprovalModeBlock } from "./approvalModePolicy";
export type { RemoteModeBlock } from "./approvalModePolicy";
export { isPendingRequestPayload } from "./wireGuards";
export { createDemoSandboxClient } from "./demoSandbox";
export { NO_TRANSPORT_CAPABILITIES } from "./capabilities";

export { configureChimes, getChimeConfig, playChime } from "./audioChimes";
export type { ChimeConfig, ChimeKind } from "./audioChimes";

export { DaemonClientError, isCoreRejection, isRejectionCode, toDaemonClientError } from "./errors";
export { newClientRequestId, randomId } from "./requestId";
export { childThreadKey, podThreadKey, seatThreadKey, threadKeyForTarget } from "./threadKeys";
export {
  MENTION_SEPARATOR,
  buildMentionDirectory,
  leadingMention,
  mentionHandle,
  parseMentions,
  podSlug,
  resolveMention,
} from "./mentions";
export type { MentionDirectoryEntry } from "./mentions";
export {
  agentMessage,
  commandResultEntry,
  diffEntry,
  exchangeEntry,
  humanMessage,
  systemMessage,
  toolCallEntry,
} from "./chatFactory";
export { findApproval, patchPod, patchRuntime, patchSeat, removeApproval, restoreApproval } from "./snapshotPatch";

export type * from "./types";

export { connectDaemonClient } from "./daemonClient";
export type { ConnectOptions } from "./daemonClient";

export { buildTauriArtifactFrameUrl, createTauriClient, isTauriAvailable, listenTauriEvent, tauriInvoke } from "./tauriBridge";
export {
  COMPANION_CSRF_HEADER,
  clearCompanionSession,
  enrollCompanionDevice,
  getCompanionCredGen,
  hasCompanionWriteKey,
  onCompanionCredentialChange,
  onCompanionUnauthorized,
  pinnedCompanionOrigin,
  probeCompanion,
  verifyCompanionSession,
  signOutCompanionSession,
} from "./companionBridge";
export { nextResourceGen } from "./resourceGen";
export { createCompanionClient } from "./companionClient";
export { dispatchDaemonEvent } from "./daemonEvents";
export { SUMMARY_OP_ID_PREFIX, adaptCompanionSnapshot, isSummaryOperation } from "./companionSnapshot";
export {
  REMOTE_APPROVE_BLOCK_MESSAGE,
  isRemoteApprovalModeTransitionAllowed,
  remoteApprovalModeBlock,
  remoteApproveBlock,
  seatModeFor,
} from "./approvalModePolicy";
export type { RemoteApproveBlock, RemoteModeBlock } from "./approvalModePolicy";
export {
  detectExternalHtmlUrls,
  isInlineHtmlPreviewHandle,
  isPendingRequestPayload,
  isWhiteboardArtifact,
  isWorkspaceFileView,
  isWorkspacePathList,
} from "./wireGuards";
export {
  DESKTOP_NOTICE_CLICKED_EVENT,
  NOTICE_HASH_PREFIX,
  NOTICE_SW_CLICK_MESSAGE_TYPE,
  NOTICE_SW_READY_MESSAGE_TYPE,
  NOTICE_SW_URL,
  attachNotificationServiceWorkerListener,
  buildClickPayload,
  consumeColdStartNoticeHash,
  deliverBrowserNotification,
  emitDesktopNoticeClicked,
  ensureNotificationServiceWorker,
  getBrowserNotificationAvailability,
  onDesktopNoticeClicked,
  sanitizeNotificationText,
} from "./noticeEvents";
export type {
  BrowserNotificationAvailability,
  BrowserNotificationConstructorLike,
  BrowserNotificationEnv,
  BrowserNotificationInstanceLike,
  BrowserServiceWorkerContainerLike,
  BrowserServiceWorkerLike,
  BrowserServiceWorkerRegistrationLike,
  DesktopNoticeClickListener,
} from "./noticeEvents";
export { isAllowedExternalUrl, openExternalUrl } from "./externalLinks";
export { NO_TRANSPORT_CAPABILITIES } from "./capabilities";

export { configureChimes, getChimeConfig, playChime } from "./audioChimes";
export type { ChimeConfig, ChimeKind } from "./audioChimes";

export { DaemonClientError, isCoreRejection, isRejectionCode, rejectionMessage, toDaemonClientError } from "./errors";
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
  sortMentionDirectory,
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
export {
  cacheHitRatioOf,
  dedupeUsage,
  podUsageWindow,
  sampleTokenBreakdown,
  totalInputTokens,
  totalUsageTokens,
  usageTotals,
} from "./usageLedger";
export type { PodUsageWindow, TokenBreakdown, UsageTotals } from "./usageLedger";
export { deriveProjectWorkspace, isLastProjectAnchor, isProjectAnchorKind, latestArtifactBranch } from "./projectWorkspaces";
export { projectBuildEdit } from "./buildProjection";
export {
  PROJECT_NAME_MAX_CHARS,
  assertValidProjectName,
  assertValidProjectPatch,
  hasProjectChanges,
  isValidProjectName,
} from "./projectPatch";

export {
  isTrustedReleaseUrl,
  makeUnavailableUpdateResult,
  normalizeTrustedReleaseUrl,
  resolveReleasePageUrl,
  resolveUpdateActionUrl,
  sanitizeUpdateCheckResult,
} from "./updater";

export type * from "./types";

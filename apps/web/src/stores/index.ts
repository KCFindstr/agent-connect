export { INITIAL_GUILD_DATA, useGuildStore } from "./guildStore";
export type {
  ApprovalDecisionInput,
  ApprovalDecisionResult,
  BuildHistoryEntry,
  GuildDataState,
  GuildStore,
  HydrationState,
  PaperAirplaneRequest,
} from "./guildStore";

export {
  DEFAULT_HOVER_TIP_DELAY_MS,
  DEV_TOGGLES_ENABLED,
  INSPECTOR_DEFAULT_WIDTH_PX,
  INSPECTOR_MAX_WIDTH_PX,
  INSPECTOR_MIN_WIDTH_PX,
  INSPECTOR_SPLIT_DEFAULT_WIDTH_PX,
  INTERFACE_SCALES,
  PROJECT_TALK_DRAWER_WIDTH_PX,
  motionPreferenceOf,
  useUiStore,
} from "./uiStore";
export type {
  InspectorTab,
  MobileTab,
  SeatMoveRequest,
  SettingsTab,
  StatsTab,
  UiActions,
  UiState,
  UiStore,
} from "./uiStore";

export { selectLocale } from "./localeActions";

export { SOUND_EVENTS, SOUND_OPTIONS, chimeFor, getSoundChoices, parseSoundChoices, playBuildSound, playSound, setSoundChoice } from "./soundChoices";
export type { SoundChoice, SoundChoices, SoundEvent, SoundOption } from "./soundChoices";

export { cancelHarnessSignIn, probeHarnesses, startHarnessSignIn, submitHarnessSignInInput } from "./harnessHealthActions";
export { healthFor, launchRejectionText, useHarnessHealth } from "./harnessHealthStore";

export { useAgentPresence } from "./agentPresenceStore";
export type { SeatSpeech } from "./agentPresenceStore";

export {
  PAIRING_TTL_MS,
  selectConfirmedRemotePolicy,
  selectConfirmedRequireStepUp,
  useCompanionConfigStore,
  useRemoteApprovalPolicy,
} from "./companionConfigStore";
export type { CompanionConfigStore, PairingChallenge } from "./companionConfigStore";

export { projectSavingKey } from "./guild/support";
export {
  EMPTY_QUESTION_DRAFT,
  clearAllQuestionDrafts,
  clearQuestionDraft,
  getQuestionDraft,
  questionDraftKey,
  readFreeform,
  readFreeformEnabled,
  readSelected,
  seedQuestionDraft,
  setQuestionDraft,
  subscribeQuestionDrafts,
  useQuestionDraft,
} from "./questionDraftStore";
export type {
  QuestionDraft,
  QuestionDraftBinding,
  QuestionFreeform,
  QuestionFreeformEnabled,
  QuestionSelections,
} from "./questionDraftStore";

export {
  AUTO_DOWNLOAD_STORAGE_KEY,
  AUTO_UPDATE_STORAGE_KEY,
  CHECK_INTERVAL_OPTIONS,
  CHECK_INTERVAL_STORAGE_KEY,
  DEFAULT_CHECK_INTERVAL_HOURS,
  parseAutoCheckPreference,
  parseAutoDownloadPreference,
  parseCheckIntervalHours,
  useUpdateStore,
} from "./updateStore";
export type {
  CheckUpdatesOptions,
  DownloadUpdateOptions,
  InstallUpdateOptions,
  UpdateActions,
  UpdateCheckIntervalHours,
  UpdateInstallPhase,
  UpdateState,
  UpdateStore,
} from "./updateStore";

export {
  INITIAL_CHAT_UNREAD_STATE,
  incomingToastKey,
  isNotifiableAgentMessage,
  isWindowActivelyFocused,
  parseChatThreadKey,
  summarizeIncomingMessageText,
  useChatUnreadStore,
  visibleDesktopChatThreadKeys,
} from "./chatUnreadStore";
export type {
  ChatUnreadActions,
  ChatUnreadState,
  ChatUnreadStore,
  DesktopChatVisibilitySlice,
  IncomingChatNotice,
  ParsedChatThreadKey,
} from "./chatUnreadStore";

export { askBtw, isBtwActive, reduceBtwEvent, useBtwStore } from "./btwStore";
export type { BtwActions, BtwEntry, BtwEntryPhase, BtwState, BtwStore, BtwUpdatedEvent } from "./btwStore";
export { isPredictionEnabled, usePromptPredictionStore, withPredictionChoice } from "./promptPredictionStore";
export type { PromptPrediction, PromptPredictionState } from "./promptPredictionStore";
export { installBtwTabSync, openBtwWorkbenchTab } from "./btwTabSync";

export * from "./selectors";
export * from "./hooks";

export {
  mintPendingAt,
  mintShowsBubble,
  mintTrayStage,
  placementCost,
  sparesFor,
  useArcadeBoard,
  useCoinBalance,
  useCoinStore,
  useMintState,
  useOutings,
  usePurseCoins,
} from "./coinStore";
export type { CoinCollectMoment, TreatMoment } from "./coinStore";
export { CAMPUS_PRESENCE_RENEW_MS, useCampusPresenceHeartbeat } from "./campusPresence";

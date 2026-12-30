import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const server = await createServer({
  root: webRoot,
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "error",
});

try {
  const themeMod = await server.ssrLoadModule("/src/ui/lib/theme.test.ts");
  const themeRes = themeMod.runThemeTests();
  console.log(`PASS theme.test.ts (${themeRes.passed} groups)`);

  const uiStoreMod = await server.ssrLoadModule("/src/stores/uiStore.test.ts");
  console.log(`PASS uiStore.test.ts (${uiStoreMod.runUiStoreTests().passed} groups)`);

  const hoverMod = await server.ssrLoadModule("/src/campus/hoverTiming.test.ts");
  const hoverRes = hoverMod.runHoverTimingTests();
  console.log(`PASS hoverTiming.test.ts (${hoverRes.passed} groups)`);

  const landingMod = await server.ssrLoadModule("/src/campus/dragLanding.test.ts");
  const landingRes = landingMod.runDragLandingTests();
  console.log(`PASS dragLanding.test.ts (${landingRes.passed} groups)`);

  const dragGuardMod = await server.ssrLoadModule("/src/features/drag-guard/handleCharacterDrop.test.ts");
  console.log(`PASS handleCharacterDrop.test.ts (${dragGuardMod.runDragGuardTests().passed} groups)`);

  const turnMod = await server.ssrLoadModule("/src/campus/turnInPlace.test.ts");
  const turnRes = turnMod.runTurnInPlaceTests();
  console.log(`PASS turnInPlace.test.ts (${turnRes.passed} groups)`);

  const cameraMod = await server.ssrLoadModule("/src/campus/CameraController.test.ts");
  const cameraRes = cameraMod.runCameraControllerTests();
  console.log(`PASS CameraController.test.ts (${cameraRes.passed} groups)`);

  const touchMenuMod = await server.ssrLoadModule("/src/hooks/touchMenu.test.ts");
  console.log(`PASS touchMenu.test.ts (${touchMenuMod.runTouchMenuTests().passed} groups)`);

  const clipboardMod = await server.ssrLoadModule("/src/features/shared/clipboard.test.ts");
  console.log(`PASS clipboard.test.ts (${(await clipboardMod.runClipboardTests()).passed} groups)`);

  const keptTextMod = await server.ssrLoadModule("/src/hooks/useKeptText.test.ts");
  console.log(`PASS useKeptText.test.ts (${keptTextMod.runKeptTextTests()} groups)`);

  const depthMod = await server.ssrLoadModule("/src/campus/depthOrdering3d.test.ts");
  const depthRes = depthMod.runDepthOrdering3dTests();
  console.log(`PASS depthOrdering3d.test.ts (${depthRes.passed} groups)`);

  const overlayMod = await server.ssrLoadModule("/src/campus/overlayProjection.test.ts");
  const overlayRes = overlayMod.runOverlayProjectionTests();
  console.log(`PASS overlayProjection.test.ts (${overlayRes.passed} groups)`);

  const rigMod = await server.ssrLoadModule("/src/campus/rigAnimator.test.ts");
  const rigRes = rigMod.runRigAnimatorTests();
  console.log(`PASS rigAnimator.test.ts (${rigRes.passed} groups)`);

  const presetsMod = await server.ssrLoadModule("/src/features/build-mode/roomPresets.test.ts");
  const presetsRes = await presetsMod.runRoomPresetsTests();
  console.log(`PASS roomPresets.test.ts (${presetsRes.passed} groups)`);

  const expandMod = await server.ssrLoadModule("/src/features/build-mode/roomExpand.test.ts");
  const expandRes = await expandMod.runRoomExpansionTests();
  console.log(`PASS roomExpand.test.ts (${expandRes.passed} groups)`);

  const idleMod = await server.ssrLoadModule("/src/campus/idleLife.test.ts");
  const idleRes = idleMod.runIdleLifeTests();
  console.log(`PASS idleLife.test.ts (${idleRes.passed} groups)`);

  const activityMod = await server.ssrLoadModule("/src/features/activity/activityUtils.test.ts");
  const activityRes = await activityMod.runActivityUtilsTests();
  console.log(`PASS activityUtils.test.ts (${activityRes.passed} groups)`);

  const companionOriginMod = await server.ssrLoadModule("/src/services/companionBridge.test.ts");
  console.log(`PASS companionBridge.test.ts (${(await companionOriginMod.runCompanionOriginTests()).passed} origins)`);

  const companionDesktopMod = await server.ssrLoadModule("/src/services/companionDesktop.test.ts");
  console.log(`PASS companionDesktop.test.ts (${companionDesktopMod.runCompanionDesktopTests().passed} groups)`);

  const companionReconnectMod = await server.ssrLoadModule("/src/services/companionReconnect.test.ts");
  console.log(`PASS companionReconnect.test.ts (${(await companionReconnectMod.runCompanionReconnectTests()).passed} groups)`);

  const squadViewMod = await server.ssrLoadModule("/src/features/companion/squadView.test.ts");
  console.log(`PASS squadView.test.ts (${squadViewMod.runSquadViewTests().passed} groups)`);

  const companionSettingsApiMod = await server.ssrLoadModule("/src/services/companionSettingsApi.test.ts");
  console.log(`PASS companionSettingsApi.test.ts (${(await companionSettingsApiMod.runCompanionSettingsApiTests()).passed} groups)`);

  const settingsSyncMod = await server.ssrLoadModule("/src/stores/guild/settingsSync.test.ts");
  console.log(`PASS settingsSync.test.ts (${(await settingsSyncMod.runSettingsSyncTests()).passed} groups)`);

  const minimapMod = await server.ssrLoadModule("/src/features/hud/minimapMath.test.ts");
  const minimapRes = minimapMod.runMinimapMathTests();
  console.log(`PASS minimapMath.test.ts (${minimapRes.passed} groups)`);

  const agentsMod = await server.ssrLoadModule("/src/features/agents/agentManagement.test.ts");
  console.log(`PASS agentManagement.test.ts (${agentsMod.runAgentManagementTests().passed} groups)`);

  const usageMod = await server.ssrLoadModule("/src/features/stats/usageMath.test.ts");
  console.log(`PASS usageMath.test.ts (${usageMod.runUsageMathTests().passed} groups)`);

  const historyMod = await server.ssrLoadModule("/src/features/stats/historyMath.test.ts");
  console.log(`PASS historyMath.test.ts (${(await historyMod.runHistoryMathTests()).passed} groups)`);

  const contextSessionsMod = await server.ssrLoadModule("/src/features/stats/contextSessions.test.ts");
  console.log(`PASS contextSessions.test.ts (${contextSessionsMod.runContextSessionsTests().passed} groups)`);

  const noticeMod = await server.ssrLoadModule("/src/features/notices/noticeDiff.test.ts");
  console.log(`PASS noticeDiff.test.ts (${noticeMod.runNoticeDiffTests().passed} groups)`);

  const noticeEventsMod = await server.ssrLoadModule("/src/services/noticeEvents.test.ts");
  console.log(`PASS noticeEvents.test.ts (${(await noticeEventsMod.runNoticeEventsTests()).passed} groups)`);

  const chainMod = await server.ssrLoadModule("/src/features/chains/chainMath.test.ts");
  console.log(`PASS chainMath.test.ts (${chainMod.runChainMathTests().passed} groups)`);

  const attachmentMod = await server.ssrLoadModule("/src/features/inspector/composer/attachmentModel.test.ts");
  console.log(`PASS attachmentModel.test.ts (${attachmentMod.runAttachmentModelTests().passed} groups)`);

  const questAttachmentsMod = await server.ssrLoadModule("/src/features/whiteboard/questAttachments.test.ts");
  console.log(`PASS questAttachments.test.ts (${questAttachmentsMod.runQuestAttachmentsTests().passed} groups)`);

  const taskListPostMod = await server.ssrLoadModule("/src/features/whiteboard/taskListPost.test.ts");
  console.log(`PASS taskListPost.test.ts (${taskListPostMod.runTaskListPostTests().passed} groups)`);
  const whiteboardNoticesMod = await server.ssrLoadModule("/src/features/whiteboard/whiteboardNotices.test.ts");
  console.log(`PASS whiteboardNotices.test.ts (${whiteboardNoticesMod.runWhiteboardNoticeTests().passed} groups)`);
  const commsFeedHistoryMod = await server.ssrLoadModule("/src/features/whiteboard/commsFeedHistory.test.ts");
  console.log(`PASS commsFeedHistory.test.ts (${commsFeedHistoryMod.runCommsFeedHistoryTests().passed} groups)`);

  const composerMod = await server.ssrLoadModule("/src/features/inspector/composer/composerModel.test.ts");
  console.log(`PASS composerModel.test.ts (${(await composerMod.runComposerModelTests()).passed} groups)`);

  const contextFillMod = await server.ssrLoadModule("/src/features/inspector/composer/contextFillPill.test.tsx");
  console.log(`PASS contextFillPill.test.tsx (${contextFillMod.runContextFillPillTests().passed} groups)`);

  const questionFormMod = await server.ssrLoadModule("/src/features/inspector/approvals/questionForm.test.ts");
  console.log(`PASS questionForm.test.ts (${questionFormMod.runQuestionFormTests().passed} groups)`);

  const draftsMod = await server.ssrLoadModule("/src/features/inspector/composer/drafts.test.ts");
  console.log(`PASS drafts.test.ts (${draftsMod.runDraftsTests().passed} groups)`);

  const editResendMod = await server.ssrLoadModule("/src/features/inspector/composer/editResendMessage.test.ts");
  console.log(`PASS editResendMessage.test.ts (${(await editResendMod.runEditResendMessageTests()).passed} groups)`);

  const resendMod = await server.ssrLoadModule("/src/features/inspector/composer/resendMessage.test.ts");
  console.log(`PASS resendMessage.test.ts (${await resendMod.runResendMessageTests()} groups)`);

  const promptHistoryMod = await server.ssrLoadModule("/src/features/inspector/composer/promptHistory.test.ts");
  console.log(`PASS promptHistory.test.ts (${promptHistoryMod.runPromptHistoryTests()} groups)`);
  const autosizeMod = await server.ssrLoadModule("/src/features/inspector/composer/autosize.test.ts");
  console.log(`PASS autosize.test.ts (${autosizeMod.runAutosizeTests()} groups)`);

  const listEditingMod = await server.ssrLoadModule("/src/features/shared/listEditing.test.ts");
  console.log(`PASS listEditing.test.ts (${listEditingMod.runListEditingTests()} groups)`);

  const largePasteMod = await server.ssrLoadModule("/src/features/inspector/composer/largePaste.test.ts");
  console.log(`PASS largePaste.test.ts (${largePasteMod.runLargePasteTests()} groups)`);

  const diffHunkMod = await server.ssrLoadModule("/src/features/shared/diffHunkModel.test.ts");
  console.log(`PASS diffHunkModel.test.ts (${diffHunkMod.runDiffHunkModelTests().passed} groups)`);

  const diffInlineMod = await server.ssrLoadModule("/src/features/shared/diffInlineModel.test.ts");
  console.log(`PASS diffInlineModel.test.ts (${diffInlineMod.runDiffInlineModelTests().passed} groups)`);

  const toolCommandMod = await server.ssrLoadModule("/src/features/shared/toolCommandParser.test.ts");
  console.log(`PASS toolCommandParser.test.ts (${(await toolCommandMod.runToolCommandParserTests()).passed} groups)`);

  const toolPreviewMod = await server.ssrLoadModule("/src/features/shared/toolPreview.test.ts");
  console.log(`PASS toolPreview.test.ts (${toolPreviewMod.runToolPreviewTests().passed} groups)`);

  const exportConvMod = await server.ssrLoadModule("/src/features/shared/exportConversation.test.ts");
  const exportGroups =
    exportConvMod.runExportConversationTests() + (await exportConvMod.runExportConversationAsyncTests());
  console.log(`PASS exportConversation.test.ts (${exportGroups} groups)`);

  const mentionsMod = await server.ssrLoadModule("/src/services/mentions.test.ts");
  console.log(`PASS mentions.test.ts (${(await mentionsMod.runMentionsTests()).passed} groups)`);

  const workSummaryMod = await server.ssrLoadModule("/src/features/shared/workSummary.test.ts");
  console.log(`PASS workSummary.test.ts (${workSummaryMod.runWorkSummaryTests().passed} groups)`);

  const useNowMod = await server.ssrLoadModule("/src/features/shared/useNow.test.ts");
  console.log(`PASS useNow.test.ts (${useNowMod.runUseNowTests().passed} groups)`);

  const formatMod = await server.ssrLoadModule("/src/features/shared/format.test.ts");
  console.log(`PASS format.test.ts (${formatMod.runFormatTests().passed} groups)`);

  const reviewDraftMod = await server.ssrLoadModule("/src/features/review/reviewDraftStore.test.ts");
  console.log(`PASS reviewDraftStore.test.ts (${reviewDraftMod.runReviewDraftStoreTests().passed} groups)`);

  const commentSelectionMod = await server.ssrLoadModule("/src/features/review/commentSelection.test.ts");
  console.log(`PASS commentSelection.test.ts (${commentSelectionMod.runCommentSelectionTests().passed} groups)`);

  const deliverCommentsMod = await server.ssrLoadModule("/src/features/review/deliverComments.test.ts");
  console.log(`PASS deliverComments.test.ts (${deliverCommentsMod.runDeliverCommentsTests().passed} groups)`);

  for (const [path, suite] of [
    ["/src/features/shared/ChatTimeline.test.ts", "runChatTimelineTests"],
    ["/src/features/shared/quotaResumeNotice.test.tsx", "runQuotaResumeNoticeTests"],
    ["/src/features/review/peerDiffReview.test.ts", "runPeerDiffReviewTests"],
    ["/src/stores/liveTaskList.test.ts", "runLiveTaskListTests"],
    ["/src/stores/btwStore.test.ts", "runBtwStoreTests"],
    ["/src/stores/quotaReads.test.ts", "runQuotaReadsTests"],
    ["/src/stores/quotaResetStore.test.ts", "runQuotaResetStoreTests"],
    ["/src/features/dev-log/devLog.test.ts", "runDevLogTests"],
    ["/src/features/settings/settingsLayout.test.ts", "runSettingsLayoutTests"],
    ["/src/features/inspector/composer/promptPrediction.test.ts", "runPromptPredictionTests"],
    ["/src/features/inspector/btwPanel.test.tsx", "runBtwPanelTests"],
    ["/src/features/inspector/seatAppearance.test.tsx", "runSeatAppearanceTests"],
    ["/src/services/projectPatch.test.ts", "runProjectPatchTests"],
    ["/src/features/build-mode/wallsAndFurniture.test.ts", "runWallsAndFurnitureTests"],
    ["/src/campus/coinEconomy.test.ts", "runCoinEconomyTests"],
    ["/src/campus/buildModeInput.test.ts", "runBuildModeInputTests"],
  ]) {
    const test = await server.ssrLoadModule(path);
    console.log(`PASS ${path.split("/").at(-1)} (${(await test[suite]()).passed} groups)`);
  }

  const imageCanvasMod = await server.ssrLoadModule("/src/features/review/imageAnnotationCanvas.test.ts");
  console.log(`PASS imageAnnotationCanvas.test.ts (${(await imageCanvasMod.runImageAnnotationCanvasTests()).passed} groups)`);

  const reviewViewersMod = await server.ssrLoadModule("/src/features/review/reviewViewers.test.tsx");
  console.log(`PASS reviewViewers.test.tsx (${reviewViewersMod.runReviewViewersTests().passed} groups)`);

  const undoMod = await server.ssrLoadModule("/src/features/inspector/undoModel.test.tsx");
  console.log(`PASS undoModel.test.tsx (${undoMod.runUndoModelTests().passed} groups)`);

  const gitChangesMod = await server.ssrLoadModule("/src/features/inspector/gitChangesModel.test.tsx");
  console.log(`PASS gitChangesModel.test.tsx (${(await gitChangesMod.runGitChangesModelTests()).passed} groups)`);

  const gitCommitsMod = await server.ssrLoadModule("/src/features/inspector/gitCommitsModel.test.tsx");
  console.log(`PASS gitCommitsModel.test.tsx (${(await gitCommitsMod.runGitCommitsModelTests()).passed} groups)`);

  const splitMod = await server.ssrLoadModule("/src/features/inspector/splitLayout.test.tsx");
  console.log(`PASS splitLayout.test.tsx (${splitMod.runSplitLayoutTests().passed} groups)`);

  const coinStoreMod = await server.ssrLoadModule("/src/stores/coinStore.test.ts");
  console.log(`PASS coinStore.test.ts (${coinStoreMod.runCoinStoreTests().passed} groups)`);

  const demoCoinsMod = await server.ssrLoadModule("/src/services/demo/coins.test.ts");
  console.log(`PASS demo coins.test.ts (${demoCoinsMod.runDemoCoinTests().passed} groups)`);
  const demoNoticesMod = await server.ssrLoadModule("/src/services/demo/notices.test.ts");
  console.log(`PASS demo notices.test.ts (${(await demoNoticesMod.runDemoNoticeTests()).passed} groups)`);

  const agentCapMod = await server.ssrLoadModule("/src/services/demo/projectAgentCap.test.ts");
  console.log(`PASS projectAgentCap.test.ts (${agentCapMod.runProjectAgentCapTests().passed} groups)`);

  const planNoteMod = await server.ssrLoadModule("/src/features/inspector/approvals/planNote.test.ts");
  console.log(`PASS planNote.test.ts (${(await planNoteMod.runPlanNoteTests()).passed} groups)`);

  const projectApprovalMod = await server.ssrLoadModule("/src/features/project-showcase/projectApproval.test.ts");
  console.log(`PASS projectApproval.test.ts (${projectApprovalMod.runProjectApprovalTests().passed} groups)`);

  const actionMod = await server.ssrLoadModule("/src/features/actions/actionModel.test.ts");
  console.log(`PASS actionModel.test.ts (${actionMod.runActionModelTests().passed} groups)`);

  const setupMod = await server.ssrLoadModule("/src/features/setup/setupModel.test.ts");
  console.log(`PASS setupModel.test.ts (${setupMod.runSetupTests().passed} groups)`);

  const wizardMod = await server.ssrLoadModule("/src/stores/setupWizardStore.test.ts");
  console.log(`PASS setupWizardStore.test.ts (${(await wizardMod.runSetupWizardTests()).passed} groups)`);

  const restoreMod = await server.ssrLoadModule("/src/features/agents/restoreSeat.test.ts");
  console.log(`PASS restoreSeat.test.ts (${(await restoreMod.runRestoreSeatTests()).passed} groups)`);
  const projectApprovalStoreMod = await server.ssrLoadModule("/src/features/project-showcase/projectApprovalStore.test.ts");
  console.log(`PASS projectApprovalStore.test.ts (${(await projectApprovalStoreMod.runProjectApprovalStoreTests()).passed} groups)`);

  // Last of the store suites: it rolls the daemon epoch over.
  const shownEditsMod = await server.ssrLoadModule("/src/features/build-mode/shownEdits.test.ts");
  console.log(`PASS shownEdits.test.ts (${(await shownEditsMod.runShownEditTests()).passed} groups)`);

  const seatRewindMod = await server.ssrLoadModule("/src/stores/guild/seatRewind.test.ts");
  console.log(`PASS seatRewind.test.ts (${(await seatRewindMod.runSeatRewindTests()).passed} groups)`);

  const quotaSeatMod = await server.ssrLoadModule("/src/stores/quotaForSeat.test.ts");
  console.log(`PASS quotaForSeat.test.ts (${quotaSeatMod.runQuotaForSeatTests().passed} groups)`);

  const chatHistoryMod = await server.ssrLoadModule("/src/services/chatHistory.test.ts");
  console.log(`PASS chatHistory.test.ts (${chatHistoryMod.runChatHistoryTests()} groups)`);

  const ambientMod = await server.ssrLoadModule("/src/services/ambientAudio.test.ts");
  const ambientRes = ambientMod.runAmbientAudioTests();
  console.log(`PASS ambientAudio.test.ts (${ambientRes.passed} groups)`);

  const updaterMod = await server.ssrLoadModule("/src/services/updater.test.tsx");
  const updaterRes = await updaterMod.runUpdaterTests();
  console.log(`PASS updater.test.tsx (${updaterRes.passed} groups)`);

  const paletteMod = await server.ssrLoadModule("/src/features/palette/paletteItems.test.ts");
  const paletteRes = paletteMod.runPaletteItemsTests();
  console.log(`PASS paletteItems.test.ts (${paletteRes.passed} groups)`);

  const pacingMod = await server.ssrLoadModule("/src/campus/framePacing.test.ts");
  const pacingRes = await pacingMod.runFramePacingTests();
  console.log(`PASS framePacing.test.ts (${pacingRes.passed} groups)`);

  const tileMapMod = await server.ssrLoadModule("/src/campus/tileMapLayer.test.ts");
  const tileMapRes = tileMapMod.runTileMapLayerTests();
  console.log(`PASS tileMapLayer.test.ts (${tileMapRes.passed} groups)`);

  const rugResizeMod = await server.ssrLoadModule("/src/campus/rugResize.test.ts");
  const rugResizeRes = rugResizeMod.runRugResizeTests();
  console.log(`PASS rugResize.test.ts (${rugResizeRes.passed} groups)`);

  const personaMod = await server.ssrLoadModule("/src/persona/persona.test.ts");
  const personaRes = await personaMod.runPersonaTests();
  console.log(`PASS persona.test.ts (${personaRes.passed} groups)`);

  const artifactMod = await server.ssrLoadModule("/src/features/shared/artifactPreview.test.tsx");
  const artifactRes = await artifactMod.runArtifactPreviewTests();
  console.log(`PASS artifactPreview.test.tsx (${artifactRes.passed} groups)`);

  const fullscreenMod = await server.ssrLoadModule("/src/features/settings/windowFullscreen.test.ts");
  const fullscreenRes = await fullscreenMod.runWindowFullscreenTests();
  console.log(`PASS windowFullscreen.test.ts (${fullscreenRes.passed} groups)`);

  const drawerBoundsMod = await server.ssrLoadModule("/src/ui/lib/drawerBounds.test.ts");
  const drawerBoundsRes = drawerBoundsMod.runDrawerBoundsTests();
  console.log(`PASS drawerBounds.test.ts (${drawerBoundsRes.passed} groups)`);

  const workbenchLayoutMod = await server.ssrLoadModule("/src/features/workbench/workbenchLayout.test.ts");
  const workbenchLayoutRes = workbenchLayoutMod.runWorkbenchLayoutTests();
  console.log(`PASS workbenchLayout.test.ts (${workbenchLayoutRes.passed} groups)`);

  const workbenchReducerMod = await server.ssrLoadModule("/src/features/workbench/workbenchReducer.test.ts");
  const workbenchReducerRes = workbenchReducerMod.runWorkbenchReducerTests();
  console.log(`PASS workbenchReducer.test.ts (${workbenchReducerRes.passed} groups)`);

  const workbenchShellMod = await server.ssrLoadModule("/src/features/workbench/workbenchShell.test.tsx");
  const workbenchShellRes = workbenchShellMod.runWorkbenchShellTests();
  console.log(`PASS workbenchShell.test.tsx (${workbenchShellRes.passed} groups)`);

  const workbenchScrollMod = await server.ssrLoadModule("/src/features/workbench/workbenchScroll.test.ts");
  const workbenchScrollRes = workbenchScrollMod.runWorkbenchScrollTests();
  console.log(`PASS workbenchScroll.test.ts (${workbenchScrollRes.passed} groups)`);

  const chatUnreadMod = await server.ssrLoadModule("/src/stores/chatUnreadStore.test.ts");
  const chatUnreadRes = chatUnreadMod.runChatUnreadStoreTests();
  console.log(`PASS chatUnreadStore.test.ts (${chatUnreadRes.passed} groups)`);

  const markdownParserMod = await server.ssrLoadModule("/src/features/shared/markdownParser.test.ts");
  const markdownParserRes = markdownParserMod.runMarkdownParserTests();
  console.log(`PASS markdownParser.test.ts (${markdownParserRes.passed} groups)`);

  const rowWindowMod = await server.ssrLoadModule("/src/features/shared/rowWindow.test.ts");
  console.log(`PASS rowWindow.test.ts (${rowWindowMod.runRowWindowTests().passed} groups)`);

  const highlightCodeMod = await server.ssrLoadModule("/src/features/shared/highlightCode.test.ts");
  const highlightCodeRes = highlightCodeMod.runHighlightCodeTests();
  console.log(`PASS highlightCode.test.ts (${highlightCodeRes.passed} groups)`);

  const workspacePathCacheMod = await server.ssrLoadModule("/src/features/shared/workspacePathCache.test.ts");
  const workspacePathCacheRes = await workspacePathCacheMod.runWorkspacePathCacheTests();
  console.log(`PASS workspacePathCache.test.ts (${workspacePathCacheRes.passed} groups)`);

  const openRichTargetMod = await server.ssrLoadModule("/src/features/workbench/openRichTarget.test.ts");
  const openRichTargetRes = await openRichTargetMod.runOpenRichTargetTests();
  console.log(`PASS openRichTarget.test.ts (${openRichTargetRes.passed} groups)`);

  const documentPreviewMod = await server.ssrLoadModule("/src/features/shared/documentPreview.test.ts");
  console.log(`PASS documentPreview.test.ts (${(await documentPreviewMod.runDocumentPreviewTests()).passed} groups)`);

  const richMenuMod = await server.ssrLoadModule("/src/features/shared/richMenu.test.ts");
  console.log(`PASS richMenu.test.ts (${richMenuMod.runRichMenuTests().passed} groups)`);

  const richOutputMod = await server.ssrLoadModule("/src/features/shared/richOutput.test.tsx");
  const richOutputRes = await richOutputMod.runRichOutputTests();
  console.log(`PASS richOutput.test.tsx (${richOutputRes.passed} groups)`);

  const viewerChromeMod = await server.ssrLoadModule("/src/features/shared/viewerChrome.test.tsx");
  console.log(`PASS viewerChrome.test.tsx (${viewerChromeMod.runViewerChromeTests().passed} groups)`);

  const seatControlsMod = await server.ssrLoadModule("/src/features/inspector/useSeatControls.test.ts");
  console.log(`PASS useSeatControls.test.ts (${seatControlsMod.runSeatControlsTests().passed} groups)`);

  const seatActionsMod = await server.ssrLoadModule("/src/stores/guild/seatActions.test.ts");
  console.log(`PASS seatActions.test.ts (${(await seatActionsMod.runSeatActionsTests()).passed} groups)`);

  const imageZoomMod = await server.ssrLoadModule("/src/features/shared/imageZoomMath.test.ts");
  console.log(`PASS imageZoomMath.test.ts (${imageZoomMod.runImageZoomMathTests().passed} groups)`);

  const imageAnnotGestureMod = await server.ssrLoadModule("/src/features/review/imageAnnotationGesture.test.ts");
  console.log(`PASS imageAnnotationGesture.test.ts (${imageAnnotGestureMod.runImageAnnotationGestureTests().passed} groups)`);

  const { en, zhCN } = await server.ssrLoadModule("/src/i18n/index.ts");
  const cronMod = await server.ssrLoadModule("/src/features/auto-wake/cron.test.ts");
  console.log(`PASS cron.test.ts (${cronMod.runCronTests().passed} groups)`);
  const autoWakeModelMod = await server.ssrLoadModule("/src/features/auto-wake/autoWakeModel.test.ts");
  console.log(`PASS autoWakeModel.test.ts (${autoWakeModelMod.runAutoWakeModelTests().passed} groups)`);
  const demoAutoWakeMod = await server.ssrLoadModule("/src/services/demo/autoWake.test.ts");
  console.log(`PASS demo autoWake.test.ts (${demoAutoWakeMod.runDemoAutoWakeTests().passed} groups)`);
  const autoWakeCardMod = await server.ssrLoadModule("/src/features/auto-wake/SeatAutoWakeCard.test.tsx");
  console.log(`PASS SeatAutoWakeCard.test.tsx (${autoWakeCardMod.runSeatAutoWakeCardTests().passed} groups)`);
  const enKeys = Object.keys(en);
  const zhKeys = Object.keys(zhCN);
  if (enKeys.length !== zhKeys.length) {
    throw new Error(`i18n key count mismatch: en=${enKeys.length} zhCN=${zhKeys.length}`);
  }
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
  for (const key of enKeys) {
    if (!(key in zhCN)) throw new Error(`Missing zhCN key: ${key}`);
    if (placeholders(en[key]) !== placeholders(zhCN[key])) {
      throw new Error(`Placeholder mismatch for ${key}: en=${placeholders(en[key])} zhCN=${placeholders(zhCN[key])}`);
    }
  }
  console.log(`PASS i18n parity (${enKeys.length}/${zhKeys.length} keys & placeholders)`);

  // `Token` is never translated in Chinese copy, and always keeps its capitalised English spelling.
  const bannedTokenWords = /令牌|词元|代币/;
  for (const [key, text] of Object.entries(zhCN)) {
    if (bannedTokenWords.test(text)) throw new Error(`zh-CN ${key} translates "Token": ${text}`);
    if (/\btok(?:ens?)?\b/.test(text.replace(/\{\w+\}/g, ""))) throw new Error(`zh-CN ${key} must spell it "Token": ${text}`);
  }
  let scanned = 0;
  for (const entry of readdirSync(path.join(webRoot, "src"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:ts|tsx|json)$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    scanned += 1;
    if (bannedTokenWords.test(readFileSync(file, "utf8"))) throw new Error(`${path.relative(webRoot, file)} translates "Token" in Chinese copy`);
  }
  console.log(`PASS zh-CN Token wording (${zhKeys.length} strings, ${scanned} source files)`);
} finally {
  await server.close();
}

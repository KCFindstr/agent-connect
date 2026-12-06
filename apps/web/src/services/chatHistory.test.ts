import { isFileDiff, isRewindPoints, isRewindResult, isTurnChangeSets, isWorkingTreeChanges, isWorkingTreeFileDiff } from "./reviewGuards";
import { isActionRun, isActionRunPage, isProjectAction, isProjectActionList } from "./wireGuards";
import { isPickedPromptFiles, isPromptAttachment, isAdmissionAck, isQueuedPromptList, isSearchProjectFilesResult, isSteerQueuedPromptResult } from "./wireGuards";
import type { ChatWireEntry, CompanionProjectSummary, PromptAttachment } from "@acr/shared-types";

import { remoteApprovalModeBlock } from "./approvalModePolicy";
import { isSearchPage, isChatHistoryAround } from "./historyGuards";
import { humanMessage } from "./chatFactory";
import { mergeThreads, upsertThreadEntry } from "../stores/guild/support";
import { chatEntryForUi, chatEntryKey, createChatProjection } from "./chatHistory";
import { mergeCompanionProject, toCompanionPod } from "./companionSnapshot";
import { dispatchDaemonEvent } from "./daemonEvents";
import { ClientEventEmitter } from "./emitter";
import { createDemoChains } from "./demo/chains";
import { assertValidProjectPatch, hasProjectChanges, isWakeDebounceSeconds } from "./projectPatch";
import { isCausalChainPage, isManagedProjectPod, isStoppedChains, isWhiteboardPostResult, normalizeProjectPod } from "./wireGuards";
import { createDemoHistory } from "./demo/history";
import { acceptDemoProjectSettingsChange, setDemoProjectTrust } from "./demo/podEdits";
import { rejectionMessage, DaemonClientError } from "./errors";
import { toFullPayloadView } from "./demo/seedApprovals";
import { createDemoSandboxClient } from "./demoSandbox";
import { createDemoWorld } from "./demo/world";
import {
  isActivityPage, isApprovalHistoryPage, isDiagnostics, isProviderUsage, isQuotaHistoryPage,
  isSeatBriefing, isTurnPage, isTurnStats, isTurnTranscript, isUsagePage,
} from "./historyGuards";
import { isApprovalFullPayloadView, isApprovalModeOutcome, isCompanionProjectApprovalModeOutcome, isCompanionSnapshot, isDesktopApprovalPayload, isProjectApprovalModeOutcome } from "./wireGuards";
import { cloneValidActivityEntryList, isWhiteboardSnapshot, cloneValidChatEntry, cloneValidChatHistory, cloneValidCompanionWsFrame, cloneValidDaemonEvent, isCompanionHarnessHealthList, isHarnessHealthList, isProjectTrustInspection, isProjectWorktreeList, isRemoveWorktreeOutcome, isRepositoryInspection, isSetupState, isSeatPresetList } from "./wireGuards";

function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

export function runChatHistoryTests(): number {
  const threadKey = "seat-1";
  const time = "2026-12-02T00:00:00Z";
  const user: ChatWireEntry = {
    kind: "user", id: "user-id", seq: 1, seatId: threadKey, projectId: "pod-1",
    threadKey, turnId: "turn-1", createdAt: time, updatedAt: time,
    turnStatus: "completed", truncated: false, text: "Prompt", clientRequestId: "crq-1",
  };
  const assistant: ChatWireEntry = {
    ...user, kind: "assistant", id: "agent-id", seq: 2, authorLabel: "Agent",
    text: "Hello", truncated: true,
  };
  const event = { kind: "chat_upsert" as const, daemonEpoch: 2, threadKey, entries: [user, assistant] };
  check(cloneValidDaemonEvent(event), "valid chat event");
  check(cloneValidCompanionWsFrame({ kind: "daemon_event", event }), "valid WS event");
  check(cloneValidChatHistory({ daemonEpoch: 2, threads: [{ threadKey, entries: [user, assistant], nextCursor: 1 }] }), "valid history cursor");

  for (const invalid of [
    { ...assistant, text: 42 },
    { ...assistant, seq: -1 },
    { ...assistant, turnStatus: "unknown" },
    { ...assistant, createdAt: "2026-02-30T00:00:00Z" },
    { ...assistant, threadKey: "__proto__" },
    { ...assistant, get text() { throw new Error("guard invoked a getter"); } },
    { ...assistant, text: "x".repeat(32_769) },
  ]) {
    check(cloneValidChatEntry(invalid) === null, "malformed chat entry accepted");
  }
  check(cloneValidDaemonEvent({ ...event, threadKey: "seat-2" }) === null, "mismatched thread");
  check(cloneValidChatHistory({ daemonEpoch: 2, threads: [{ threadKey, entries: [assistant, user], nextCursor: null }] }) === null, "unsorted page");
  check(cloneValidChatHistory({ daemonEpoch: 2, threads: [{ threadKey, entries: [user], nextCursor: 7 }] }) === null, "invalid cursor");

  const projection = createChatProjection();
  projection.rememberCommand("crq-1");
  const emitter = new ClientEventEmitter();
  const seen: string[] = [];
  emitter.subscribe((value) => {
    if (value.kind === "chat_upsert" && value.entry.kind === "message") seen.push(value.entry.text);
  });
  const sinks = {
    shouldShowChat: projection.shouldPublish,
    refreshSnapshot: () => undefined,
    refreshWhiteboard: () => undefined,
    refreshLedgers: () => undefined,
  };
  dispatchDaemonEvent(event, emitter, sinks);
  dispatchDaemonEvent(event, emitter, sinks);
  check(seen.length === 1 && seen[0]?.includes("Response truncated"), "optimistic echo or duplicate event");
  const history = projection.project({ daemonEpoch: 2, threads: [{ threadKey, entries: [user, assistant], nextCursor: null }] });
  check(history[threadKey]?.length === 1, "optimistic prompt repeated in history");

  const attachment: PromptAttachment = { attachmentId: "attachment-1", name: "notes.txt", mime: "text/plain", kind: "text",
    sizeBytes: 4, width: null, height: null, available: true, createdAt: time };
  const optimistic = { ...humanMessage("Prompt", "sending"), clientRequestId: "crq-1", attachments: [attachment] };
  const local = upsertThreadEntry({}, threadKey, optimistic);
  const settled = chatEntryForUi({ ...user, attachments: [attachment] });
  const reconciled = upsertThreadEntry(local, threadKey, settled);
  check(local[threadKey]?.[0]?.attachments?.[0] === attachment, "the optimistic prompt carries the sent file immediately");
  check(reconciled[threadKey]?.length === 1 && reconciled[threadKey]?.[0]?.id === user.id && reconciled[threadKey]?.[0]?.attachments?.[0] === attachment, "the daemon replaces the local prompt with its file intact");
  check(chatEntryKey(optimistic) === chatEntryKey(settled), "the timeline keeps the same mounted card across settlement");
  check(upsertThreadEntry(reconciled, threadKey, { ...optimistic, delivery: "queued" })[threadKey]?.[0]?.id === user.id, "an admission ack cannot replace an already settled prompt");
  check(mergeThreads({ [threadKey]: [settled] }, local)[threadKey]?.length === 1, "history hydration also reconciles the prompt");
  check(createChatProjection().shouldPublish(user), "prompt echoes are delivered for reconciliation");

  const settings = { harness: "codex", family: "gpt", modelId: "vendor/model", effort: null,
    approvalMode: "manual", autonomyMode: "work_focused" };
  const preset = { id: "preset-1", name: "Preset", builtIn: false, settings };
  check(isSeatPresetList([preset]), "valid preset response");
  check(!isSeatPresetList([preset, { ...preset, settings: { ...settings, harness: "other" } }]), "invalid preset harness");
  const inspection = { projectId: "pod-1", settingsHash: "acr-be4:" + "c".repeat(64), untrustedLaunchLimits: [],
    entries: [{ harness: "claude_code", kind: "mcp_servers", name: "fixture", relativePath: ".mcp.json" }] };
  check(isProjectTrustInspection(inspection), "valid trust review");
  check(!isProjectTrustInspection({ ...inspection, entries: [{ ...inspection.entries[0], relativePath: "../.mcp.json" }] }), "trust path traversal");
  check(!isProjectTrustInspection({ ...inspection, settingsHash: "unfenced" }), "unknown trust hash format");
  const health = { harness: "codex", displayName: "Codex", state: "untested_version", version: "0.168.0",
    testedVersion: "0.167.0-alpha.3.2", minimumVersion: "0.167.0-alpha.3.2", displayPath: "~/bin/codex",
    auth: "signed_in", accountLabel: "ChatGPT Pro", quota: [], reasonCode: null, checkedAt: time,
    models: [{ id: "model", label: "Default model", isDefault: true, efforts: ["low"], defaultEffort: "low", description: null, inputs: ["text"] }] };
  check(isHarnessHealthList([health]), "valid desktop harness health");
  check(!isHarnessHealthList([{ ...health, accountLabel: "you@example.invalid" }]), "account identifiers rejected");
  check(!isHarnessHealthList([{ ...health, version: "x".repeat(65) }]), "version bound");
  check(!isHarnessHealthList([{ ...health, quota: [{ label: "bad", usedPercent: 101, windowMinutes: null, resetsAt: null }] }]), "quota bound");
  check(!cloneValidDaemonEvent({ kind: "harness_health_updated", daemonEpoch: 0, health: [health] }), "health epoch is positive");
  check(cloneValidDaemonEvent({ kind: "harness_health_updated", daemonEpoch: 2, health: [health] }), "valid health event");
  const { displayPath: _path, quota: _quota, ...publicHealth } = health;
  check(isCompanionHarnessHealthList([publicHealth]) && !isCompanionHarnessHealthList([health]), "remote health excludes local data");
  check(isSetupState({ completedAt: time, lastStep: "review_trust" }) && !isSetupState({ completedAt: null, lastStep: "../bad" }), "setup state validation");
  check(isRepositoryInspection({ isGit: true, branch: "main", dirty: false, remoteHost: "github.com", displayName: "fixture" }), "repository inspection validation");
  check(isRepositoryInspection({ isGit: true, branch: "main", dirty: null, remoteHost: null, displayName: "fixture" }), "repository inspection with an unknown status");
  check(!isRepositoryInspection({ isGit: true, branch: "main", remoteHost: null, displayName: "fixture" }), "repository inspection without a status is refused");
  const worktree = { worktreeId: "wt-1", projectId: "p", seatId: "s", seatName: null, branch: "acr/1a2b3c4d",
    displayPath: "C:/data/worktrees/x", headOid: "a".repeat(40), dirty: null, contentsToken: null, unmergedCommits: null, inUse: false,
    missing: false, createdAt: "2026-12-03T00:00:00Z" };
  check(isProjectWorktreeList([worktree]), "worktree list validation");
  check(isProjectWorktreeList([{ ...worktree, contentsToken: "opaque" }]), "worktree contents token is accepted");
  check(!isProjectWorktreeList([{ ...worktree, contentsToken: undefined }]), "worktree contents token is required");
  check(!isProjectWorktreeList([{ ...worktree, contentsToken: 42 }]), "worktree contents token must be a string or null");
  check(!isProjectWorktreeList([{ ...worktree, headOid: "main" }]), "a worktree head must be a commit id");
  check(!isProjectWorktreeList([{ ...worktree, unmergedCommits: -1 }]), "a worktree commit count cannot be negative");
  check(isRemoveWorktreeOutcome({ worktreeId: "wt-1", branch: "acr/1", branchKept: true }), "worktree removal validation");
  check(cloneValidDaemonEvent({ kind: "harness_launch_rejected", daemonEpoch: 2, seatId: threadKey,
    rejection: { code: "UNSUPPORTED_MODEL", message: "Antigravity rejected the saved model." } }), "valid model rejection event");
  check(isSeatPresetList([{ ...preset, settings: { ...settings, modelId: "" } }]), "CLI default model accepted");
  const interruption = { kind: "turn_policy_interrupted", daemonEpoch: 2, seatId: threadKey, connectionId: "conn-1", reason: "workspace_untrusted" };
  check(cloneValidDaemonEvent(interruption), "trust interruption is accepted");
  check(!cloneValidDaemonEvent({ ...interruption, daemonEpoch: 0 }), "interruption requires a valid daemon epoch");
  check(!cloneValidDaemonEvent({ ...interruption, reason: "unknown" }), "interruption rejects undeclared reasons");
  check(cloneValidDaemonEvent({ kind: "harness_launch_rejected", daemonEpoch: 2, seatId: threadKey,
    rejection: { code: "CODEX_PROJECT_CONFIG_ACTIVE", message: "Codex project configuration isolation could not be verified" } }), "valid Codex isolation refusal");
  check(["now", "next_turn", "turn_interrupted"].every((appliesFrom) => isApprovalModeOutcome({ appliesFrom })), "all mode outcomes validate");
  check(!isApprovalModeOutcome({ appliesFrom: "later" }) && !isApprovalModeOutcome({}), "unknown mode outcomes reject");
  const file = { attachmentId: "file-id", name: "same.png", mime: "image/png", kind: "image",
    sizeBytes: 24, width: 10, height: 20, createdAt: time, available: true };
  check(isPromptAttachment(file), "valid attachment metadata");
  const picked = { attachments: [file], mentions: [{ path: "src/main.ts" }], refused: [{ name: "outside", reason: "folder" }] };
  check(isPickedPromptFiles(picked), "native selection accepts copies, mentions and refused folders");
  check(!isPickedPromptFiles({ ...picked, mentions: [{ path: "../outside" }] }), "native selection rejects traversal");
  check(!isPickedPromptFiles({ ...picked, mentions: Array(19).fill({ path: "src" }) }), "native selection caps combined results at 20");
  check(!isPickedPromptFiles({ ...picked, refused: [{ name: "src/outside", reason: "folder" }] }), "native selection refuses path-bearing names");
  check(!isPickedPromptFiles({ ...picked, refused: [{ name: "outside", reason: "other" }] }), "native selection restricts refusal reasons");
  check(!isPromptAttachment({ ...file, name: "../unsafe.png" }), "path-bearing attachment name refused");
  check(!isPromptAttachment({ ...file, mime: "image/svg+xml" }), "SVG cannot be an inline image");
  check(!isPromptAttachment({ ...file, sizeBytes: 26 * 1024 * 1024 }), "oversized attachment response refused");
  check(isChatHistoryAround({ entries: [{ ...user, attachments: [file] }, assistant] }),
    "chat around accepts fenced ordered entries and stored attachment metadata");
  check(!isChatHistoryAround({ entries: [assistant, user] }), "chat around rejects descending entries");
  const hit = { id: "user-id", kind: "chat", projectId: "pod-1", seatId: threadKey,
    title: "Agent", snippet: "🐈 中文", ranges: [[3, 5]], at: time, threadKey, entryId: "user-id", turnId: "turn-1" };
  check(isSearchPage({ items: [hit], nextCursor: null, incomplete: true }), "valid UTF-16 search ranges");
  check(!isSearchPage({ items: [{ ...hit, ranges: [[3, 6]] }], nextCursor: null }), "out-of-bounds range refused");
  check(!isSearchPage({ items: [hit], nextCursor: null, incomplete: "true" }), "incomplete must be boolean");
  return 13 + checkPromptQueueWire(time, threadKey) + checkHistoryWire() + checkApprovalAndNoticeWire() + checkProjectEffectsWire(health) + checkProjectActionWire(time) + checkReviewWire(time, threadKey) + checkProjectApprovalModeWire(time);

}

function checkHistoryWire(): number {
  const world = createDemoWorld("en");
  const demo = createDemoHistory(world);
  const range = { from: "2000-01-01T00:00:00Z", to: "2099-01-01T00:00:00Z" };
  const query = { ...range, bucket: "day" as const, utcOffsetMinutes: 0, groupBy: ["harness" as const] };
  const usage = demo.queryUsage({ ...query, limit: 200 });
  check(isUsagePage(usage) && usage.items.length > 80, "usage chart has a month of dated data");
  check(usage.items.every((row) => row.keys.harness === "claude_code"
    ? row.costUsd !== null && row.unpricedTurns === 0
    : row.costUsd === null && row.unpricedTurns === row.turns), "demo prices come only from Claude");
  const first = demo.queryUsage({ ...query, limit: 1 });
  check(first.nextCursor !== null, "usage cursor present");
  const second = demo.queryUsage({ ...query, limit: 1, cursor: first.nextCursor });
  check(JSON.stringify(first.items) !== JSON.stringify(second.items), "usage pages advance");
  check(!isUsagePage({ ...usage, items: [{ ...usage.items[0], keys: { accountEmail: "private@example.invalid" } }] }), "unknown usage dimension rejected");

  const turns = demo.listTurns({ limit: 2 });
  check(isTurnPage(turns) && turns.items.length === 2 && isTurnStats(demo.turnStats({})), "turns and stats validate");
  const approvals = demo.listApprovalHistory({ limit: 200 });
  check(isApprovalHistoryPage(approvals), "approval history validates");
  const decided = approvals.items.find((row) => row.decisionState === "decided");
  check(decided, "decided demo history");
  const record = demo.decidedApproval(decided.approvalId);
  check(record, "decided approval payload retained");
  const approval = toFullPayloadView(record, "");
  check(isDesktopApprovalPayload({ ...approval, expiresAt: null }), "approval payload accepts no deadline");
  check(!isDesktopApprovalPayload({ ...approval, expiresAt: "" }), "approval payload rejects an invalid deadline");
  check(isDesktopApprovalPayload(approval) && !isApprovalFullPayloadView(approval), "empty challenge is desktop only");
  check(isActivityPage(demo.listActivityPage({ text: "%" })), "activity page validates");
  check(demo.listActivityPage({ text: "%" }).items.length === 0, "literal percent does not match everything");
  const quota = world.ledgers.accountQuotas[0];
  check(quota, "quota fixture");
  const history = demo.listQuotaHistory({ ...range, provider: quota.provider, accountId: quota.accountId, bucket: quota.limitBucket });
  check(isQuotaHistoryPage(history) && history.items.length === 30, "quota history spans a month");
  check(isProviderUsage(demo.readProviderUsage("codex")) && isProviderUsage(demo.readProviderUsage("claude_code")) &&
    isProviderUsage(demo.readProviderUsage("acp")), "provider usage validates for all three harnesses");

  const turn = turns.items[0];
  check(turn, "turn fixture");
  const transcript = demo.readTurnTranscript({ opId: turn.opId });
  check(isTurnTranscript(transcript) && transcript.source === "app", "app transcript verifies");
  check(!isTurnTranscript({ ...transcript, items: [{ kind: "agent_message", text: "😀".repeat(16_385) }] }), "UTF-8 transcript field bound");
  check(isSeatBriefing(demo.getSeatBriefing(turn.seatId)), "briefing validates");
  check(isDiagnostics(demo.getDiagnostics()), "diagnostics validate");
  const chainEvents = new ClientEventEmitter();
  const stopped: string[] = [];
  chainEvents.subscribe((event) => {
    if (event.kind === "causal_chain_updated") stopped.push(event.chain.rootId);
  });
  const chains = createDemoChains(world, chainEvents);
  const chainPage = chains.list({ activeOnly: false, limit: 1 });
  check(isCausalChainPage(chainPage) && chainPage.items.length === 1 && chainPage.nextCursor !== null, "paged demo chains");
  const running = chainPage.items[0];
  check(running?.queue[0]?.reason === "rate", "demo queue has a rate wait");
  check(cloneValidDaemonEvent({ kind: "causal_chain_updated", daemonEpoch: 1, chain: running }), "chain update validates");
  check(!cloneValidDaemonEvent({ kind: "causal_chain_updated", daemonEpoch: 0, chain: running }), "chain update requires a boot epoch");
  check(!isCausalChainPage({ ...chainPage, items: [{ ...running, queue: [{ ...running.queue[0], items: 501 }] }] }), "chain queue count is bounded");
  check(chains.list({ activeOnly: false, cursor: chainPage.nextCursor }).items[0]?.state === "finished", "chain page advances");
  check(chains.stopOne(running.rootId).state === "stopped" && stopped[0] === running.rootId, "stopping a chain publishes a change");
  check(isStoppedChains(chains.stopAll(null)) && chains.list({ activeOnly: true }).items.length === 0, "stopped chains leave the active page");

  const project = world.snapshot.projects[0];
  check(project, "demo project fixture");
  const defaults = normalizeProjectPod(project);
  check(defaults.agentWakes && defaults.agentTurnsPerMinute === 10, "project wake defaults");
  const patch = { projectId: project.id, agentWakes: false, agentTurnsPerMinute: null };
  check(hasProjectChanges(patch), "wake rules are project changes");
  assertValidProjectPatch(patch);
  check(isWakeDebounceSeconds(0) && isWakeDebounceSeconds(120) && !isWakeDebounceSeconds(121), "debounce accepts the full range");
  const shared = { projectId: project.id, noWorktrees: true };
  check(hasProjectChanges(shared), "no worktrees is a project change");
  assertValidProjectPatch(shared);
  check(normalizeProjectPod({ ...project, noWorktrees: true }).noWorktrees === true, "a pod keeps no worktrees");
  check(!isManagedProjectPod({ ...project, noWorktrees: "yes" }), "a malformed no worktrees value is rejected");
  return 8;
}


function checkProjectEffectsWire(health: object): number {
  const manual = { asksFor: ["edit", "command"], sandbox: "workspace", network: false, reviewer: "user" };
  const effects = { manual, auto_workspace: manual, smart: { ...manual, reviewer: "cli" }, full_control: { ...manual, asksFor: [] } };
  const cli = { ...health, approvalModeEffects: effects, projectFilesIsolated: true, windowsSandbox: "missing" };
  check(isHarnessHealthList([cli]), "the CLI reports approval effects and Windows sandbox readiness");
  check(!isHarnessHealthList([{ ...cli, windowsSandbox: "unrecognized" }]), "invalid sandbox readiness is rejected");
  check(!isHarnessHealthList([{ ...cli, projectFilesIsolated: "true" }]), "invalid isolation data is rejected");
  check(!isHarnessHealthList([{ ...cli, approvalModeEffects: { ...effects, manual: { ...manual, asksFor: ["invalid"] } } }]), "invalid approval categories are rejected");
  check(!isHarnessHealthList([{ ...cli, approvalModeEffects: { ...effects, smart: { ...effects.smart, reviewer: "external" } } }]), "invalid reviewer is rejected");
  const message = rejectionMessage({ code: "WORKSPACE_UNREADABLE", message: "Raw daemon rejection" });
  check(message.includes("Trust is still in place") && message.includes("send again"), "unreadable workspace error explains trust and retry");
  return 2;
}

function checkApprovalAndNoticeWire(): number {
  const modes = ["manual", "auto_workspace", "smart", "full_control"] as const;
  for (const [fromRank, from] of modes.entries()) {
    for (const [toRank, to] of modes.entries()) {
      check(remoteApprovalModeBlock(from, to) === (toRank > fromRank ? "desktop_only" : null), "remote mode changes only keep or lower the rank");
    }
  }

  const notice = {
    kind: "seat_notice", daemonEpoch: 2, seatId: "seat-1", projectId: "pod-1",
    code: "project_settings_changed", details: { files: [".claude/settings.json", ".mcp.json"] },
  };
  const parsed = cloneValidDaemonEvent(notice);
  check(parsed?.kind === "seat_notice" && parsed.code === "project_settings_changed", "seat notice validates");
  const legacy = cloneValidDaemonEvent({ ...notice, code: "codex_project_settings_changed" });
  check(legacy?.kind === "seat_notice" && legacy.code === "project_settings_changed", "legacy seat notice is normalized");
  const activity = cloneValidDaemonEvent({
    kind: "activity_logged", daemonEpoch: 2,
    entry: {
      id: "entry-1", kind: "seat_notice", projectId: "pod-1", seatId: "seat-1",
      createdAt: "2026-12-04T00:00:00Z", title: "codex_project_settings_changed", detail: null,
    },
  });
  check(activity?.kind === "activity_logged" && activity.entry.title === "project_settings_changed", "durable notice title is normalized");
  const pageWithNotice = { items: [activity.entry], nextCursor: "next" };
  check(isActivityPage(pageWithNotice) && cloneValidActivityEntryList(pageWithNotice.items)?.[0]?.kind === "seat_notice",
    "activity pages and recent lists keep seat notices");
  check(!isActivityPage({ ...pageWithNotice, items: [{ ...activity.entry, title: "unknown" }] }), "unknown activity notice codes fail the guard");
  const emitter = new ClientEventEmitter();
  const seen: string[] = [];
  emitter.subscribe((event) => { if (event.kind === "activity_logged") seen.push(event.entry.kind); });
  dispatchDaemonEvent(activity, emitter, { refreshSnapshot: () => undefined, refreshWhiteboard: () => undefined, refreshLedgers: () => undefined });
  check(seen.join() === "seat_notice", "live Activity forwards the durable notice");
  check(!cloneValidDaemonEvent({ ...notice, details: { files: ["/outside"] } }), "notice files are relative");
  check(!cloneValidDaemonEvent({ ...notice, daemonEpoch: 0 }), "seat notice requires a daemon epoch");
  check(!cloneValidDaemonEvent({ ...notice, code: "unknown" }), "seat notice code is bounded");
  check(!cloneValidDaemonEvent({ ...notice, details: { files: [42] } }), "seat notice details require strings");

  const post = {
    postId: "post-1", seq: 1, projectId: "pod-1", channel: "guild", authorLabel: "User",
    contentMd: "Check the command", mentionSeatIds: ["seat-1"], createdAt: "2026-12-04T00:00:00Z",
  };
  check(isWhiteboardPostResult({ ...post, undelivered: ["seat-1"] }), "whiteboard result includes undelivered seats");
  check(!isWhiteboardPostResult({ ...post, undelivered: [42] }), "whiteboard result rejects malformed undelivered IDs");

  const world = createDemoWorld();
  const boundProject = world.snapshot.projects.find((project) => project.repoPath !== null);
  check(boundProject, "demo includes a bound project");
  const board = world.whiteboards[boundProject.id];
  check(isWhiteboardSnapshot(board) && !isWhiteboardSnapshot({ ...board, guildPosts: [{ ...post, undelivered: [42] }] }), "whiteboard snapshots validate delivery metadata");
  const trusted = setDemoProjectTrust(world, boundProject.id, true);
  const currentHash = "a".repeat(64);
  world.snapshot.projects = world.snapshot.projects.map((project) => project.id === trusted.id
    ? { ...trusted, projectSettings: { state: "changed", files: [".mcp.json"], currentHash } }
    : project);
  const changed = world.snapshot.projects.find((project) => project.id === trusted.id);
  check(isManagedProjectPod(changed), "managed project accepts the combined fingerprint");
  check(!isManagedProjectPod({ ...changed, projectSettings: { state: "changed", currentHash, files: ["../.mcp.json"] } }),
    "managed project rejects an escaping settings path");
  try {
    acceptDemoProjectSettingsChange(world, trusted.id, "b".repeat(64));
    throw new Error("stale demo settings hash was accepted");
  } catch (error) {
    check(error instanceof DaemonClientError && error.code === "STALE_TRUST_HASH", "demo rejects stale acceptance");
  }
  const accepted = acceptDemoProjectSettingsChange(world, trusted.id, currentHash);
  check(accepted.projectSettings?.state === "accepted" && accepted.projectSettings.currentHash === currentHash,
    "demo accepts the reviewed settings hash");

  const demo = createDemoHistory(world);
  const page = demo.listApprovalHistory({ limit: 200 });
  const decided = page.items.find((row) => row.reviewedByCli === true);
  check(decided && decided.decidedBy === null, "demo includes a CLI-reviewed approval");
  const claude = world.snapshot.seats.find((seat) => seat.harness === "claude_code");
  check(claude, "demo has a Claude agent");
  const briefing = demo.getSeatBriefing(claude.seatId);
  check(briefing.nextLaunch.userClaudeMcpServers.length === 2 && isSeatBriefing(briefing), "demo briefing includes two Claude MCP servers");
  check(!isSeatBriefing({ ...briefing, nextLaunch: { ...briefing.nextLaunch, userClaudeMcpServers: [42] } }), "malformed Claude MCP names are rejected");
  check(isApprovalHistoryPage({ ...page, items: [{ ...decided, decidedBy: "cli_reviewer" }] }), "reported CLI reviewer decision validates");
  check(!isApprovalHistoryPage({ ...page, items: [{ ...decided, decidedBy: "unknown" }] }), "unknown reviewer value is rejected");
  return 13;
}

function checkPromptQueueWire(time: string, seatId: string): number {
  const prompt = { operationId: "op-q", seatId, text: "Read @src/main.rs",
    attachments: [], mentions: [{ path: "src/main.rs" }], origin: "user",
    position: 1, revision: 2, createdAt: time, held: "stopped" };
  const queue = { kind: "prompt_queue_updated", daemonEpoch: 2, seatId, prompts: [prompt] };
  check(isQueuedPromptList([prompt]) && cloneValidDaemonEvent(queue), "valid queue event and response");
  check(!cloneValidDaemonEvent({ ...queue, daemonEpoch: 0 }), "queue event epoch required");
  check(!cloneValidDaemonEvent({ ...queue, prompts: [{ ...prompt, seatId: "other-seat" }] }), "queue seat fence");
  check(!isQueuedPromptList([{ ...prompt, mentions: [{ path: "../outside" }] }]), "queue mention containment");
  check(isSteerQueuedPromptResult({ outcome: "already_started" }) && !isSteerQueuedPromptResult({ outcome: "failed" }), "steer outcomes");
  const ack = { accepted: true, deduplicated: false, clientRequestId: "crq", operationId: "op-q",
    rootCausalId: "root-q", delivery: "queued", queuePosition: 1, attachments: [] };
  check(isAdmissionAck(ack) && !isAdmissionAck({ ...ack, queuePosition: null }), "queued acknowledgement positions");
  check(isSearchProjectFilesResult({ items: [{ name: "src", path: "src", kind: "dir" }], truncated: false, indexing: false }), "relative file results");
  check(!isSearchProjectFilesResult({ items: [{ name: "secret", path: "C:/secret", kind: "file" }], truncated: false, indexing: false }), "absolute file results refused");
  return 4;
}

function checkProjectActionWire(time: string): number {
  const run = { runId: "run", actionId: "action", projectId: "project", state: "running",
    stepsSent: 1, startedAt: time, endedAt: null, operationIds: ["operation"] };
  const target = { kind: "lead" };
  const step = { target, text: "Read {{topic}}", waitForPrevious: false };
  const action = { id: "action", projectId: "project", state: "ok", brokenReason: null, revision: 1,
    position: 0, icon: null, name: "Review", steps: [step], inputs: [{ key: "topic", label: "", defaultValue: "" }],
    lastRun: run, createdAt: time, updatedAt: time };
  check(isProjectActionList([action]), "valid quest list");
  check(!isProjectAction({ ...action, steps: [{ ...step, target: { ...target, seatId: "hidden" } }] }), "quest target rejects extra fields");
  check(!isProjectAction({ ...action, lastRun: { ...run, projectId: "elsewhere" } }), "quest run must belong to the quest");
  check(!isProjectAction({ ...action, brokenReason: "seat_missing" }), "quest state must agree with broken reason");
  check(isActionRunPage({ items: [run], nextCursor: null }), "valid quest history");
  check(!isActionRunPage({ items: [run], nextCursor: null, count: 1 }), "quest history rejects extras");
  check(!isActionRun({ ...run, stepsSent: 2 }), "sent count agrees with operation IDs");
  check(!isActionRun({ ...run, state: "succeeded" }), "terminal quest run requires an end time");
  const updated = { kind: "project_actions_updated", daemonEpoch: 1, projectId: "project" };
  const progressed = { kind: "project_action_run_updated", daemonEpoch: 1, run };
  check(cloneValidDaemonEvent(updated) && cloneValidDaemonEvent(progressed), "valid quest events");
  check(!cloneValidDaemonEvent({ ...updated, extra: true }) && !cloneValidDaemonEvent({ ...progressed, daemonEpoch: 0 }),
    "quest events enforce exact fields and a positive epoch");
  return 3;
}

export async function runDemoQuestTests(): Promise<number> {
  const client = createDemoSandboxClient();
  try {
    const snapshot = await client.getCampusSnapshot();
    const project = snapshot.projects[0];
    check(project, "demo project fixture");
    const picked = await client.pickPromptFiles({ projectId: project.id, seatId: null });
    const files = await client.searchProjectFiles({ projectId: project.id, query: "architecture" });
    const picture = picked.attachments[0];
    check(isPickedPromptFiles(picked) && picked.mentions.length === 1 &&
      files.items.some((file) => file.path === picked.mentions[0]?.path) &&
      picture?.kind === "image" && (await client.readPromptAttachment(picture.attachmentId)).bytes.length > 0 &&
      !client.capabilities.promptDropPaths,
    "the demo picker returns a searchable mention and a readable picture without native drop paths");
    check((await client.listProjectActions(project.id)).length === 0, "demo starts without quests");
    const seat = await client.createSeat({
      projectId: project.id, displayName: "Quest Fixture", seatObjectId: null, seatRole: "lead",
      source: { kind: "custom", settings: { harness: "codex", family: "quest_fixture", modelId: "", effort: null } },
    }, "quest-fixture");
    const target = { kind: "seat", seatId: seat.seatId } as const;
    const action = await client.saveProjectAction({
      projectId: project.id, name: "Wait check", icon: null,
      steps: [{ target, text: "Review {{notes}}", waitForPrevious: true },
        { target, text: "Review again", waitForPrevious: true }],
      inputs: [{ key: "notes", label: "", defaultValue: "notes" }],
    });
    const first = await client.runProjectAction({ id: action.id, inputs: {} });
    check(first.stepsSent === 1 && first.state === "running", "demo waits on the first operation");
    await client.stopProjectActionRun(first.runId);
    check((await client.getSeatRuntime(seat.seatId))?.activeOperation?.opId === first.operationIds[0],
      "stopping a demo quest leaves the sent turn active");
    await client.interruptTurn({ seatId: seat.seatId });
    const watched = await client.runProjectAction({ id: action.id, inputs: { notes: "the document" } });
    check(watched.stepsSent === 1, "demo waits for the second run's own operation");
    let unsubscribe: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Demo quest did not observe turn end")), 10_000);
        unsubscribe = client.subscribe((event) => {
          if (event.kind === "project_action_run_updated" && event.run.runId === watched.runId &&
              event.run.stepsSent === 2 && event.run.state === "succeeded") {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    } finally {
      unsubscribe?.();
    }
    const history = await client.listProjectActionRuns({ actionId: action.id });
    check(history.items[0]?.state === "succeeded" && history.items[1]?.state === "stopped",
      "demo history includes both terminal runs");
    return 4;
  } finally {
    client.dispose();
  }
}

function checkReviewWire(time: string, seatId: string): number {
  const change = { path: "src/main.ts", oldPath: null, kind: "modified", additions: 1, deletions: 1, binary: false, truncated: false, pruned: false };
  const turn = { turnId: "turn-one", startedAt: time, endedAt: time, rewoundAt: null, files: [change] };
  check(isTurnChangeSets([turn]), "valid turn change set");
  check(!isTurnChangeSets([{ ...turn, files: [{ ...change, path: "../outside" }] }]), "review accepted a parent path");
  check(isWorkingTreeChanges({ git: false, branch: null, files: [], truncated: false }), "valid non-Git review");
  check(!isFileDiff({ diff: "界".repeat(90_000), truncated: false, pruned: false }), "review accepted an over-budget patch");
  check(isFileDiff({ diff: "", truncated: false, pruned: true }), "review rejected pruned patch metadata");
  check(!isFileDiff({ diff: "patch", truncated: false, pruned: true }), "review accepted text on a pruned patch");
  check(!isFileDiff({ diff: "", truncated: false }), "review accepted a missing pruned flag");
  check(!isWorkingTreeFileDiff({ diff: "", truncated: false, pruned: true }), "working tree diff cannot be pruned");
  check(isRewindPoints([{ turnId: turn.turnId, startedAt: time, prompt: "Prompt", conversation: true, files: false }]), "valid rewind point");
  check(isRewindResult({ outcome: "partial", restoredPrompt: "Prompt", filesRestored: 1, skipped: ["link"] }), "valid partial rewind");
  const event = { kind: "seat_rewound", daemonEpoch: 2, seatId, turnId: turn.turnId, conversation: true, files: false };
  check(cloneValidDaemonEvent(event), "valid rewind event");
  check(!cloneValidDaemonEvent({ ...event, daemonEpoch: 0 }), "rewind event accepted a stale epoch shape");
  check(cloneValidDaemonEvent({ kind: "turn_changes_updated", daemonEpoch: 2, seatId, turnId: turn.turnId }), "valid change event");
  return 1;
}

function checkProjectApprovalModeWire(time: string): number {
  const summary: CompanionProjectSummary = {
    id: "p", name: "Project", accentColor: "#abc", shapeGlyph: "T", collaborationMode: "guild_swarm",
    coordinatorSeatId: null, policyRevision: 2, defaultApprovalMode: "smart", trusted: true,
  };
  const { trusted, ...legacySummary } = summary;
  const legacyPod = { ...legacySummary, repoPath: "C:/fixture", repoTrustHash: "fixture-review", whiteboardObjectId: null, orphanedAt: null, createdAt: time };
  const pod = { ...legacyPod, trusted };
  const seat = { seatId: "s", approvalMode: "auto_workspace", appliesFrom: "next_turn", skipped: null };
  const skipped = { seatId: "s2", approvalMode: "manual", appliesFrom: null, skipped: "remote_raise" };
  check(isProjectApprovalModeOutcome({ pod, seats: [seat, skipped] }), "project mode result accepts applied and skipped seats");
  check(isProjectApprovalModeOutcome({ pod: { ...pod, defaultApprovalMode: null }, seats: [] }), "project mode clear validates");
  check(!isProjectApprovalModeOutcome({ pod: { ...pod, defaultApprovalMode: undefined }, seats: [] }), "project mode result requires a mode");
  check(!isProjectApprovalModeOutcome({ pod: { ...pod, defaultApprovalMode: null }, seats: [seat] }), "a clear cannot have seat outcomes");
  check(!isProjectApprovalModeOutcome({ pod, seats: [seat, seat] }), "duplicate seat results are refused");
  const interrupted = { ...seat, appliesFrom: "turn_interrupted" };
  check(isProjectApprovalModeOutcome({ pod, seats: [interrupted] }), "desktop reports a turn interrupted by a project downgrade");
  check(isCompanionProjectApprovalModeOutcome({ pod: summary, seats: [interrupted] }), "Companion reports a turn interrupted by a project downgrade");
  check(!isProjectApprovalModeOutcome({ pod, seats: [{ ...seat, appliesFrom: "interrupted" }] }), "unknown application timings are refused");
  check(!isProjectApprovalModeOutcome({ pod, seats: [{ ...skipped, appliesFrom: "now" }] }), "a skipped seat has no application timing");
  check(!isProjectApprovalModeOutcome({ pod, seats: [{ ...seat, approvalMode: "unknown" }] }), "unknown seat modes are refused");
  check(isCompanionProjectApprovalModeOutcome({ pod: summary, seats: [skipped] }), "redacted Companion result validates");
  check(!isCompanionProjectApprovalModeOutcome({ pod, seats: [] }), "Companion rejects a result with host paths");
  const snapshot = { daemonEpoch: 2, generatedAt: time, projects: [summary], seats: [], pendingApprovals: [], projectApprovalMode: true };
  check(isCompanionSnapshot(snapshot), "Companion capability and project mode validate");
  check(isManagedProjectPod(pod) && isManagedProjectPod({ ...pod, trusted: false }), "desktop accepts both trust states");
  check(!isManagedProjectPod(legacyPod) && !isManagedProjectPod({ ...pod, trusted: "true" }), "desktop requires a boolean trust state");
  check(!isCompanionSnapshot({ ...snapshot, projects: [legacySummary] }), "Companion requires a trust state");
  check(!isCompanionSnapshot({ ...snapshot, projects: [{ ...summary, trusted: "true" }] }), "Companion rejects a nonboolean trust state");
  check(isCompanionProjectApprovalModeOutcome({ pod: summary, seats: [] }), "summary is verified before adapting it");
  const adapted = toCompanionPod(summary, time);
  check(adapted.trusted === trusted && adapted.repoTrustHash === null, "Companion adapts trust without a host hash");
  check(!mergeCompanionProject(adapted, { ...summary, trusted: false }).trusted, "Companion updates cached trust on revocation");
  check(!isCompanionSnapshot({ ...snapshot, projects: [{ ...summary, defaultApprovalMode: undefined }] }), "capable snapshots require a project mode");
  check(!isCompanionSnapshot({ ...snapshot, projects: [{ ...summary, defaultApprovalMode: "invalid" }] }), "invalid project mode rejects");
  return 4;
}

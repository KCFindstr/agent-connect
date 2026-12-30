/** Behavioral tests for chat projection, Companion boundary guards, demo history/chains/quests, and approval policy. */
import type { ChatWireEntry, CompanionProjectSummary, DaemonEvent, PromptAttachment } from "@acr/shared-types";

import { mergeThreads, upsertThreadEntry } from "../stores/guild/support";
import { remoteApprovalModeBlock } from "./approvalModePolicy";
import { humanMessage } from "./chatFactory";
import {
  chatEntryForUi,
  chatEntryKey,
  createChatProjection,
  maxChatEntrySeq,
  pruneRewoundChatEntries,
  reconcileAuthoritativeChatThreads,
  reconcileRewoundThreadEntries,
} from "./chatHistory";
import { messageRefs } from "./messageRefs";
import { mergeCompanionProject, toCompanionPod } from "./companionSnapshot";
import { dispatchDaemonEvent } from "./daemonEvents";
import { createDemoChains } from "./demo/chains";
import { createDemoHistory } from "./demo/history";
import { acceptDemoProjectSettingsChange, setDemoProjectTrust } from "./demo/podEdits";
import { toFullPayloadView } from "./demo/seedApprovals";
import { createDemoWorld } from "./demo/world";
import { createDemoSandboxClient } from "./demoSandbox";
import { ClientEventEmitter } from "./emitter";
import { DaemonClientError, rejectionMessage } from "./errors";
import { assertValidProjectPatch, hasProjectChanges, isWakeDebounceSeconds } from "./projectPatch";
import {
  isActionRunPage,
  isActivityEntryList,
  isActivityPage,
  isAdmissionAck,
  isApprovalFullPayloadView,
  isApprovalModeOutcome,
  isCausalChainPage,
  isChatEntry,
  isChatHistory,
  isChatHistoryAround,
  isCompanionHarnessHealthList,
  isCompanionProjectApprovalModeOutcome,
  isCompanionSnapshot,
  isCompanionWsFrame,
  isDaemonEvent,
  isProjectActionList,
  isPromptAttachment,
  isQueuedPromptList,
  isQuotaHistoryPage,
  isSearchPage,
  isSteerQueuedPromptResult,
  isStoppedChains,
  isUsagePage,
  isWhiteboardPostResult,
  isWhiteboardSnapshot,
} from "./wireGuards";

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
  const event: DaemonEvent = { kind: "chat_upsert", daemonEpoch: 2, threadKey, entries: [user, assistant] };
  check(isDaemonEvent(event), "valid chat event");
  check(isCompanionWsFrame({ kind: "daemon_event", event }), "valid WS event");
  check(isChatHistory({ daemonEpoch: 2, threads: [{ threadKey, entries: [user, assistant], nextCursor: 1 }] }), "valid history cursor");
  check(!isChatEntry({ ...assistant, text: 42 }), "rejects non-string assistant text");
  check(!isChatEntry({ ...assistant, seq: -1 }), "rejects negative sequence");
  check(!isCompanionWsFrame({ kind: "unknown" }), "rejects unknown WS frame");

  // Optimistic prompt deduplication & attachment reconciliation.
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
  check(seen.length === 1 && seen[0]?.includes("may be incomplete"), "optimistic echo or duplicate event");
  const history = projection.project({ daemonEpoch: 2, threads: [{ threadKey, entries: [user, assistant], nextCursor: null }] });
  check(history[threadKey]?.length === 1, "optimistic prompt repeated in history");

  const forkNotice: ChatWireEntry = {
    ...assistant,
    id: "fork-handoff-op-1",
    seq: 3,
    authorLabel: "Guildhouse",
    text: "Started a fresh session.",
    truncated: false,
  };
  const forkUi = chatEntryForUi(forkNotice);
  check(forkUi.kind === "message" && forkUi.author === "system", "fork handoff notice projects as system author");

  const turnErrorNotice: ChatWireEntry = {
    ...assistant,
    id: "turn-error-op-1",
    seq: 4,
    turnStatus: "failed",
    text: "The 'gpt-6.3-astra' model is not supported.",
    truncated: false,
  };
  const turnErrorUi = chatEntryForUi(turnErrorNotice);
  check(
    turnErrorUi.kind === "message" && turnErrorUi.author === "system" && turnErrorUi.text.includes("gpt-6.3-astra"),
    "turn error entry projects as system author with full CLI error text",
  );

  const interruptedNotice: ChatWireEntry = {
    ...assistant,
    id: "interrupted-op-1",
    seq: 5,
    turnStatus: "indeterminate",
    text: "Halfway reply",
    truncated: true,
  };
  const interruptedUi = chatEntryForUi(interruptedNotice);
  check(
    interruptedUi.kind === "message" &&
      interruptedUi.text.includes("Halfway reply") &&
      interruptedUi.text.includes("Response interrupted before completion"),
    "indeterminate truncated assistant reply uses interrupted notice instead of generic truncation",
  );

  const attachment: PromptAttachment = {
    attachmentId: "attachment-1", name: "notes.txt", mime: "text/plain", kind: "text",
    sizeBytes: 4, width: null, height: null, available: true, createdAt: time,
  };
  const optimistic = { ...humanMessage("Prompt", "sending"), clientRequestId: "crq-1", attachments: [attachment] };
  const local = upsertThreadEntry({}, threadKey, optimistic);
  const settled = chatEntryForUi({ ...user, attachments: [attachment] });
  const reconciled = upsertThreadEntry(local, threadKey, settled);
  check(local[threadKey]?.[0]?.attachments?.[0] === attachment, "the optimistic prompt carries the sent file immediately");
  check(reconciled[threadKey]?.length === 1 && reconciled[threadKey]?.[0]?.id === user.id && reconciled[threadKey]?.[0]?.attachments?.[0] === attachment, "the daemon replaces the local prompt with its file intact");
  check(chatEntryKey(optimistic) === chatEntryKey(settled), "the timeline keeps the same mounted card across settlement");
  check(upsertThreadEntry(reconciled, threadKey, { ...optimistic, delivery: "queued" })[threadKey]?.[0]?.id === user.id, "an admission ack cannot replace an already settled prompt");
  check(mergeThreads({ [threadKey]: [settled] }, local)[threadKey]?.length === 1, "history hydration also reconciles the prompt");
  check(settled.seq === user.seq, "chatEntryForUi preserves positive finite seq");
  const btwMentions = [{ btwId: "btw-1", title: "Why three?" }];
  const refs = {
    isCommand: true,
    fileMentions: ["src/app.ts"],
    artifactMentions: [{ artifactId: "art-1", title: "Plan" }],
    comments: [{ label: "app.ts (L3)", text: "Rename this,\nplease" }],
    btwMentions,
  };
  const mentioning: ChatWireEntry = { ...user, ...refs };
  const mentioned = chatEntryForUi(mentioning);
  check(mentioned.kind === "message" && Object.entries(refs).every(([key, value]) => mentioned[key as keyof typeof refs] === value) && isChatEntry(mentioning), "a sent message keeps what it named and took along");
  // The entry shown while it is being sent is read from the request, and has to say the same.
  const block = { sourceKind: "file_comment", sourceLabel: "app.ts (L3)", content: "Target: file app.ts (L3)\nComment: Rename this,\nplease" };
  const other = { sourceKind: "btw_mention", sourceLabel: "Why three?", content: "Q: Why three?" };
  const command = { commandId: "plan", catalogRevision: 1, args: "", targetSeatId: "seat-1", clientRequestId: "req", structuredArgs: { kind: "context" as const, blocks: [block, other] } };
  check(
    JSON.stringify(messageRefs({ input: { kind: "registry_command", request: command }, mentions: [{ path: "src/app.ts" }] }, refs.artifactMentions, btwMentions)) === JSON.stringify(refs),
    "a command's references are read from its request",
  );
  check(JSON.stringify(messageRefs({ input: { kind: "literal_prompt", text: "Hi", attributedContext: [] } })) === "{}", "a plain message has none");
  check(isChatEntry(user) && !isChatEntry({ ...user, btwMentions: [{ btwId: "btw-1" }] }), "a side chat without a title is refused, none at all is fine");

  // Timeline ordering: seq takes precedence over timestamps, and whole-second Z sorts before fractional .123Z.
  const earlierSeqLaterClock = chatEntryForUi({ ...user, id: "seq-10", seq: 10, createdAt: "2026-12-02T00:00:05.000Z" });
  const laterSeqEarlierClock = chatEntryForUi({ ...assistant, id: "seq-11", seq: 11, createdAt: "2026-12-02T00:00:01.000Z" });
  const seqMerged = mergeThreads({ [threadKey]: [laterSeqEarlierClock] }, { [threadKey]: [earlierSeqLaterClock] })[threadKey] ?? [];
  check(seqMerged.map((entry) => entry.id).join(",") === "seq-10,seq-11", "mergeThreads sorts by seq when both entries carry seq > 0");

  const wholeSecond = { ...humanMessage("Whole", "delivered"), id: "ts-whole", createdAt: "2026-12-02T00:00:00Z" };
  const fractionalSecond = { ...humanMessage("Frac", "delivered"), id: "ts-frac", createdAt: "2026-12-02T00:00:00.123Z" };
  const tsMerged = mergeThreads({ [threadKey]: [fractionalSecond] }, { [threadKey]: [wholeSecond] })[threadKey] ?? [];
  check(tsMerged.map((entry) => entry.id).join(",") === "ts-whole,ts-frac", "mergeThreads orders whole-second Z before fractional .123Z");
  check(createChatProjection().shouldPublish(user), "prompt echoes are delivered for reconciliation");
  const deliveryProjection = createChatProjection();
  const queuedUser: ChatWireEntry = { ...user, id: "user-q", turnStatus: "streaming", delivery: "queued" };
  const canceledUser: ChatWireEntry = { ...queuedUser, turnStatus: "interrupted", delivery: "canceled" };
  const stoppedFailedUser: ChatWireEntry = { ...user, id: "user-stop", turnStatus: "failed", delivery: "delivered" };
  check(deliveryProjection.shouldPublish(queuedUser) && deliveryProjection.shouldPublish(canceledUser), "same-timestamp queued -> canceled transition publishes");
  const canceledUi = chatEntryForUi(canceledUser);
  const stoppedUi = chatEntryForUi(stoppedFailedUser);
  check(canceledUi.kind === "message" && canceledUi.delivery === "canceled", "canceled queued prompt reports canceled delivery");
  check(stoppedUi.kind === "message" && stoppedUi.delivery === "delivered", "stopped already-started prompt stays delivered even when turn failed");

  // Queued/steered ordering: queued prompts stay below streaming output until dispatched/steered,
  // and reposition cleanly when their daemon `seq` advances on delivery.
  const orderProjection = createChatProjection();
  const t1User: ChatWireEntry = { ...user, id: "op-1", seq: 1, turnId: "t-1", text: "First prompt", clientRequestId: "crq-t1", delivery: "delivered" };
  const t1Reply1: ChatWireEntry = { ...assistant, id: "asst-1", seq: 2, turnId: "t-1", text: "Part 1", truncated: false };
  const queuedOpAdmit: ChatWireEntry = { ...user, id: "op-2", seq: 3, turnId: "op-2", turnStatus: "streaming", text: "Follow-up", clientRequestId: "crq-t2", delivery: "queued" };
  const t1Reply2: ChatWireEntry = { ...assistant, id: "asst-2", seq: 4, turnId: "t-1", text: "Part 2", truncated: false };
  const peer: ChatWireEntry = {
    ...assistant, kind: "agent_exchange", direction: "from", id: "xchg:1:from", seq: 3,
    fromSeatId: "peer", toSeatId: assistant.seatId, peerLabel: "Peer", text: "Hello", mode: "ask", delivery: "queued",
  };
  const receipt: ChatWireEntry = { ...peer, delivery: "delivered", seq: 5 };
  let peers = upsertThreadEntry({}, threadKey, chatEntryForUi(peer));
  peers = upsertThreadEntry(peers, threadKey, chatEntryForUi(t1Reply2));
  check(peers[threadKey]?.[1]?.id === peer.id, "pending incoming exchange stays below new replies");
  peers = upsertThreadEntry(peers, threadKey, chatEntryForUi(receipt));
  const received = peers[threadKey]?.[1];
  check(received?.kind === "agent_exchange" && received.delivery === "delivered" && received.seq === 5 &&
    peers[threadKey]?.length === 2, "receipt repositions the existing incoming card once");
  check(orderProjection.shouldPublish(peer) && orderProjection.shouldPublish(receipt) && !orderProjection.shouldPublish(peer),
    "stale queued history cannot revert the receipt");
  const queuedOpDelivered: ChatWireEntry = { ...queuedOpAdmit, seq: 5, turnStatus: "completed", delivery: "delivered" };
  const t2Reply: ChatWireEntry = { ...assistant, id: "asst-3", seq: 6, turnId: "t-2", text: "Follow-up reply", truncated: false };

  let liveThreads = upsertThreadEntry({}, threadKey, chatEntryForUi(t1User));
  liveThreads = upsertThreadEntry(liveThreads, threadKey, chatEntryForUi(t1Reply1));
  liveThreads = upsertThreadEntry(liveThreads, threadKey, chatEntryForUi(queuedOpAdmit));
  liveThreads = upsertThreadEntry(liveThreads, threadKey, chatEntryForUi(t1Reply2));
  check(
    (liveThreads[threadKey] ?? []).map((e) => e.id).join(",") === "op-1,asst-1,asst-2,op-2",
    "active turn replies insert ahead of a still-queued user prompt",
  );
  check(orderProjection.shouldPublish(queuedOpAdmit), "initial queued prompt publishes");
  check(orderProjection.shouldPublish(queuedOpDelivered), "repositioned higher-seq steered/dispatched prompt publishes even with identical timestamp");
  check(!orderProjection.shouldPublish(queuedOpAdmit), "stale lower-seq queued echo cannot regress a repositioned prompt");
  liveThreads = upsertThreadEntry(liveThreads, threadKey, chatEntryForUi(queuedOpDelivered));
  liveThreads = upsertThreadEntry(liveThreads, threadKey, chatEntryForUi(t2Reply));
  check(
    (liveThreads[threadKey] ?? []).map((e) => e.id).join(",") === "op-1,asst-1,asst-2,op-2,asst-3",
    "delivered queued/steered prompt sits directly before the reply that answered it",
  );
  // Hydration from history also keeps a still-queued prompt below later entries from the running turn.
  const hydratedQueued = createChatProjection().project({
    daemonEpoch: 2,
    threads: [{ threadKey, entries: [t1User, t1Reply1, queuedOpAdmit, t1Reply2], nextCursor: null }],
  });
  check(
    (hydratedQueued[threadKey] ?? []).map((e) => e.id).join(",") === "op-1,asst-1,asst-2,op-2",
    "history projection anchors still-queued prompt below running turn output",
  );

  // Companion boundary guards (shape + host-path redaction + vendor accountLabel openness).
  const publicHealth = {
    harness: "codex", displayName: "Codex", state: "ready", version: "0.168.0",
    testedVersion: "0.167.0", minimumVersion: "0.167.0",
    auth: "signed_in", accountLabel: "Custom Vendor Tier", reasonCode: null, checkedAt: time,
    models: [{ id: "model", label: "Default model", isDefault: true, efforts: ["low"], defaultEffort: "low", description: null, inputs: ["text"] }],
  };
  check(isCompanionHarnessHealthList([publicHealth]), "Companion health accepts any string accountLabel");
  check(!isCompanionHarnessHealthList([{ ...publicHealth, displayPath: "~/bin/codex", quota: [] }]), "Companion health refuses host path/quota fields");
  check(["now", "next_turn", "turn_interrupted"].every((appliesFrom) => isApprovalModeOutcome({ appliesFrom })), "all mode outcomes validate");
  check(!isApprovalModeOutcome({ appliesFrom: "later" }), "unknown mode outcomes reject");
  check(isPromptAttachment(attachment), "valid attachment metadata");
  check(isChatHistoryAround({ entries: [{ ...user, attachments: [attachment] }, assistant] }), "chat around validates");
  const hit = {
    id: "user-id", kind: "chat", projectId: "pod-1", seatId: threadKey,
    title: "Agent", snippet: "🐈 中文", ranges: [[3, 5]], at: time, threadKey, entryId: "user-id", turnId: "turn-1",
  };
  check(isSearchPage({ items: [hit], nextCursor: null, incomplete: true }), "valid search page");
  check(!isSearchPage({ items: [hit], nextCursor: null, incomplete: "true" }), "incomplete must be boolean");

  // Conversation rewind pruning and authoritative post-rewind reconciliation.
  const rwEntries = [
    chatEntryForUi({ ...t1User, id: "rw-u1", seq: 10, turnId: "rw-t1", clientRequestId: "crq-rw-1", createdAt: "2026-12-02T00:00:01Z", updatedAt: "2026-12-02T00:00:01Z" }),
    chatEntryForUi({ ...assistant, id: "rw-a1", seq: 11, turnId: "rw-t1", createdAt: "2026-12-02T00:00:02Z", updatedAt: "2026-12-02T00:00:02Z", truncated: false }),
    chatEntryForUi({ ...t1User, id: "rw-u2", seq: 12, turnId: "rw-t2", clientRequestId: "crq-rw-2", createdAt: "2026-12-02T00:00:03Z", updatedAt: "2026-12-02T00:00:03Z" }),
    chatEntryForUi({ ...assistant, id: "rw-a2", seq: 13, turnId: "rw-t2", createdAt: "2026-12-02T00:00:04Z", updatedAt: "2026-12-02T00:00:04Z", truncated: false }),
    { ...humanMessage("Queued during rewind", "queued", "2026-12-02T00:00:04.500Z"), id: "rw-queued", clientRequestId: "crq-queued" },
    { ...humanMessage("Sending next", "sending", "2026-12-02T00:00:05Z"), id: "rw-sending", clientRequestId: "crq-sending" },
  ];
  check(maxChatEntrySeq(rwEntries) === 13, "maxChatEntrySeq finds highest persisted seq");
  const prunedRw = pruneRewoundChatEntries(rwEntries, "rw-t2");
  check(
    prunedRw.map((e) => e.id).join(",") === "rw-u1,rw-a1,rw-queued,rw-sending",
    "pruneRewoundChatEntries drops rewound turn onward while preserving queued/sending prompts",
  );
  const prunedFallback = pruneRewoundChatEntries(
    rwEntries.map((entry) => {
      if (entry.kind !== "message") return entry;
      const { turnId: _omitTurnId, ...withoutTurnId } = entry;
      return withoutTurnId;
    }),
    "missing-turn",
    "2026-12-02T00:00:03Z",
  );
  check(
    prunedFallback.map((e) => e.id).join(",") === "rw-u1,rw-a1,rw-queued,rw-sending",
    "pruneRewoundChatEntries falls back to startedAt when turnId is absent",
  );
  const unchangedRw = pruneRewoundChatEntries(rwEntries, "unknown-turn");
  check(unchangedRw.length === rwEntries.length, "pruneRewoundChatEntries keeps all entries when target turn is absent");

  const fetchedAfterRw = [rwEntries[0]!, rwEntries[1]!];
  const staleChildOrRewound = chatEntryForUi({
    ...assistant,
    id: "rw-stale-seq13",
    seq: 13,
    turnId: "other-child-turn",
    createdAt: "2026-12-02T00:00:04Z",
    updatedAt: "2026-12-02T00:00:04Z",
    truncated: false,
  });
  const brandNewPersisted = chatEntryForUi({
    ...t1User,
    id: "rw-u3",
    seq: 14,
    turnId: "rw-t3",
    clientRequestId: "crq-rw-3",
    createdAt: "2026-12-02T00:00:06Z",
    updatedAt: "2026-12-02T00:00:06Z",
  });
  const brandNewOptimistic = {
    ...humanMessage("Fresh optimistic", "sending", "2026-12-02T00:00:07Z"),
    id: "rw-fresh-opt",
    clientRequestId: "crq-fresh",
  };
  const oldLocalEcho = {
    ...humanMessage("Old echo", "delivered", "2026-12-02T00:00:03Z"),
    id: "rw-old-local",
  };
  const reconciledRw = reconcileRewoundThreadEntries(
    fetchedAfterRw,
    [...fetchedAfterRw, staleChildOrRewound, oldLocalEcho, brandNewPersisted, brandNewOptimistic],
    "2026-12-02T00:00:05.500Z",
    13,
  );
  check(
    reconciledRw.map((e) => e.id).join(",") === "rw-u1,rw-a1,rw-u3,rw-fresh-opt",
    "reconcileRewoundThreadEntries discards stale rewound entries and keeps post-rewind new messages",
  );
  const reconciledEmpty = reconcileRewoundThreadEntries([], [rwEntries[0]!, rwEntries[1]!], "2026-12-02T00:00:05.500Z", 11);
  check(reconciledEmpty.length === 0, "reconcileRewoundThreadEntries clears thread completely when first turn is rewound");

  // Reconnect reconciliation removes deleted turns, drops disappeared threads, and preserves unsynced local prompts.
  const unsyncedUnknown = {
    ...humanMessage("Disconnected mid-send", "unknown", "2026-12-02T00:00:02.500Z"),
    id: "rw-unknown-local",
    clientRequestId: "crq-unknown-local",
  };
  const reconnectAuth = reconcileAuthoritativeChatThreads(
    { [threadKey]: [rwEntries[0]!, rwEntries[1]!] },
    { [threadKey]: null },
    {
      [threadKey]: [rwEntries[0]!, rwEntries[1]!, rwEntries[2]!, rwEntries[3]!, unsyncedUnknown],
      "seat-vanished": [rwEntries[0]!, rwEntries[1]!],
      "seat-skipped": [rwEntries[0]!],
    },
    { [threadKey]: 5, "seat-vanished": 1, "seat-skipped": 9 },
    new Map([
      [threadKey, 13],
      ["seat-vanished", 11],
      ["seat-skipped", 10],
    ]),
    "2026-12-02T00:00:06Z",
    new Set(["seat-skipped"]),
  );
  check(
    (reconnectAuth.threads[threadKey] ?? []).map((e) => e.id).join(",") === "rw-u1,rw-a1,rw-unknown-local",
    "reconnect reconciliation removes rewound messages while keeping unsynced local unknown prompts",
  );
  check(!("seat-vanished" in reconnectAuth.threads) && !("seat-vanished" in reconnectAuth.cursors), "reconnect reconciliation removes threads that disappeared entirely");
  check((reconnectAuth.threads["seat-skipped"] ?? []).map((e) => e.id).join(",") === "rw-u1" && reconnectAuth.cursors["seat-skipped"] === 9, "reconnect reconciliation preserves threads skipped by newer targeted rewind");
  check(
    reconnectAuth.prunedThreads.includes(threadKey) && reconnectAuth.prunedThreads.includes("seat-vanished"),
    "reconnect reconciliation reports threads whose messages were pruned or removed",
  );

  return (
    8 +
    checkPromptQueueWire(time, threadKey) +
    checkHistoryAndDemo() +
    checkApprovalAndNotices() +
    checkCompanionProjects(time)
  );
}

function checkPromptQueueWire(time: string, seatId: string): number {
  const prompt = {
    operationId: "op-q", seatId, text: "Read @src/main.rs",
    attachments: [], mentions: [{ path: "src/main.rs" }], origin: "user",
    position: 1, revision: 2, createdAt: time, held: "stopped",
  };
  const queue = { kind: "prompt_queue_updated", daemonEpoch: 2, seatId, prompts: [prompt] };
  check(isQueuedPromptList([prompt]) && isDaemonEvent(queue), "valid queue event and response");
  check(!isDaemonEvent({ ...queue, daemonEpoch: 0 }), "queue event epoch required");
  check(isSteerQueuedPromptResult({ outcome: "already_started" }) && !isSteerQueuedPromptResult({ outcome: "failed" }), "steer outcomes");
  const ack = {
    accepted: true, deduplicated: false, clientRequestId: "crq", operationId: "op-q",
    rootCausalId: "root-q", delivery: "queued", queuePosition: 1, attachments: [],
  };
  check(isAdmissionAck(ack) && !isAdmissionAck({ ...ack, queuePosition: null }), "queued acknowledgement positions");
  return 2;
}

function checkHistoryAndDemo(): number {
  const world = createDemoWorld("en");
  const demo = createDemoHistory(world);
  const range = { from: "2000-01-01T00:00:00Z", to: "2099-01-01T00:00:00Z" };
  const query = { ...range, bucket: "day" as const, utcOffsetMinutes: 0, groupBy: ["harness" as const] };
  const usage = demo.queryUsage({ ...query, limit: 200 });
  check(isUsagePage(usage) && usage.items.length > 80, "usage chart has a month of dated data");
  check(
    usage.items.every((row) =>
      row.keys.harness === "claude_code"
        ? row.costUsd !== null && row.unpricedTurns === 0
        : row.costUsd === null && row.unpricedTurns === row.turns,
    ),
    "demo prices come only from Claude",
  );
  const first = demo.queryUsage({ ...query, limit: 1 });
  check(first.nextCursor !== null, "usage cursor present");
  const second = demo.queryUsage({ ...query, limit: 1, cursor: first.nextCursor });
  check(JSON.stringify(first.items) !== JSON.stringify(second.items), "usage pages advance");

  const turns = demo.listTurns({ limit: 2 });
  check(turns.items.length === 2, "turns page returns 2 items");
  const approvals = demo.listApprovalHistory({ limit: 200 });
  const decided = approvals.items.find((row) => row.decisionState === "decided");
  check(decided, "decided demo history");
  const record = demo.decidedApproval(decided.approvalId);
  check(record, "decided approval payload retained");
  check(isApprovalFullPayloadView(toFullPayloadView(record)), "canonical full view validates on Companion");
  check(isActivityPage(demo.listActivityPage({ text: "%" })), "activity page validates");
  check(demo.listActivityPage({ text: "%" }).items.length === 0, "literal percent does not match everything");

  const quota = world.ledgers.accountQuotas[0];
  check(quota, "quota fixture");
  const history = demo.listQuotaHistory({ ...range, provider: quota.provider, accountId: quota.accountId, bucket: quota.limitBucket });
  check(isQuotaHistoryPage(history) && history.items.length === 30, "quota history spans a month");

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
  check(isDaemonEvent({ kind: "causal_chain_updated", daemonEpoch: 1, chain: running }), "chain update validates");
  check(chains.list({ activeOnly: false, cursor: chainPage.nextCursor }).items[0]?.state === "finished", "chain page advances");
  check(chains.stopOne(running.rootId).state === "stopped" && stopped[0] === running.rootId, "stopping a chain publishes a change");
  check(isStoppedChains(chains.stopAll(null)) && chains.list({ activeOnly: true }).items.length === 0, "stopped chains leave the active page");

  const project = world.snapshot.projects[0];
  check(project, "demo project fixture");
  const patch = { projectId: project.id, agentWakes: false, agentTurnsPerMinute: null };
  check(hasProjectChanges(patch), "wake rules are project changes");
  assertValidProjectPatch(patch);
  check(isWakeDebounceSeconds(0) && isWakeDebounceSeconds(120) && !isWakeDebounceSeconds(121), "debounce accepts the full range");
  const shared = { projectId: project.id, useWorktrees: false };
  check(hasProjectChanges(shared), "turning worktrees off is a project change");
  assertValidProjectPatch(shared);

  const message = rejectionMessage({ code: "WORKSPACE_UNREADABLE", message: "Raw daemon rejection" });
  check(message.includes("Trust is still in place") && message.includes("send again"), "unreadable workspace error explains trust and retry");
  return 6;
}

function checkApprovalAndNotices(): number {
  const modes = ["manual", "auto_workspace", "smart", "full_control"] as const;
  for (const [fromRank, from] of modes.entries()) {
    for (const [toRank, to] of modes.entries()) {
      check(remoteApprovalModeBlock(from, to) === (toRank > fromRank ? "desktop_only" : null), "remote mode changes only keep or lower the rank");
    }
  }

  const notice: DaemonEvent = {
    kind: "seat_notice", daemonEpoch: 2, seatId: "seat-1", projectId: "pod-1",
    code: "project_settings_changed", details: { files: [".claude/settings.json", ".mcp.json"] },
  };
  check(isDaemonEvent(notice), "seat notice validates");
  check(!isDaemonEvent({ ...notice, code: "unknown" }), "seat notice rejects unknown code");

  const activity: DaemonEvent = {
    kind: "activity_logged", daemonEpoch: 2,
    entry: {
      id: "entry-1", kind: "seat_notice", projectId: "pod-1", seatId: "seat-1",
      createdAt: "2026-12-04T00:00:00Z", title: "project_settings_changed", detail: null,
    },
  };
  check(isDaemonEvent(activity) && isActivityEntryList([activity.entry]), "activity notice validates");
  const emitter = new ClientEventEmitter();
  const seen: string[] = [];
  emitter.subscribe((event) => { if (event.kind === "activity_logged") seen.push(event.entry.kind); });
  dispatchDaemonEvent(activity, emitter, { refreshSnapshot: () => undefined, refreshWhiteboard: () => undefined, refreshLedgers: () => undefined });
  check(seen.join() === "seat_notice", "live Activity forwards the durable notice");

  const post = {
    postId: "post-1", seq: 1, projectId: "pod-1", channel: "guild", authorLabel: "User",
    contentMd: "Check the command", mentionSeatIds: ["seat-1"], createdAt: "2026-12-04T00:00:00Z",
  };
  check(isWhiteboardPostResult({ ...post, undelivered: ["seat-1"] }), "whiteboard result includes undelivered seats");

  const world = createDemoWorld();
  const boundProject = world.snapshot.projects.find((project) => project.repoPath !== null);
  check(boundProject, "demo includes a bound project");
  check(isWhiteboardSnapshot(world.whiteboards[boundProject.id]), "whiteboard snapshots validate");
  const trusted = setDemoProjectTrust(world, boundProject.id, true);
  const currentHash = "a".repeat(64);
  world.snapshot.projects = world.snapshot.projects.map((project) =>
    project.id === trusted.id ? { ...trusted, projectSettings: { state: "changed", files: [".mcp.json"], currentHash } } : project,
  );
  try {
    acceptDemoProjectSettingsChange(world, trusted.id, "b".repeat(64));
    throw new Error("stale demo settings hash was accepted");
  } catch (error) {
    check(error instanceof DaemonClientError && error.code === "STALE_TRUST_HASH", "demo rejects stale acceptance");
  }
  const accepted = acceptDemoProjectSettingsChange(world, trusted.id, currentHash);
  check(accepted.projectSettings?.state === "accepted" && accepted.projectSettings.currentHash === currentHash, "demo accepts reviewed settings hash");

  const demo = createDemoHistory(world);
  const page = demo.listApprovalHistory({ limit: 200 });
  const decided = page.items.find((row) => row.reviewedByCli === true);
  check(decided && decided.decidedBy === null, "demo includes a CLI-reviewed approval");
  const claude = world.snapshot.seats.find((seat) => seat.harness === "claude_code");
  check(claude && demo.getSeatBriefing(claude.seatId).nextLaunch.userClaudeMcpServers.length === 2, "demo briefing includes Claude MCP servers");
  return 6;
}

function checkCompanionProjects(time: string): number {
  const summary: CompanionProjectSummary = {
    id: "p", name: "Project", accentColor: "#abc", shapeGlyph: "T", collaborationMode: "guild_swarm",
    agentWakes: true, agentTurnsPerMinute: 10, useWorktrees: true,
    coordinatorSeatId: null, policyRevision: 2, defaultApprovalMode: "smart", trusted: true,
  };
  const pod = { ...summary, repoPath: "C:/fixture", repoTrustHash: "fixture-review", whiteboardObjectId: null, orphanedAt: null, createdAt: time };
  const skipped = { seatId: "s2", approvalMode: "manual", appliesFrom: null, skipped: "remote_raise" };
  check(isCompanionProjectApprovalModeOutcome({ pod: summary, seats: [skipped] }), "redacted Companion result validates");
  check(!isCompanionProjectApprovalModeOutcome({ pod, seats: [] }), "Companion rejects a result with host paths");
  const snapshot = { daemonEpoch: 2, generatedAt: time, projects: [summary], seats: [], pendingApprovals: [], projectApprovalMode: true };
  check(isCompanionSnapshot(snapshot), "Companion snapshot validates");
  check(!isCompanionSnapshot({ ...snapshot, projects: [{ ...summary, trusted: "true" }] }), "Companion rejects non-boolean trust");
  const adapted = toCompanionPod(summary, time);
  check(adapted.trusted === true && adapted.repoTrustHash === null, "Companion adapts trust without a host hash");
  check(!mergeCompanionProject(adapted, { ...summary, trusted: false }).trusted, "Companion updates cached trust on revocation");

  const run = { runId: "run", actionId: "action", projectId: "p", state: "running", stepsSent: 1, startedAt: time, endedAt: null, operationIds: ["op"] };
  const action = {
    id: "action", projectId: "p", state: "ok", brokenReason: null, revision: 1, position: 0, icon: null,
    name: "Review", steps: [{ target: { kind: "lead" }, text: "Check", waitForPrevious: false }],
    inputs: [], lastRun: run, createdAt: time, updatedAt: time,
  };
  check(isProjectActionList([action]) && isActionRunPage({ items: [run], nextCursor: null }), "quest responses validate");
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
    check(
      picked.mentions.length === 1 &&
        files.items.some((file) => file.path === picked.mentions[0]?.path) &&
        picture?.kind === "image" &&
        (await client.readPromptAttachment(picture.attachmentId)).bytes.length > 0 &&
        !client.capabilities.promptDropPaths,
      "the demo picker returns a searchable mention and a readable picture without native drop paths",
    );
    check((await client.listProjectActions(project.id)).length === 0, "demo starts without quests");
    const seat = await client.createSeat(
      {
        projectId: project.id, displayName: "Quest Fixture", seatObjectId: null, seatRole: "lead",
        source: { kind: "custom", settings: { harness: "codex", family: "quest_fixture", modelId: "", effort: null } },
      },
      "quest-fixture",
    );
    const target = { kind: "seat", seatId: seat.seatId } as const;
    const action = await client.saveProjectAction({
      projectId: project.id, name: "Wait check", icon: null,
      steps: [
        { target, text: "Review {{notes}}", waitForPrevious: true },
        { target, text: "Review again", waitForPrevious: true },
      ],
      inputs: [{ key: "notes", label: "", defaultValue: "notes" }],
    });
    const first = await client.runProjectAction({ id: action.id, inputs: {} });
    check(first.stepsSent === 1 && first.state === "running", "demo waits on the first operation");
    await client.stopProjectActionRun(first.runId);
    check((await client.getSeatRuntime(seat.seatId))?.activeOperation?.opId === first.operationIds[0], "stopping a demo quest leaves the sent turn active");
    await client.interruptTurn({ seatId: seat.seatId });
    const watched = await client.runProjectAction({ id: action.id, inputs: { notes: "the document" } });
    check(watched.stepsSent === 1, "demo waits for the second run's own operation");
    let unsubscribe: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Demo quest did not observe turn end")), 10_000);
        unsubscribe = client.subscribe((event) => {
          if (
            event.kind === "project_action_run_updated" &&
            event.run.runId === watched.runId &&
            event.run.stepsSent === 2 &&
            event.run.state === "succeeded"
          ) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    } finally {
      unsubscribe?.();
    }
    const history = await client.listProjectActionRuns({ actionId: action.id });
    check(history.items[0]?.state === "succeeded" && history.items[1]?.state === "stopped", "demo history includes both terminal runs");
    return 4;
  } finally {
    client.dispose();
  }
}

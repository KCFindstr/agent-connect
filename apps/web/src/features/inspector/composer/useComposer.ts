/**
 * Composer controller: `/` Command Registry autocomplete, `@mention` picker with live campus
 * spotlight, leading mention detection, typed argument completion, and IME-safe
 * Enter / Tab / Escape handling.
 *
 * Slash-command intent (P1-07):
 *   · picking a command records its `(commandId, catalogRevision)`, so Send invokes exactly that entry
 *     even when several share a native spelling: an un-picked duplicate spelling is never resolved
 *     to "the first one"; the suggestion list reopens for an explicit choice instead;
 *   · `wouldInvokeCommand` stays true for the whole draft (arguments included) so the
 *     "Send as plain text" escape is always reachable;
 *   · a `rejected` invoke (or any failure) restores the exact draft and selection.
 *
 * A prompt for an agent at work joins its queue. Files follow what the CLI takes; a failed send gives them
 * back, and an unsent draft outlives the panel.
 *
 * Pinned artifacts: `#query` (and `@query`, grouped under agents and files) offers the project's pinned
 * artifacts; a pick becomes a removable chip kept with the draft (`DraftContextStrip`) rather than text,
 * and goes out with the prompt as `artifactMentions` plus any line / region comments as attributed context.
 * The agent's open `/btw` side chats are offered by `@query` too, and become chips (`btwMentions`) the same way.
 */
import { MAX_ARTIFACT_MENTIONS, MAX_BTW_MENTIONS } from "@acr/shared-types";
import type { CommandCatalog, CommandEntry, CompletionCandidate, DispatchTarget, PromptAttachment, PromptFilesTarget, PromptOptions, ProjectId, SeatId, WhiteboardArtifact } from "@acr/shared-types";
import type { ChangeEvent, ClipboardEvent, KeyboardEvent, RefObject, SyntheticEvent } from "react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { CompositionHandlers } from "../../../hooks";
import { useImeGuard, useRegisterFocusScope } from "../../../hooks";
import { useI18n } from "../../../i18n";
import type { MentionDirectoryEntry } from "../../../services";
import { leadingMention, sortMentionDirectory } from "../../../services";
import { attachmentLimits } from "../../../services/fileLimits";
import type { BtwAskOptions, BtwState } from "../../../stores";
import { openBtw, originSeatForTarget, seatBtws, useBtwStore, useGuildStore, useMentionDirectory, useRuntime, useUiStore } from "../../../stores";
import { getDevicePref, useDevicePref } from "../../../stores/devicePrefs";
import type { ScopeOrigin } from "../../../stores/guild/support";
import { captureScopeOrigin, isScopeOriginActive } from "../../../stores/guild/support";
import { pushToast } from "../../../ui";
import { subscribeComposerFocus } from "../../review/composerFocus";
import { isAnnotatableRasterMime, renderAnnotatedImageFiles } from "../../review/imageAnnotationCanvas";
import { conversationForTarget } from "../../shared/conversations";
import { applyText, handleListKey } from "../../shared/listEditing";
import { isSeatTurnRunning, resolveStopTarget } from "../seatStopTarget";
import { handover, keptMentions, withMentions } from "./attachmentModel";
import { shouldAcceptSuggestion, shouldSendOnKeyDown } from "./composerKeyPolicy";
import type { SelectedCommand } from "./composerModel";
import {
  argumentSpan,
  btwQuestionFor,
  seatSupportsBtw,
  detectToken,
  draftHighlights,
  filterArtifacts,
  filterBtws,
  filterCommands,
  filterMentions,
  firstReviewBatch,
  reviewContextFits,
  insertArtifactChipReference,
  isNativeTurnCommandId,
  matchCommandInvocation,
  replaceRange,
  selectionStillApplies,
  toArtifactDraftRef,
  withoutToken,
} from "./composerModel";
import type { ProjectFile } from "./projectFileSearch";
import type { Attachments } from "./useAttachments";
import type { ArtifactDraftRef, BtwDraftRef, Draft, DraftImageAnnotation } from "./drafts";
import type { ComposerSurface } from "./drafts";
import {
  addDraftArtifactMention,
  addDraftBtwMention,
  btwDraftKey,
  clearDraft,
  consumeDraftContext,
  draftKey,
  hasDraftContent,
  isDraftSending,
  readDraft,
  releaseDraftSendLock,
  replaceDraft,
  subscribeDrafts,
  tryAcquireDraftSendLock,
  writeDraft,
} from "./drafts";
import { createPastedTextFile, shouldConvertPasteToFile } from "./largePaste";
import {
  clearStashedDraft,
  getPromptHistory,
  getStashedDraft,
  popStashedDraft,
  popStashedFullDraft,
  recordPromptHistory,
  stashFullDraft,
  subscribeStashedDraft,
} from "./promptHistory";
import { recordRecentCommand, getRecentCommands } from "./recentCommands";
import { isOnEdgeRow } from "./textRows";
import { useAttachments } from "./useAttachments";
import { useProjectFiles } from "./useProjectFiles";

const COMPLETION_DEBOUNCE_MS = 140;
/** Wait before asking again for a seat's command list after a silent fetch came back empty. */
const CATALOG_RETRY_MS = 5000;
const NO_ARTIFACTS: readonly WhiteboardArtifact[] = Object.freeze([]);
const NO_BTWS: BtwState["byId"] = Object.freeze({});

function hasReviewContext(draft: Draft): boolean {
  return draft.lineComments.length > 0 || draft.imageAnnotations.length > 0;
}

function resolveArtifactProjectId(
  artifactId: string,
  artifactMentions: readonly ArtifactDraftRef[],
  fallbackProjectId: ProjectId | null,
): ProjectId | null {
  const fromMention = artifactMentions.find((ref) => ref.artifactId === artifactId)?.projectId;
  if (fromMention !== undefined) return fromMention;
  const boards = Object.values(useGuildStore.getState().whiteboardsByProject);
  const fromBoard = boards.find((board) => board.artifacts.some((artifact) => artifact.artifactId === artifactId))?.projectId;
  return fromBoard ?? fallbackProjectId;
}

async function uploadReviewImages(
  origin: ScopeOrigin,
  fallbackProjectId: ProjectId | null,
  artifactMentions: readonly ArtifactDraftRef[],
  annotations: readonly DraftImageAnnotation[],
  attached: readonly PromptAttachment[],
): Promise<PromptAttachment[]> {
  const byArtifact = new Map<string, DraftImageAnnotation[]>();
  for (const annotation of annotations) {
    const group = byArtifact.get(annotation.artifactId);
    if (group) group.push(annotation);
    else byArtifact.set(annotation.artifactId, [annotation]);
  }

  const uploaded: PromptAttachment[] = [];
  let totalBytes = attached.reduce((sum, file) => sum + file.sizeBytes, 0);
  const { client } = origin;
  const limits = attachmentLimits(useGuildStore.getState().settings, false);
  const canUpload = () => attached.length + uploaded.length < limits.count &&
    totalBytes < limits.totalBytes && isScopeOriginActive(useGuildStore.getState, origin);
  for (const [artifactId, group] of byArtifact) {
    if (!canUpload()) break;
    const ownerProjectId = resolveArtifactProjectId(artifactId, artifactMentions, fallbackProjectId);
    if (ownerProjectId === null) continue;
    const source = await client.readWhiteboardArtifact(ownerProjectId, artifactId).catch(() => null);
    if (!source || !isAnnotatableRasterMime(source.mime)) continue;
    const files = await renderAnnotatedImageFiles({ bytes: source.bytes, mimeType: source.mime, title: group[0]!.title }, group);
    for (const file of files) {
      if (!canUpload()) break;
      if (totalBytes + file.size > limits.totalBytes) continue;
      const attachment = await file.arrayBuffer()
        .then((buffer) => client.addPromptAttachment({ name: file.name, bytes: new Uint8Array(buffer) }))
        .catch(() => null);
      if (attachment) {
        uploaded.push(attachment);
        totalBytes += attachment.sizeBytes;
      }
    }
  }
  return uploaded;
}

export type ComposerSuggestions =
  | { kind: "command"; items: CommandEntry[]; catalog: CommandCatalog | null }
  | { kind: "mention"; items: MentionDirectoryEntry[]; btws: BtwDraftRef[]; artifacts: WhiteboardArtifact[]; files: readonly ProjectFile[]; truncated: boolean }
  | { kind: "artifact"; items: WhiteboardArtifact[] }
  | { kind: "completion"; items: CompletionCandidate[] }
  | null;

/** Sends go to a `/btw` side chat of the seat in `target` instead of its conversation. */
export interface SideChatComposer {
  btwId: string;
  /** An answer is on its way: typing stays open, Send waits. */
  answering: boolean;
  ask: (question: string, options: BtwAskOptions) => void;
  stop: () => void;
}

export interface ComposerOptions {
  target: DispatchTarget;
  /** Seat whose native catalog powers `/` (null disables commands). */
  commandSeatId: SeatId | null;
  surface: "panel" | "quick";
  sideChat?: SideChatComposer | null;
  onSubmitted?: () => void;
  /** Return true when Escape was handled (e.g. collapse the quick prompt). */
  onEscape?: () => boolean;
  /** A `/btw` side question was opened for this seat (its tab is already showing it). */
  onBtw?: (seatId: SeatId) => void;
}

export interface ComposerController {
  surface: ComposerSurface;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  busy: boolean;
  suggestions: ComposerSuggestions;
  activeIndex: number;
  setActiveIndex: (index: number) => void;
  highlights: ReturnType<typeof draftHighlights>;
  attachments: Attachments;
  /** Everything kept with this draft besides its text: artifact and side chat chips, line comments, image regions. */
  draftKey: string;
  draftContext: Pick<Draft, "artifactMentions" | "btwMentions" | "lineComments" | "imageAnnotations">;
  /** Project whose pinned artifacts `#` and `@` search (null for a conversation outside any project). */
  projectId: ProjectId | null;
  /** Rows across every suggestion group, in the order the keyboard walks them. */
  suggestionCount: number;
  /** The agent the prompt goes to has a running turn, in this conversation or another one: Send queues. */
  running: boolean;
  /** Stops this conversation's own turn; null while it has none that can be stopped. */
  stop: (() => void) | null;
  promptOptions: PromptOptions | null;
  /** Nothing typed, attached, or added as review context. */
  empty: boolean;
  canSend: boolean;
  reviewLimit: boolean;
  /** Review context exceeds the per-turn cap for the current draft (including native-turn commands like `/plan`). */
  blockedByReviewLimit: boolean;
  firstBatchCount: number;
  submitFirstBatch: () => void;
  /** Send would invoke a `/` command (the plain-text escape must stay visible). */
  wouldInvokeCommand: boolean;
  /** Send would open a read-only `/btw` side question now, beside any running turn, instead of queueing. */
  wouldAskBtw: boolean;
  acceptCommand: (entry: CommandEntry) => void;
  acceptMention: (entry: MentionDirectoryEntry) => void;
  acceptFile: (file: ProjectFile) => void;
  acceptArtifact: (artifact: WhiteboardArtifact) => void;
  acceptBtw: (btw: BtwDraftRef) => void;
  acceptCompletion: (candidate: CompletionCandidate) => void;
  previewMention: (seatId: SeatId | null) => void;
  /** Replace the whole draft (starter templates) and park the caret at its end; ignored mid-IME composition. */
  prefill: (text: string) => void;
  /** Like `prefill`, but only into an empty draft. Without `focus`, a field that is not focused stays that way. */
  fillEmpty: (text: string, focus: boolean) => void;
  isComposing: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** An IME draws its own text in the field, which `value` may not hold yet. */
  composing: boolean;
  stashedDraft: string | null;
  restoreStashedDraft: () => void;
  discardStashedDraft: () => void;
  submit: () => void;
  sendPlain: () => void;
  inputProps: CompositionHandlers & {
    value: string;
    onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
    onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
    onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
    onSelect: (event: SyntheticEvent<HTMLTextAreaElement>) => void;
    onFocus: () => void;
    onBlur: () => void;
  };
}

export function useComposer({ target, commandSeatId, surface: place, sideChat = null, onSubmitted, onEscape, onBtw }: ComposerOptions): ComposerController {
  const surface: ComposerSurface = sideChat ? "btw" : place;
  const { t } = useI18n();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const ime = useImeGuard();
  const draft = sideChat ? btwDraftKey(sideChat.btwId) : draftKey(place, target);
  const threadKey = draft;
  useEffect(() => subscribeComposerFocus(draft, () => textareaRef.current?.focus()), [draft]);
  // Shared draft state and send lock keep split composers on the same conversation in sync.
  const readState = (): Draft => readDraft(draft);
  const draftState = useSyncExternalStore(subscribeDrafts, readState, readState);
  const value = draftState.text;
  const readSending = (): boolean => isDraftSending(draft);
  const busy = useSyncExternalStore(subscribeDrafts, readSending, readSending);
  const readStash = (): string | null => getStashedDraft(threadKey);
  const stashedDraft = useSyncExternalStore(subscribeStashedDraft, readStash, readStash);
  const historyIndexRef = useRef<number | null>(null);
  const draftBeforeHistoryRef = useRef<string>("");
  const resetHistoryBrowse = useCallback((): void => {
    historyIndexRef.current = null;
    draftBeforeHistoryRef.current = "";
  }, []);
  const historyThread = useRef(threadKey);
  useEffect(() => {
    if (historyThread.current !== threadKey) resetHistoryBrowse();
    historyThread.current = threadKey;
  }, [threadKey, resetHistoryBrowse]);
  const [caret, setCaret] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  useEffect(() => () => setComposing(false), []);
  const endComposition = (): void => {
    ime.compositionHandlers.onCompositionEnd();
    setComposing(false);
  };
  const [hoverSeatId, setHoverSeatId] = useState<SeatId | null>(null);
  const [selected, setSelected] = useState<SelectedCommand | null>(null);
  const [ambiguous, setAmbiguous] = useState<CommandEntry[] | null>(null);
  const [completionResult, setCompletionResult] = useState<{ key: string; items: CompletionCandidate[] } | null>(null);
  useRegisterFocusScope("composer", focused);

  const catalog = useGuildStore((state) => (commandSeatId ? (state.commandCatalogsBySeat[commandSeatId] ?? null) : null));
  const hydration = useGuildStore((state) => state.hydration);
  const refreshCommandCatalog = useGuildStore((state) => state.refreshCommandCatalog);
  const canComplete = useGuildStore((state) => state.capabilities.commandCompletion);
  const btwCapability = useGuildStore((state) => state.capabilities.btwQuestion);
  const snapshot = useGuildStore((state) => state.snapshot);
  const commandSeatHarness = commandSeatId
    ? (snapshot?.seats.find((candidate) => candidate.seatId === commandSeatId)?.harness ?? null)
    : null;
  const canAskBtw = btwCapability && seatSupportsBtw(commandSeatHarness);
  const submitPrompt = useGuildStore((state) => state.submitPrompt);
  const invokeSlashCommand = useGuildStore((state) => state.invokeSlashCommand);
  const completeCommand = useGuildStore((state) => state.completeCommand);
  const refreshWhiteboard = useGuildStore((state) => state.refreshWhiteboard);
  const setMentionTarget = useGuildStore((state) => state.setMentionTarget);
  const enterToSend = useUiStore((state) => state.enterToSend);
  const rawDirectory = useMentionDirectory();
  const fileMentions = useGuildStore((state) => state.capabilities.fileMentions);
  // Kept with the draft, so a panel that closes or remounts still sends what was picked.
  const picked = draftState.mentions;
  const talks = target.kind === "seat" || target.kind === "project_talk";
  const originSeatId = originSeatForTarget(snapshot, target);
  const runtime = useRuntime(originSeatId);
  const options = runtime?.promptOptions ?? null;
  const running = isSeatTurnRunning(runtime) && talks && !sideChat;
  const interruptTurn = useGuildStore((state) => state.capabilities.interruptTurn);
  const interruptSeat = useGuildStore((state) => state.interruptSeat);
  const conversation = conversationForTarget(target);
  const stoppable = originSeatId !== null && resolveStopTarget(runtime, conversation) !== null && interruptTurn;
  const projectId = target.kind === "project_talk" ? target.projectId : (snapshot?.seats.find(({ seatId }) => seatId === originSeatId)?.projectId ?? null);
  const directory = useMemo(() => sortMentionDirectory(rawDirectory, projectId), [rawDirectory, projectId]);
  // The project's pinned artifacts, searched by `#` and `@` (loaded on first use).
  const pinned = useGuildStore((state) => (projectId === null ? undefined : state.whiteboardsByProject[projectId]?.artifacts));
  // Picked and dropped files inside this agent's project stay where they are, as mentions.
  const filesTarget = useMemo<PromptFilesTarget | null>(
    () => (fileMentions && talks && projectId !== null ? { projectId, seatId: originSeatId } : null),
    [fileMentions, talks, projectId, originSeatId],
  );
  const mentionsRef = useRef<(paths: readonly string[]) => void>(() => undefined);
  const onMentions = useCallback((paths: readonly string[]): void => mentionsRef.current(paths), []);
  const attachments = useAttachments(talks, draft, { target: filesTarget, onMentions });

  const requestedCatalogSeatRef = useRef<SeatId | null>(null);
  /** Bumped after a silent fetch leaves the seat without a catalog, so the fetch runs again. */
  const [catalogRetry, setCatalogRetry] = useState(0);
  useEffect(() => {
    if (!commandSeatId || catalog !== null || hydration !== "ready") {
      if (catalog !== null && requestedCatalogSeatRef.current === commandSeatId) {
        requestedCatalogSeatRef.current = null;
      }
      return;
    }
    if (requestedCatalogSeatRef.current === commandSeatId) return;
    requestedCatalogSeatRef.current = commandSeatId;
    const seatId = commandSeatId;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    void refreshCommandCatalog(seatId, { silent: true }).then(() => {
      if (requestedCatalogSeatRef.current !== seatId) return;
      if (useGuildStore.getState().commandCatalogsBySeat[seatId]) return;
      requestedCatalogSeatRef.current = null;
      retryTimer = setTimeout(() => setCatalogRetry((count) => count + 1), CATALOG_RETRY_MS);
    });
    return () => {
      if (retryTimer !== null) clearTimeout(retryTimer);
    };
  }, [commandSeatId, catalog, hydration, refreshCommandCatalog, catalogRetry]);

  const activeSelection = selectionStillApplies(value, selected) ? selected : null;
  // Commands that only work in the CLI's own terminal screen are not offered: run them there.
  const runnable = useMemo(() => catalog?.entries.filter((entry) => entry.execClass !== "pty_only") ?? [], [catalog]);
  const invocation = useMemo(
    () => (commandSeatId && catalog ? matchCommandInvocation(value, runnable, activeSelection) : null),
    [commandSeatId, catalog, runnable, value, activeSelection],
  );
  const wouldAskBtw = btwQuestionFor(value, invocation, { commandSeatId, plain: false, enabled: canAskBtw }) !== null;
  const token = useMemo(() => detectToken(value, caret), [value, caret]);
  const { items: files, truncated } = useProjectFiles(projectId, originSeatId, token.kind === "mention" && !dismissed ? token.query : null);
  const wantsArtifacts = (token.kind === "artifact" || token.kind === "mention") && !dismissed;
  useEffect(() => {
    if (wantsArtifacts && projectId !== null && pinned === undefined) void refreshWhiteboard(projectId);
  }, [wantsArtifacts, projectId, pinned, refreshWhiteboard]);

  // Only while `@` is typed: an answer that streams in changes the side chats many times a second.
  const btws = useBtwStore((state) => (token.kind === "mention" && !dismissed && !sideChat ? state.byId : NO_BTWS));

  // Typed argument completion for a resolved command whose arguments hold the caret.
  const span = invocation?.kind === "match" ? argumentSpan(value) : null;
  const completing = canComplete && commandSeatId !== null && invocation?.kind === "match" && invocation.entry.argSchema?.kind === "structured" && span !== null && caret >= span.offset && token.kind === "none";
  const completionSeatId = completing ? commandSeatId : null;
  const completionCommandId = completing && invocation?.kind === "match" ? invocation.entry.commandId : null;
  const completionArgs = completing && span ? span.argText : "";
  const completionCursor = completing && span ? caret - span.offset : 0;
  const completionKey = JSON.stringify([completionSeatId, completionCommandId, catalog?.scope?.sessionGen, catalog?.catalogRevision, completionArgs, completionCursor]);
  const completions = completionResult?.key === completionKey && completing ? completionResult.items : [];
  useEffect(() => {
    if (completionSeatId === null || completionCommandId === null) {
      setCompletionResult(null);
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void completeCommand(completionSeatId, completionCommandId, completionArgs, completionCursor).then((items) => {
        if (!cancelled) setCompletionResult({ key: completionKey, items });
      });
    }, COMPLETION_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [completionSeatId, completionCommandId, completionArgs, completionCursor, completionKey, completeCommand]);

  const commandOrder = useDevicePref("chat.commandOrder");
  const suggestions = useMemo<ComposerSuggestions>(() => {
    if (dismissed) return null;
    if (ambiguous) return { kind: "command", items: ambiguous, catalog };
    if (token.kind === "command" && commandSeatId) {
      const exact = invocation?.kind === "match" && `/${token.query}` === invocation.entry.nativeSpelling.toLowerCase();
      const items = catalog ? filterCommands(runnable, token.query, commandOrder, commandOrder === "recent" ? getRecentCommands() : []) : [];
      return exact && items.length === 1 ? null : { kind: "command", items, catalog };
    }
    if (token.kind === "mention") {
      const items = filterMentions(directory, token.query);
      const artifacts = filterArtifacts(pinned ?? NO_ARTIFACTS, token.query);
      const open = originSeatId === null || !talks ? [] : seatBtws(btws, originSeatId).map(({ btwId, title }) => ({ btwId, title: title || t("btw.title") }));
      const sideChats = filterBtws(open, token.query);
      return items.length + sideChats.length + artifacts.length + files.length > 0 || truncated ? { kind: "mention", items, btws: sideChats, artifacts, files, truncated } : null;
    }
    if (token.kind === "artifact") {
      // Silent until the project pinned something: a stray `#` (an issue number) must not pop an empty list.
      return pinned !== undefined && pinned.length > 0 ? { kind: "artifact", items: filterArtifacts(pinned, token.query) } : null;
    }
    if (completions.length > 0) return { kind: "completion", items: completions };
    return null;
  }, [dismissed, ambiguous, token, commandSeatId, catalog, runnable, invocation, directory, files, truncated, pinned, btws, originSeatId, talks, completions, commandOrder, t]);
  const itemCount = suggestions === null ? 0 : suggestions.items.length + (suggestions.kind === "mention" ? suggestions.btws.length + suggestions.artifacts.length + suggestions.files.length : 0);
  const safeIndex = itemCount === 0 ? 0 : Math.min(activeIndex, itemCount - 1);
  const leadingAgentMention = useMemo(() => leadingMention(value, directory, projectId), [value, directory, projectId]);
  const highlights = useMemo(
    () => draftHighlights(value, directory, projectId, picked, invocation !== null),
    [value, directory, projectId, picked, invocation],
  );

  // Live campus spotlight: hovered / highlighted pick first, then the leading @Target.
  const highlighted = suggestions?.kind === "mention" ? suggestions.items[safeIndex] : undefined;
  const spotlightSeatId = hoverSeatId ?? highlighted?.seat.seatId ?? leadingAgentMention?.seat.seatId ?? null;
  useEffect(() => {
    const origin = originSeatId && originSeatId !== spotlightSeatId ? { kind: "seat" as const, seatId: originSeatId } : null;
    setMentionTarget(spotlightSeatId, origin);
  }, [spotlightSeatId, originSeatId, setMentionTarget]);
  useEffect(() => () => setMentionTarget(null), [setMentionTarget]);

  /** Set while the composer itself types into the field. */
  const applyingRef = useRef(false);
  const applyValue = useCallback((next: string, nextCaret: number, dismissSuggestions = false): void => {
    const field = textareaRef.current;
    if (field) {
      applyingRef.current = true;
      applyText(field, next, nextCaret);
      applyingRef.current = false;
    }
    writeDraft(draft, { text: next });
    setCaret(nextCaret);
    setActiveIndex(0);
    setDismissed(dismissSuggestions);
  }, [draft]);

  const acceptCommand = useCallback(
    (entry: CommandEntry): void => {
      const args = argumentSpan(value)?.argText ?? "";
      const next = `${entry.nativeSpelling} ${args}`;
      resetHistoryBrowse();
      setSelected({ commandId: entry.commandId, catalogRevision: catalog?.catalogRevision ?? 0, spelling: entry.nativeSpelling });
      setAmbiguous(null);
      applyValue(next, next.length);
    },
    [value, catalog, applyValue, resetHistoryBrowse],
  );

  const acceptMention = useCallback(
    (entry: MentionDirectoryEntry): void => {
      if (token.kind !== "mention") return;
      const next = replaceRange(value, token.start, token.end, `@${entry.handle} `);
      resetHistoryBrowse();
      setHoverSeatId(null);
      applyValue(next.value, next.caret);
    },
    [token, value, applyValue, resetHistoryBrowse],
  );

  // The draft as last rendered, for mentions that arrive after a file dialog or a drop.
  const latest = useRef({ value, caret });
  useEffect(() => {
    latest.current = { value, caret };
  }, [value, caret]);

  /** Writes `@path` mentions over `from..to` (the caret by default) and keeps them for sending. */
  const insertMentions = useCallback(
    (paths: readonly string[], from?: number, to?: number): void => {
      if (paths.length === 0) return;
      const { value: text, caret: at } = latest.current;
      const next = withMentions(text, from ?? at, to ?? from ?? at, paths);
      resetHistoryBrowse();
      writeDraft(draft, { mentions: [...readDraft(draft).mentions, ...paths] });
      applyValue(next.value, next.caret);
    },
    [applyValue, draft, resetHistoryBrowse],
  );
  useEffect(() => {
    mentionsRef.current = (paths) => insertMentions(paths);
  }, [insertMentions]);

  const acceptFile = useCallback(
    (file: ProjectFile): void => {
      if (token.kind === "mention") insertMentions([file.path], token.start, token.end);
    },
    [token, insertMentions],
  );

  /** A pinned artifact becomes a chip kept with the draft; its `#query` / `@query` text is taken back out. */
  const acceptArtifact = useCallback(
    (artifact: WhiteboardArtifact): void => {
      if (token.kind !== "artifact" && token.kind !== "mention") return;
      const result = insertArtifactChipReference(value, token, readDraft(draft).artifactMentions, toArtifactDraftRef(artifact));
      if (result.atLimit) {
        setDismissed(true);
        pushToast({
          tone: "warning",
          title: t("composer.artifacts.title"),
          message: t("composer.artifacts.limit", { count: MAX_ARTIFACT_MENTIONS }),
        });
        return;
      }
      resetHistoryBrowse();
      addDraftArtifactMention(draft, toArtifactDraftRef(artifact));
      setHoverSeatId(null);
      applyValue(result.value, result.caret);
    },
    [token, value, draft, applyValue, t, resetHistoryBrowse],
  );

  /** A side chat becomes a chip the same way. */
  const acceptBtw = useCallback(
    (btw: BtwDraftRef): void => {
      if (token.kind !== "mention") return;
      if (!addDraftBtwMention(draft, btw)) {
        setDismissed(true);
        pushToast({ tone: "warning", title: t("btw.mention.limit", { count: MAX_BTW_MENTIONS }) });
        return;
      }
      const next = withoutToken(value, token);
      resetHistoryBrowse();
      setHoverSeatId(null);
      applyValue(next.value, next.caret);
    },
    [token, value, draft, applyValue, t, resetHistoryBrowse],
  );

  const acceptCompletion = useCallback(
    (candidate: CompletionCandidate): void => {
      const current = argumentSpan(value);
      if (!current) return;
      const start = current.offset + Math.max(0, Math.min(candidate.replaceStart, current.argText.length));
      const end = current.offset + Math.max(0, Math.min(candidate.replaceEnd, current.argText.length));
      const next = replaceRange(value, start, Math.max(start, end), candidate.value);
      resetHistoryBrowse();
      setCompletionResult(null);
      applyValue(next.value, next.caret);
    },
    [value, applyValue, resetHistoryBrowse],
  );

  const prefill = useCallback(
    (text: string): void => {
      if (ime.composingRef.current) return;
      resetHistoryBrowse();
      setSelected(null);
      setAmbiguous(null);
      applyValue(text, text.length);
    },
    [ime.composingRef, applyValue, resetHistoryBrowse],
  );

  const fillEmpty = useCallback(
    (text: string, focus: boolean): void => {
      if (ime.composingRef.current || readDraft(draft).text !== "") return;
      resetHistoryBrowse();
      setSelected(null);
      setAmbiguous(null);
      if (focus || document.activeElement === textareaRef.current) {
        applyValue(text, text.length, true);
        return;
      }
      writeDraft(draft, { text });
      setCaret(text.length);
      setActiveIndex(0);
      setDismissed(true);
    },
    [ime.composingRef, applyValue, draft, resetHistoryBrowse],
  );

  const restoreStashedDraft = useCallback((): void => {
    const full = popStashedFullDraft(threadKey);
    const popped = full !== null ? full.text : popStashedDraft(threadKey);
    if (popped === null) return;
    const current = readDraft(draft);
    if (hasDraftContent(current)) {
      stashFullDraft(threadKey, current);
    }
    resetHistoryBrowse();
    setSelected(null);
    setAmbiguous(null);
    if (full !== null) {
      replaceDraft(draft, full);
      queueMicrotask(() => {
        const area = textareaRef.current;
        if (!area) return;
        area.focus();
        area.setSelectionRange(full.text.length, full.text.length);
      });
    } else {
      applyValue(popped, popped.length);
    }
  }, [threadKey, draft, resetHistoryBrowse, applyValue]);

  const discardStashedDraft = useCallback((): void => {
    clearStashedDraft(threadKey);
  }, [threadKey]);

  const ready = attachments.files.every(({ state, kind }) => state === "ready" && handover(options, kind) !== "none");
  const empty = value.trim() === "" && attachments.files.length === 0 && !hasReviewContext(draftState);
  const reviewLimit = useMemo(() => !reviewContextFits(draftState), [draftState]);
  const firstBatchCount = useMemo(() => reviewLimit ? firstReviewBatch(draftState)?.count ?? 0 : 0, [draftState, reviewLimit]);
  const isNativeTurnInvocation = invocation?.kind === "match" && isNativeTurnCommandId(invocation.entry.commandId);
  const nonNativeInvocation = invocation !== null && !isNativeTurnInvocation;
  const blockedByReviewLimit = reviewLimit && !nonNativeInvocation;
  const answering = sideChat?.answering === true;
  const canSend = ready && !empty && !blockedByReviewLimit && !answering;
  const send = useCallback(
    async (asPlainText: boolean, firstBatch = false): Promise<void> => {
      const current = readDraft(draft);
      const written = current.text;
      const text = written.trim();
      if (!ready || answering || (text === "" && current.files.length === 0 && !hasReviewContext(current)) || !tryAcquireDraftSendLock(draft)) return;
      const match = asPlainText ? null : invocation;
      const btwQuestion = btwQuestionFor(text, match, { commandSeatId, plain: asPlainText, enabled: canAskBtw });
      if (btwQuestion !== null && commandSeatId !== null) {
        // A side question runs at once in a read-only fork: no turn, no queue, nothing in the chat.
        releaseDraftSendLock(draft);
        if (current.files.length || current.artifactMentions.length || current.btwMentions.length || hasReviewContext(current)) {
          pushToast({ tone: "warning", title: t("composer.commandContext") });
          return;
        }
        resetHistoryBrowse();
        setSelected(null);
        setAmbiguous(null);
        if (btwQuestion === "") {
          // A bare `/btw` hands focus to the side question's own ask field, so the draft clears without refocusing.
          writeDraft(draft, { text: "" });
          setCaret(0);
          setActiveIndex(0);
          setDismissed(false);
        } else {
          applyValue("", 0);
          recordPromptHistory(threadKey, written, getDevicePref("chat.historySize"));
        }
        // The answer streams into the side chat's own view, never into the chat's height.
        const btw = useBtwStore.getState();
        openBtw(btwQuestion === "" ? btw.emptyBtw(commandSeatId) : btw.startBtw(commandSeatId, btwQuestion));
        onBtw?.(commandSeatId);
        return;
      }
      if (match?.kind === "ambiguous") {
        releaseDraftSendLock(draft);
        // Same spelling, several commands: the user must pick, never guess.
        setAmbiguous(match.entries);
        setDismissed(false);
        setActiveIndex(0);
        return;
      }
      const nativeTurn = match !== null && isNativeTurnCommandId(match.entry.commandId);
      if (match && !nativeTurn && (current.files.length || current.artifactMentions.length || current.btwMentions.length || hasReviewContext(current) || keptMentions(text, picked).length)) {
        releaseDraftSendLock(draft);
        pushToast({ tone: "warning", title: t("composer.commandContext") });
        return;
      }
      const batch = firstBatch ? firstReviewBatch(current) : null;
      if (((!match || nativeTurn) && !reviewContextFits(batch ?? current)) || (firstBatch && !batch)) {
        releaseDraftSendLock(draft);
        pushToast({ tone: "warning", title: t("review.composer.limit") });
        return;
      }
      const selection = selected;
      resetHistoryBrowse();
      applyValue("", 0);
      setSelected(null);
      let ok = false;
      try {
        if (match && commandSeatId && !nativeTurn) {
          const response = await invokeSlashCommand(commandSeatId, match.entry, match.args, match.catalogRevision ?? undefined);
          ok = response !== null && response.kind !== "rejected";
        } else {
          const files = attachments.take();
          const sentFiles = files.flatMap(({ attachment }) => (attachment === null ? [] : [attachment]));
          const sentMentionPaths = keptMentions(text, picked);
          const mentions = sentMentionPaths.map((path) => ({ path }));
          // Snapshot draft context for this submission so items added while in flight survive on success.
          const { artifactMentions, btwMentions, lineComments, imageAnnotations } = batch ?? current;
          const remaining = batch ? [...current.lineComments.slice(lineComments.length), ...current.imageAnnotations.slice(imageAnnotations.length)] : [];
          const retainedArtifacts = new Set(remaining.map(({ artifactId }) => artifactId));
          const artifactIds = artifactMentions.map(({ artifactId }) => artifactId).filter((id) => !retainedArtifacts.has(id));
          const lineCommentIds = lineComments.map(({ id }) => id);
          const imageAnnotationIds = imageAnnotations.map(({ id }) => id);
          let origin: ScopeOrigin | null = null;
          let generated: PromptAttachment[] = [];
          try {
            if (artifactMentions.some((ref) => ref.projectId !== undefined && ref.projectId !== projectId)) {
              pushToast({ tone: "warning", title: t("review.composer.projectMismatch") });
              return;
            }
            if (imageAnnotations.length > 0 && talks &&
              useGuildStore.getState().capabilities.promptAttachments && handover(options, "image") !== "none") {
              origin = captureScopeOrigin(useGuildStore.getState);
              generated = await uploadReviewImages(origin, projectId, artifactMentions, imageAnnotations, sentFiles);
              if (!isScopeOriginActive(useGuildStore.getState, origin)) return;
            }
            const allFiles = [...sentFiles, ...generated];
            const promptText = text || (hasReviewContext(current) ? t("review.composer.prompt") : "");
            const extras = {
              ...(match && nativeTurn ? { command: {
                commandId: match.entry.commandId,
                args: match.args,
                catalogRevision: match.catalogRevision ?? catalog?.catalogRevision ?? 0,
              } } : {}),
              ...(allFiles.length === 0 ? {} : { attachmentIds: allFiles.map(({ attachmentId }) => attachmentId) }),
              ...(mentions.length === 0 ? {} : { mentions }),
              ...(artifactMentions.length === 0 ? {} : { artifactMentions }),
              ...(btwMentions.length === 0 ? {} : { btwMentions }),
              ...(lineComments.length === 0 ? {} : { lineComments }),
              ...(imageAnnotations.length === 0 ? {} : { imageAnnotations }),
            };
            if (sideChat) {
              // A question that fails stays in the side chat with its own retry.
              const { attachmentIds, mentions: paths } = extras;
              const artifacts = artifactMentions.map(({ artifactId }) => ({ artifactId }));
              sideChat.ask(promptText, {
                extras: { ...(attachmentIds ? { attachmentIds } : {}), ...(paths ? { mentions: paths } : {}), ...(artifacts.length > 0 ? { artifactMentions: artifacts } : {}) },
                attachments: allFiles,
              });
              ok = true;
            } else {
              ok = (await submitPrompt(target, promptText, extras, allFiles))?.accepted === true;
            }
            if (ok && imageAnnotations.length > 0 && generated.length === 0) {
              pushToast({ tone: "info", title: t("review.image.annotate"), message: t("review.image.cropFallback") });
            }
          } finally {
            if (!ok) {
              attachments.restore(files);
              for (const { attachmentId } of generated) {
                void origin?.client.removePromptAttachment(attachmentId).catch(() => undefined);
              }
            }
          }
          if (ok) {
            for (const { previewUrl } of files) if (previewUrl !== null) URL.revokeObjectURL(previewUrl);
            consumeDraftContext(draft, { mentions: sentMentionPaths, artifactIds, btwIds: btwMentions.map(({ btwId }) => btwId), lineCommentIds, imageAnnotationIds });
          }
        }
      } finally {
        releaseDraftSendLock(draft);
        if (!ok) {
          // Preserve the exact draft and explicit pick unless the user already typed something new.
          if (readDraft(draft).text === "") writeDraft(draft, { text: written });
          setSelected((current) => current ?? selection);
        }
      }
      if (ok) {
        recordPromptHistory(threadKey, written, getDevicePref("chat.historySize"));
        if (match?.kind === "match") recordRecentCommand(match.entry.nativeSpelling);
        onSubmitted?.();
      }
    },
    [ready, answering, sideChat, invocation, catalog, selected, applyValue, resetHistoryBrowse, commandSeatId, canAskBtw, onBtw, invokeSlashCommand, submitPrompt, target, onSubmitted, attachments, picked, draft, threadKey, options, projectId, talks, t],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (ime.isComposing(event)) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      const current = readDraft(draft);
      // There is one stash: a draft put away while it is full changes places with it, so none is lost.
      if (stashedDraft !== null) restoreStashedDraft();
      else if (hasDraftContent(current)) {
        stashFullDraft(threadKey, current);
        resetHistoryBrowse();
        setSelected(null);
        setAmbiguous(null);
        clearDraft(draft);
      }
      return;
    }
    if (suggestions && itemCount > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((safeIndex + step + itemCount) % itemCount);
        return;
      }
      const isSendKey = shouldSendOnKeyDown(event, enterToSend);
      const isAccept = shouldAcceptSuggestion(event, enterToSend);
      if (isAccept || isSendKey) {
        if (suggestions.kind === "mention") {
          if (isAccept) {
            event.preventDefault();
            const pick = suggestions.items[safeIndex];
            const btw = suggestions.btws[safeIndex - suggestions.items.length];
            const artifact = suggestions.artifacts[safeIndex - suggestions.items.length - suggestions.btws.length];
            const file = suggestions.files[safeIndex - suggestions.items.length - suggestions.btws.length - suggestions.artifacts.length];
            if (pick) acceptMention(pick);
            else if (btw) acceptBtw(btw);
            else if (artifact) acceptArtifact(artifact);
            else if (file) acceptFile(file);
            return;
          }
        } else if (suggestions.kind === "artifact") {
          if (isAccept) {
            event.preventDefault();
            const pick = suggestions.items[safeIndex];
            if (pick) acceptArtifact(pick);
            return;
          }
        } else if (suggestions.kind === "completion") {
          const pick = suggestions.items[safeIndex];
          const span = argumentSpan(value);
          // Send when the user presses their configured send key and the argument already matches.
          if (isSendKey && (!pick || span?.argText === pick.value)) {
            event.preventDefault();
            void send(false);
            return;
          }
          if (isAccept) {
            event.preventDefault();
            if (pick) acceptCompletion(pick);
            return;
          }
        } else {
          const pick = suggestions.items[safeIndex];
          const exact = !ambiguous && token.kind === "command" && pick && `/${token.query}` === pick.nativeSpelling.toLowerCase();
          if (isSendKey && exact && invocation?.kind === "match") {
            event.preventDefault();
            void send(false);
            return;
          }
          if (isAccept) {
            event.preventDefault();
            if (pick) acceptCommand(pick);
            return;
          }
        }
      }
    }
    if (handleListKey(event, enterToSend ? "shift-enter" : "enter")) return;
    if (
      !(suggestions && itemCount > 0) &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      (event.key === "ArrowUp" || event.key === "ArrowDown")
    ) {
      const selectionStart = event.currentTarget.selectionStart ?? 0;
      const selectionEnd = event.currentTarget.selectionEnd ?? selectionStart;
      if (event.key === "ArrowUp") {
        if (value.length === 0 || (selectionStart === selectionEnd && isOnEdgeRow(event.currentTarget, selectionStart, "first"))) {
          const history = getPromptHistory(threadKey, getDevicePref("chat.historySize"));
          if (history.length > 0) {
            event.preventDefault();
            if (historyIndexRef.current === null) {
              draftBeforeHistoryRef.current = value;
              const nextIndex = history.length - 1;
              historyIndexRef.current = nextIndex;
              const nextText = history[nextIndex]!;
              applyValue(nextText, nextText.length, true);
            } else if (historyIndexRef.current > 0) {
              const nextIndex = historyIndexRef.current - 1;
              historyIndexRef.current = nextIndex;
              const nextText = history[nextIndex]!;
              applyValue(nextText, nextText.length, true);
            }
            return;
          }
        }
      } else {
        const currentIndex = historyIndexRef.current;
        if (currentIndex !== null && selectionStart === selectionEnd && isOnEdgeRow(event.currentTarget, selectionEnd, "last")) {
          event.preventDefault();
          const history = getPromptHistory(threadKey, getDevicePref("chat.historySize"));
          if (currentIndex + 1 < history.length) {
            const nextIndex = currentIndex + 1;
            historyIndexRef.current = nextIndex;
            const nextText = history[nextIndex]!;
            applyValue(nextText, nextText.length, true);
          } else {
            const restored = draftBeforeHistoryRef.current;
            resetHistoryBrowse();
            applyValue(restored, restored.length, true);
          }
          return;
        }
      }
    }
    if (event.key === "Escape") {
      if (suggestions) {
        event.preventDefault();
        setDismissed(true);
        setAmbiguous(null);
      } else if (onEscape?.()) {
        event.preventDefault();
      }
      return;
    }
    if (shouldSendOnKeyDown(event, enterToSend)) {
      event.preventDefault();
      void send(false);
    }
  };

  return {
    surface,
    textareaRef,
    value,
    busy,
    suggestions,
    activeIndex: safeIndex,
    setActiveIndex,
    highlights,
    attachments,
    draftKey: draft,
    draftContext: draftState,
    projectId,
    suggestionCount: itemCount,
    running,
    stop: sideChat ? (answering ? sideChat.stop : null) : stoppable ? () => void interruptSeat(originSeatId, conversation) : null,
    promptOptions: options,
    empty,
    canSend,
    reviewLimit,
    blockedByReviewLimit,
    firstBatchCount: ready ? firstBatchCount : 0,
    submitFirstBatch: () => void send(!isNativeTurnInvocation, true),
    wouldInvokeCommand: invocation !== null,
    wouldAskBtw,
    acceptCommand,
    acceptMention,
    acceptFile,
    acceptArtifact,
    acceptBtw,
    acceptCompletion,
    previewMention: setHoverSeatId,
    prefill,
    fillEmpty,
    isComposing: ime.isComposing,
    composing,
    stashedDraft,
    restoreStashedDraft,
    discardStashedDraft,
    submit: () => void send(false),
    sendPlain: () => void send(true),
    inputProps: {
      onCompositionStart: () => {
        ime.compositionHandlers.onCompositionStart();
        setComposing(true);
      },
      onCompositionEnd: endComposition,
      value,
      onChange: (event) => {
        const nextValue = event.target.value;
        writeDraft(draft, { text: nextValue });
        if (applyingRef.current) return;
        resetHistoryBrowse();
        setCaret(event.target.selectionStart);
        setActiveIndex(0);
        setDismissed(false);
        setAmbiguous(null);
        if (!selectionStillApplies(nextValue, selected)) setSelected(null);
      },
      onKeyDown,
      onPaste: (event) => {
        const files = [...event.clipboardData.files];
        if (files.length > 0) {
          if (!attachments.supported) return;
          event.preventDefault();
          attachments.add(files);
          return;
        }
        const plain = event.clipboardData.getData("text/plain");
        if (plain && attachments.supported && shouldConvertPasteToFile(plain, getDevicePref("chat.pasteLines"))) {
          event.preventDefault();
          const existingNames = attachments.files.map((item) => item.name);
          const file = createPastedTextFile(plain, existingNames);
          attachments.add([file]);
        }
      },
      onSelect: (event) => setCaret(event.currentTarget.selectionStart),
      onFocus: () => setFocused(true),
      onBlur: () => {
        // Some IMEs lose the field without a `compositionend`.
        endComposition();
        setFocused(false);
        setHoverSeatId(null);
      },
    },
  };
}

/**
 * Composer controller: `/` Command Registry autocomplete, `@mention` picker with live campus
 * spotlight, leading "Direct to @Target" detection, typed argument completion, and IME-safe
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
 */
import type { CommandCatalog, CommandEntry, CompletionCandidate, DispatchTarget, PromptFilesTarget, PromptOptions, SeatId } from "@acr/shared-types";
import type { ChangeEvent, ClipboardEvent, KeyboardEvent, RefObject, SyntheticEvent } from "react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { CompositionHandlers } from "../../../hooks";
import { useImeGuard, useRegisterFocusScope } from "../../../hooks";
import type { MentionDirectoryEntry } from "../../../services";
import { leadingMention } from "../../../services";
import { originSeatForTarget, useGuildStore, useMentionDirectory, useRuntime, useUiStore } from "../../../stores";
import { handover, keptMentions, withMentions } from "./attachmentModel";
import { shouldAcceptSuggestion, shouldSendOnKeyDown } from "./composerKeyPolicy";
import type { SelectedCommand } from "./composerModel";
import {
  argumentSpan,
  detectToken,
  filterCommands,
  filterMentions,
  matchCommandInvocation,
  replaceRange,
  selectionStillApplies,
} from "./composerModel";
import type { ProjectFile } from "./projectFileSearch";
import type { Attachments } from "./useAttachments";
import { draftKey, readDraft, subscribeDraftRestore, subscribeDrafts, writeDraft } from "./drafts";
import { useAttachments } from "./useAttachments";
import { useProjectFiles } from "./useProjectFiles";

const COMPLETION_DEBOUNCE_MS = 140;

export type ComposerSuggestions =
  | { kind: "command"; items: CommandEntry[]; catalog: CommandCatalog | null }
  | { kind: "mention"; items: MentionDirectoryEntry[]; files: readonly ProjectFile[]; truncated: boolean }
  | { kind: "completion"; items: CompletionCandidate[] }
  | null;

export interface ComposerOptions {
  target: DispatchTarget;
  /** Seat whose native catalog powers `/` (null disables commands). */
  commandSeatId: SeatId | null;
  surface: "panel" | "quick";
  onSubmitted?: () => void;
  /** Return true when Escape was handled (e.g. collapse the quick prompt). */
  onEscape?: () => boolean;
}

export interface ComposerController {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  busy: boolean;
  suggestions: ComposerSuggestions;
  activeIndex: number;
  setActiveIndex: (index: number) => void;
  directTarget: MentionDirectoryEntry | null;
  attachments: Attachments;
  /** The agent the prompt goes to has a running turn. */
  running: boolean;
  promptOptions: PromptOptions | null;
  /** Nothing typed and no files. */
  empty: boolean;
  canSend: boolean;
  /** Send would invoke a `/` command (the plain-text escape must stay visible). */
  wouldInvokeCommand: boolean;
  acceptCommand: (entry: CommandEntry) => void;
  acceptMention: (entry: MentionDirectoryEntry) => void;
  acceptFile: (file: ProjectFile) => void;
  acceptCompletion: (candidate: CompletionCandidate) => void;
  previewMention: (seatId: SeatId | null) => void;
  /** Replace the whole draft (starter templates) and park the caret at its end; ignored mid-IME composition. */
  prefill: (text: string) => void;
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

export function useComposer({ target, commandSeatId, surface, onSubmitted, onEscape }: ComposerOptions): ComposerController {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const ime = useImeGuard();
  const draft = draftKey(surface, target);
  const [value, setValue] = useState(() => readDraft(draft).text);
  useEffect(() => writeDraft(draft, { text: value }), [draft, value]);
  useEffect(() => subscribeDraftRestore((key, text) => key === draft && setValue(text)), [draft]);
  const [caret, setCaret] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [focused, setFocused] = useState(false);
  const [hoverSeatId, setHoverSeatId] = useState<SeatId | null>(null);
  const [selected, setSelected] = useState<SelectedCommand | null>(null);
  const [ambiguous, setAmbiguous] = useState<CommandEntry[] | null>(null);
  const [completions, setCompletions] = useState<CompletionCandidate[]>([]);
  const busyRef = useRef(false);
  useRegisterFocusScope("composer", focused);

  const catalog = useGuildStore((state) => (commandSeatId ? (state.commandCatalogsBySeat[commandSeatId] ?? null) : null));
  const canComplete = useGuildStore((state) => state.capabilities.commandCompletion);
  const snapshot = useGuildStore((state) => state.snapshot);
  const submitPrompt = useGuildStore((state) => state.submitPrompt);
  const invokeSlashCommand = useGuildStore((state) => state.invokeSlashCommand);
  const completeCommand = useGuildStore((state) => state.completeCommand);
  const setMentionTarget = useGuildStore((state) => state.setMentionTarget);
  const enterToSend = useUiStore((state) => state.enterToSend);
  const directory = useMentionDirectory();
  const fileMentions = useGuildStore((state) => state.capabilities.fileMentions);
  // Kept with the draft, so a panel that closes or remounts still sends what was picked.
  const picked = useSyncExternalStore(subscribeDrafts, () => readDraft(draft).mentions);
  const talks = target.kind === "seat" || target.kind === "project_talk";
  const originSeatId = originSeatForTarget(snapshot, target);
  const runtime = useRuntime(originSeatId);
  const options = runtime?.promptOptions ?? null;
  const running = runtime?.activeOperation != null && talks;
  const projectId = target.kind === "project_talk" ? target.projectId : (snapshot?.seats.find(({ seatId }) => seatId === originSeatId)?.projectId ?? null);
  // Picked and dropped files inside this agent's project stay where they are, as mentions.
  const filesTarget = useMemo<PromptFilesTarget | null>(
    () => (fileMentions && talks && projectId !== null ? { projectId, seatId: originSeatId } : null),
    [fileMentions, talks, projectId, originSeatId],
  );
  const mentionsRef = useRef<(paths: readonly string[]) => void>(() => undefined);
  const onMentions = useCallback((paths: readonly string[]): void => mentionsRef.current(paths), []);
  const attachments = useAttachments(talks, draft, { target: filesTarget, onMentions });

  const activeSelection = selectionStillApplies(value, selected) ? selected : null;
  // Commands that only work in the CLI's own terminal screen are not offered: run them there.
  const runnable = useMemo(() => catalog?.entries.filter((entry) => entry.execClass !== "pty_only") ?? [], [catalog]);
  const invocation = useMemo(
    () => (commandSeatId && catalog ? matchCommandInvocation(value, runnable, activeSelection) : null),
    [commandSeatId, catalog, runnable, value, activeSelection],
  );
  const token = useMemo(() => detectToken(value, caret), [value, caret]);
  const { items: files, truncated } = useProjectFiles(projectId, originSeatId, token.kind === "mention" && !dismissed ? token.query : null);

  // Typed argument completion for a resolved command whose arguments hold the caret.
  const span = invocation?.kind === "match" ? argumentSpan(value) : null;
  const completing = canComplete && commandSeatId !== null && invocation?.kind === "match" && span !== null && caret >= span.offset && token.kind === "none";
  const completionSeatId = completing ? commandSeatId : null;
  const completionCommandId = completing && invocation?.kind === "match" ? invocation.entry.commandId : null;
  const completionArgs = completing && span ? span.argText : "";
  const completionCursor = completing && span ? caret - span.offset : 0;
  useEffect(() => {
    if (completionSeatId === null || completionCommandId === null) {
      setCompletions([]);
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void completeCommand(completionSeatId, completionCommandId, completionArgs, completionCursor).then((items) => {
        if (!cancelled) setCompletions(items);
      });
    }, COMPLETION_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [completionSeatId, completionCommandId, completionArgs, completionCursor, completeCommand]);

  const suggestions = useMemo<ComposerSuggestions>(() => {
    if (dismissed) return null;
    if (ambiguous) return { kind: "command", items: ambiguous, catalog };
    if (token.kind === "command" && commandSeatId) {
      return { kind: "command", items: catalog ? filterCommands(runnable, token.query) : [], catalog };
    }
    if (token.kind === "mention") {
      const items = filterMentions(directory, token.query);
      return items.length + files.length > 0 || truncated ? { kind: "mention", items, files, truncated } : null;
    }
    if (completions.length > 0) return { kind: "completion", items: completions };
    return null;
  }, [dismissed, ambiguous, token, commandSeatId, catalog, runnable, directory, files, truncated, completions]);
  const itemCount = suggestions === null ? 0 : suggestions.items.length + (suggestions.kind === "mention" ? suggestions.files.length : 0);
  const safeIndex = itemCount === 0 ? 0 : Math.min(activeIndex, itemCount - 1);
  const directTarget = useMemo(() => leadingMention(value, directory), [value, directory]);

  // Live campus spotlight: hovered / highlighted pick first, then the leading @Target.
  const highlighted = suggestions?.kind === "mention" ? suggestions.items[safeIndex] : undefined;
  const spotlightSeatId = hoverSeatId ?? highlighted?.seat.seatId ?? directTarget?.seat.seatId ?? null;
  useEffect(() => {
    const origin = originSeatId && originSeatId !== spotlightSeatId ? { kind: "seat" as const, seatId: originSeatId } : null;
    setMentionTarget(spotlightSeatId, origin);
  }, [spotlightSeatId, originSeatId, setMentionTarget]);
  useEffect(() => () => setMentionTarget(null), [setMentionTarget]);

  const applyValue = useCallback((next: string, nextCaret: number): void => {
    setValue(next);
    setCaret(nextCaret);
    setActiveIndex(0);
    setDismissed(false);
    requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(nextCaret, nextCaret);
    });
  }, []);

  const acceptCommand = useCallback(
    (entry: CommandEntry): void => {
      const args = argumentSpan(value)?.argText ?? "";
      const next = `${entry.nativeSpelling} ${args}`;
      setSelected({ commandId: entry.commandId, catalogRevision: catalog?.catalogRevision ?? 0, spelling: entry.nativeSpelling });
      setAmbiguous(null);
      applyValue(next, next.length);
    },
    [value, catalog, applyValue],
  );

  const acceptMention = useCallback(
    (entry: MentionDirectoryEntry): void => {
      if (token.kind !== "mention") return;
      const next = replaceRange(value, token.start, token.end, `@${entry.handle} `);
      setHoverSeatId(null);
      applyValue(next.value, next.caret);
    },
    [token, value, applyValue],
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
      // Written at once: the panel may have closed while the file dialog was open.
      writeDraft(draft, { text: next.value, mentions: [...readDraft(draft).mentions, ...paths] });
      applyValue(next.value, next.caret);
    },
    [applyValue, draft],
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

  const acceptCompletion = useCallback(
    (candidate: CompletionCandidate): void => {
      const current = argumentSpan(value);
      if (!current) return;
      const start = current.offset + Math.max(0, Math.min(candidate.replaceStart, current.argText.length));
      const end = current.offset + Math.max(0, Math.min(candidate.replaceEnd, current.argText.length));
      const next = replaceRange(value, start, Math.max(start, end), candidate.value);
      setCompletions([]);
      applyValue(next.value, next.caret);
    },
    [value, applyValue],
  );

  const prefill = useCallback(
    (text: string): void => {
      if (ime.composingRef.current) return;
      setSelected(null);
      setAmbiguous(null);
      applyValue(text, text.length);
    },
    [ime.composingRef, applyValue],
  );

  const ready = attachments.files.every(({ state, kind }) => state === "ready" && handover(options, kind) !== "none");
  const empty = value.trim() === "" && attachments.files.length === 0;
  const canSend = ready && !empty;
  const send = useCallback(
    async (asPlainText: boolean): Promise<void> => {
      const written = value;
      const text = written.trim();
      if (!canSend || busyRef.current) return;
      const match = asPlainText ? null : invocation;
      if (match?.kind === "ambiguous") {
        // Same spelling, several commands: the user must pick, never guess.
        setAmbiguous(match.entries);
        setDismissed(false);
        setActiveIndex(0);
        return;
      }
      busyRef.current = true;
      setBusy(true);
      const selection = selected;
      applyValue("", 0);
      setSelected(null);
      let ok: boolean;
      if (match && commandSeatId) {
        const response = await invokeSlashCommand(commandSeatId, match.entry, match.args, match.catalogRevision ?? undefined);
        ok = response !== null && response.kind !== "rejected";
      } else {
        const files = attachments.take();
        const sentFiles = files.flatMap(({ attachment }) => (attachment === null ? [] : [attachment]));
        const mentions = keptMentions(text, picked).map((path) => ({ path }));
        ok = await submitPrompt(target, text, {
          ...(sentFiles.length === 0 ? {} : { attachmentIds: sentFiles.map(({ attachmentId }) => attachmentId) }),
          ...(mentions.length === 0 ? {} : { mentions }),
        }, sentFiles);
        if (!ok) attachments.restore(files);
        else for (const { previewUrl } of files) if (previewUrl !== null) URL.revokeObjectURL(previewUrl);
      }
      busyRef.current = false;
      setBusy(false);
      if (ok) {
        writeDraft(draft, { mentions: [] });
        onSubmitted?.();
        return;
      }
      // Preserve the exact draft (and the explicit pick) unless the user already typed something new.
      if (readDraft(draft).text === "") writeDraft(draft, { text: written });
      setValue((current) => (current === "" ? written : current));
      setSelected((current) => current ?? selection);
    },
    [value, canSend, invocation, selected, applyValue, commandSeatId, invokeSlashCommand, submitPrompt, target, onSubmitted, attachments, picked, draft],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (ime.isComposing(event)) return;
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
            const file = suggestions.files[safeIndex - suggestions.items.length];
            if (pick) acceptMention(pick);
            else if (file) acceptFile(file);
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
    textareaRef,
    value,
    busy,
    suggestions,
    activeIndex: safeIndex,
    setActiveIndex,
    directTarget,
    attachments,
    running,
    promptOptions: options,
    empty,
    canSend,
    wouldInvokeCommand: invocation !== null,
    acceptCommand,
    acceptMention,
    acceptFile,
    acceptCompletion,
    previewMention: setHoverSeatId,
    prefill,
    submit: () => void send(false),
    sendPlain: () => void send(true),
    inputProps: {
      ...ime.compositionHandlers,
      value,
      onChange: (event) => {
        setValue(event.target.value);
        setCaret(event.target.selectionStart);
        setActiveIndex(0);
        setDismissed(false);
        setAmbiguous(null);
        if (!selectionStillApplies(event.target.value, selected)) setSelected(null);
      },
      onKeyDown,
      onPaste: (event) => {
        const files = [...event.clipboardData.files];
        if (!attachments.supported || files.length === 0) return;
        event.preventDefault();
        attachments.add(files);
      },
      onSelect: (event) => setCaret(event.currentTarget.selectionStart),
      onFocus: () => setFocused(true),
      onBlur: () => {
        setFocused(false);
        setHoverSeatId(null);
      },
    },
  };
}

/**
 * Rich quest description editor: auto-growing textarea with `@` (companions + workspace files),
 * `#` (pinned artifacts), and file attachments uploaded as pinned artifacts (via picker, drop, or paste).
 */
import type { ProjectId, WhiteboardArtifact } from "@acr/shared-types";
import { AtSign, Hash, Loader2, Paperclip } from "lucide-react";
import type { ChangeEvent, ClipboardEvent, DragEvent, KeyboardEvent, ReactElement } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { useViewResource } from "../../ui/lib/RetainedView";
import { useImeGuard, useRegisterFocusScope } from "../../hooks";
import { useI18n } from "../../i18n";
import type { MentionDirectoryEntry } from "../../services";
import { DaemonClientError } from "../../services";
import { artifactLimitBytes } from "../../services/fileLimits";
import { useGuildStore, useMentionDirectory } from "../../stores";
import { reportError } from "../../stores/guild/support";
import { cx } from "../../ui";
import { ArtifactSuggestions } from "../inspector/composer/ArtifactSuggestions";
import { detectToken, filterArtifacts, filterMentions, replaceRange } from "../inspector/composer/composerModel";
import { MentionSuggestions } from "../inspector/composer/MentionSuggestions";
import type { ProjectFile } from "../inspector/composer/projectFileSearch";
import { useAutosizeTextarea } from "../inspector/composer/useAutosizeTextarea";
import { useProjectFiles } from "../inspector/composer/useProjectFiles";
import { CaretMenu } from "../shared/CaretMenu";
import { applyText, handleListKey } from "../shared/listEditing";
import type { PendingQuestUpload } from "./QuestAttachmentsStrip";
import { QuestAttachmentsStrip } from "./QuestAttachmentsStrip";
import type { QuestAttachmentRef } from "./questAttachments";
import {
  composeQuestDescription,
  escapeQuestAttachmentLabel,
  inferAttachmentKind,
  splitQuestAttachments,
} from "./questAttachments";

const NO_ARTIFACTS: readonly WhiteboardArtifact[] = Object.freeze([]);

const TOOLBAR_BTN_CLASS =
  "inline-flex size-6 flex-none cursor-pointer items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-vellum hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50";

function escapeMarkdownLabel(label: string): string {
  return label.replace(/[[\]]/g, (char) => `\\${char}`);
}

function encodeAcrFilePath(relPath: string): string {
  return relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment).replace(/[()]/g, (char) => (char === "(" ? "%28" : "%29")))
    .join("/");
}

async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function fallbackUploadFileName(file: File): string {
  const trimmed = file.name.trim();
  if (trimmed) return trimmed;
  const subtype = file.type.split("/")[1]?.split(";")[0]?.replace(/[^a-z0-9]/gi, "") || "bin";
  return `pasted-${Date.now()}.${subtype}`;
}

export interface QuestDescriptionEditorProps {
  id?: string;
  projectId: ProjectId;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  maxLength?: number;
  placeholder?: string;
  ariaLabel?: string;
  onSubmit?: () => void;
  onCancel?: () => void;
  onUploadingChange?: (uploading: boolean) => void;
  className?: string;
}

export function QuestDescriptionEditor({
  id,
  projectId,
  value,
  onChange,
  disabled = false,
  maxLength = 8000,
  placeholder,
  ariaLabel,
  onSubmit,
  onCancel,
  onUploadingChange,
  className,
}: QuestDescriptionEditorProps): ReactElement {
  const { t } = useI18n();
  const listId = useId();
  const ime = useImeGuard();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  const directory = useMentionDirectory();
  const pinned = useGuildStore((state) => state.whiteboardsByProject[projectId]?.artifacts);
  const refreshWhiteboard = useGuildStore((state) => state.refreshWhiteboard);
  const pinUploadedArtifact = useGuildStore((state) => state.pinUploadedArtifact);
  const canAttach = useGuildStore((state) => state.capabilities.desktopAuthority);

  const [caret, setCaret] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [explicitArtifactOpen, setExplicitArtifactOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [pendingUploads, setPendingUploads] = useState<PendingQuestUpload[]>([]);
  const [dragOver, setDragOver] = useState(false);

  const [editorState, setEditorState] = useState(() => {
    const parsed = splitQuestAttachments(value);
    return {
      syncedValue: value,
      bodyText: parsed.bodyText,
      attachments: parsed.attachments,
    };
  });
  if (editorState.syncedValue !== value) {
    const parsed = splitQuestAttachments(value);
    setEditorState({
      syncedValue: value,
      bodyText: parsed.bodyText,
      attachments: parsed.attachments,
    });
  }
  const { bodyText, attachments } = editorState;
  const bodyRef = useRef(bodyText);
  bodyRef.current = bodyText;
  const attachmentsRef = useRef<readonly QuestAttachmentRef[]>(attachments);
  attachmentsRef.current = attachments;
  const caretRef = useRef(caret);
  caretRef.current = caret;
  const mountedRef = useRef(true);
  const pendingUrlsRef = useRef<Set<string>>(new Set());
  const onUploadingChangeRef = useRef(onUploadingChange);
  onUploadingChangeRef.current = onUploadingChange;

  useViewResource(() => {
    mountedRef.current = true;
    const urls = pendingUrlsRef.current;
    return () => {
      mountedRef.current = false;
      onUploadingChangeRef.current?.(false);
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  const isUploading = uploadingCount > 0;
  useEffect(() => {
    onUploadingChangeRef.current?.(isUploading);
  }, [isUploading]);

  useRegisterFocusScope("composer", focused);
  useAutosizeTextarea(textareaRef, bodyText);

  const podDirectory = useMemo(
    () => directory.filter((entry) => entry.seat.projectId === projectId),
    [directory, projectId],
  );

  const token = useMemo(() => detectToken(bodyText, caret), [bodyText, caret]);
  const mentionActive = token.kind === "mention" && !dismissed && !disabled;
  const artifactActive = token.kind === "artifact" && !dismissed && !disabled;

  const { items: files, truncated } = useProjectFiles(projectId, null, mentionActive ? token.query : null);

  useEffect(() => {
    if (artifactActive && pinned === undefined) {
      void refreshWhiteboard(projectId);
    }
  }, [artifactActive, pinned, projectId, refreshWhiteboard]);

  useEffect(() => {
    if (token.kind !== "artifact") {
      setExplicitArtifactOpen(false);
    }
  }, [token.kind]);

  const mentionAgents = useMemo(
    () => (mentionActive ? filterMentions(podDirectory, token.query) : []),
    [mentionActive, podDirectory, token],
  );
  const artifactItems = useMemo(
    () => (artifactActive ? filterArtifacts(pinned ?? NO_ARTIFACTS, token.query) : []),
    [artifactActive, pinned, token],
  );

  const showMentions = mentionActive && (mentionAgents.length > 0 || files.length > 0 || truncated);
  const showArtifacts =
    artifactActive && (explicitArtifactOpen || (pinned !== undefined && pinned.length > 0));
  const open = showMentions || showArtifacts;
  const itemCount = showMentions ? mentionAgents.length + files.length : showArtifacts ? artifactItems.length : 0;
  const safeIndex = itemCount === 0 ? 0 : Math.min(activeIndex, itemCount - 1);
  const uploading = uploadingCount > 0;

  const placeCaret = useCallback((nextCaret: number): void => {
    caretRef.current = nextCaret;
    setCaret(nextCaret);
    requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(nextCaret, nextCaret);
    });
  }, []);

  const emitCombined = useCallback(
    (nextBody: string, nextAttachments: readonly QuestAttachmentRef[], nextCaret: number, keepDismissed = false): boolean => {
      const composed = composeQuestDescription(nextBody, nextAttachments);
      if (composed.length > maxLength) return false;
      const boundedCaret = Math.min(nextCaret, nextBody.length);
      const nextAttachmentList = [...nextAttachments];
      bodyRef.current = nextBody;
      attachmentsRef.current = nextAttachmentList;
      caretRef.current = boundedCaret;
      setEditorState({
        syncedValue: composed,
        bodyText: nextBody,
        attachments: nextAttachmentList,
      });
      onChange(composed);
      setCaret(boundedCaret);
      setDismissed(keepDismissed);
      setActiveIndex(0);
      return true;
    },
    [maxLength, onChange],
  );

  const applyEdit = useCallback(
    (nextBody: string, nextCaret: number, keepDismissed = false): void => {
      const currentAttachments = attachmentsRef.current;
      const serializedAttachmentsLen = composeQuestDescription("", currentAttachments).length;
      const budget = Math.max(0, maxLength - (serializedAttachmentsLen > 0 ? serializedAttachmentsLen + 2 : 0));
      const boundedBody = nextBody.length > budget ? nextBody.slice(0, budget) : nextBody;
      emitCombined(boundedBody, currentAttachments, nextCaret, keepDismissed);
    },
    [emitCombined, maxLength],
  );

  const insertTokenText = useCallback(
    (insert: string, range?: { start: number; end: number }): void => {
      const current = bodyRef.current;
      const start = range ? range.start : caretRef.current;
      const end = range ? range.end : caretRef.current;
      const next = replaceRange(current, start, end, insert);
      if (composeQuestDescription(next.value, attachmentsRef.current).length > maxLength || !textareaRef.current) return;
      // Typed into the field, so Ctrl+Z takes it back.
      applyText(textareaRef.current, next.value, next.caret);
    },
    [maxLength],
  );

  const acceptMention = useCallback(
    (entry: MentionDirectoryEntry): void => {
      if (token.kind !== "mention") return;
      insertTokenText(`@${entry.handle} `, { start: token.start, end: token.end });
    },
    [insertTokenText, token],
  );

  const acceptFile = useCallback(
    (file: ProjectFile): void => {
      if (token.kind !== "mention") return;
      const link = `[${escapeMarkdownLabel(file.name)}](acr://file/${encodeAcrFilePath(file.path)}) `;
      insertTokenText(link, { start: token.start, end: token.end });
    },
    [insertTokenText, token],
  );

  const appendAttachment = useCallback(
    (ref: QuestAttachmentRef, nextBody = bodyRef.current, nextCaret = caretRef.current): boolean => {
      const current = attachmentsRef.current;
      const alreadyAttached = current.some((item) => item.artifactId === ref.artifactId);
      const nextAttachments = alreadyAttached ? current : [...current, ref];
      return emitCombined(nextBody, nextAttachments, nextCaret, true);
    },
    [emitCombined],
  );

  const removeAttachment = useCallback(
    (artifactId: string): void => {
      const nextAttachments = attachmentsRef.current.filter((item) => item.artifactId !== artifactId);
      emitCombined(bodyRef.current, nextAttachments, caretRef.current, true);
    },
    [emitCombined],
  );

  const acceptArtifact = useCallback(
    (artifact: WhiteboardArtifact): void => {
      if (token.kind !== "artifact") return;
      const stripped = replaceRange(bodyRef.current, token.start, token.end, "");
      const ok = appendAttachment(
        { artifactId: artifact.artifactId, label: artifact.title },
        stripped.value,
        stripped.caret,
      );
      if (!ok) {
        reportError(
          new DaemonClientError(
            "INVALID_INPUT",
            t("whiteboard.quests.editor.descriptionFull", { name: artifact.title }),
          ),
        );
        return;
      }
      setExplicitArtifactOpen(false);
      placeCaret(stripped.caret);
    },
    [appendAttachment, placeCaret, t, token],
  );

  const insertTrigger = useCallback(
    (trigger: "@" | "#"): void => {
      const field = textareaRef.current;
      if (disabled || !field) return;
      const current = bodyRef.current;
      const at = Math.min(Math.max(0, caretRef.current), current.length);
      const before = current.slice(0, at);
      const insert = before === "" || /\s$/u.test(before) ? trigger : ` ${trigger}`;
      const next = replaceRange(current, at, at, insert);
      if (composeQuestDescription(next.value, attachmentsRef.current).length > maxLength) return;
      if (trigger === "#") {
        setExplicitArtifactOpen(true);
        if (pinned === undefined) void refreshWhiteboard(projectId);
      }
      applyText(field, next.value, next.caret);
    },
    [disabled, maxLength, pinned, projectId, refreshWhiteboard],
  );

  const uploadFiles = useCallback(
    async (picked: readonly File[]): Promise<void> => {
      if (disabled || picked.length === 0) return;
      if (!canAttach) {
        reportError(new DaemonClientError("UNAVAILABLE_ON_REMOTE", t("whiteboard.quests.editor.attachUnavailable")));
        return;
      }
      setUploadingCount((count) => count + picked.length);
      try {
        for (const file of picked) {
          const fileName = fallbackUploadFileName(file);
          const maxBytes = artifactLimitBytes(useGuildStore.getState().settings);
          if (file.size > maxBytes) {
            reportError(
              new DaemonClientError(
                "INVALID_INPUT",
                t("whiteboard.quests.editor.fileTooLarge", { name: fileName, max: Math.round(maxBytes / 1024 / 1024) }),
              ),
            );
            continue;
          }
          // Pre-check remaining space before pinning so we don't leave an unlinked orphan artifact.
          const escapedLabel = escapeQuestAttachmentLabel(fileName);
          const preSerialized = composeQuestDescription(bodyRef.current, attachmentsRef.current);
          const estimatedLinkLen = `[${escapedLabel}](acr://artifact/)`.length + 44;
          if (preSerialized.length + estimatedLinkLen > maxLength) {
            reportError(
              new DaemonClientError(
                "INVALID_INPUT",
                t("whiteboard.quests.editor.descriptionFull", { name: fileName }),
              ),
            );
            continue;
          }
          const kind = inferAttachmentKind(file.type, fileName);
          const previewUrl = kind === "image" ? URL.createObjectURL(file) : null;
          if (previewUrl) pendingUrlsRef.current.add(previewUrl);
          const pendingId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          if (mountedRef.current) {
            setPendingUploads((prev) => [...prev, { id: pendingId, name: fileName, kind, previewUrl }]);
          }
          try {
            let bytesBase64: string;
            try {
              bytesBase64 = await fileToBase64(file);
            } catch (error) {
              reportError(error);
              continue;
            }
            const artifact = await pinUploadedArtifact({
              projectId,
              fileName,
              ...(file.type ? { mimeType: file.type } : {}),
              bytesBase64,
              title: fileName,
            });
            if (!artifact || !mountedRef.current) continue;
            const added = appendAttachment({ artifactId: artifact.artifactId, label: fileName });
            if (!added) {
              reportError(
                new DaemonClientError(
                  "INVALID_INPUT",
                  t("whiteboard.quests.editor.descriptionFull", { name: fileName }),
                ),
              );
            }
          } finally {
            if (previewUrl) {
              URL.revokeObjectURL(previewUrl);
              pendingUrlsRef.current.delete(previewUrl);
            }
            if (mountedRef.current) {
              setPendingUploads((prev) => prev.filter((item) => item.id !== pendingId));
            }
          }
        }
      } finally {
        if (mountedRef.current) {
          setUploadingCount((count) => Math.max(0, count - picked.length));
        }
      }
    },
    [appendAttachment, canAttach, disabled, maxLength, pinUploadedArtifact, projectId, t],
  );

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const picked = event.target.files ? [...event.target.files] : [];
    event.target.value = "";
    if (picked.length > 0) void uploadFiles(picked);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const pastedFiles = [...event.clipboardData.files];
    if (pastedFiles.length === 0) return;
    event.preventDefault();
    void uploadFiles(pastedFiles);
  };

  const hasDraggedFiles = (event: DragEvent<HTMLDivElement>): boolean =>
    Array.from(event.dataTransfer.types).includes("Files");

  const handleDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    if (disabled || !hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (disabled || !hasDraggedFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = canAttach ? "copy" : "none";
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (disabled || !hasDraggedFiles(event)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    dragDepthRef.current = 0;
    setDragOver(false);
    const dropped = [...event.dataTransfer.files];
    if (disabled || dropped.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    void uploadFiles(dropped);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (ime.isComposing(event)) return;
    if (open && itemCount > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((safeIndex + step + itemCount) % itemCount);
        return;
      }
      const acceptKey =
        event.key === "Tab" ||
        (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey);
      if (acceptKey) {
        event.preventDefault();
        if (showMentions) {
          const agent = mentionAgents[safeIndex];
          const file = files[safeIndex - mentionAgents.length];
          if (agent) acceptMention(agent);
          else if (file) acceptFile(file);
        } else if (showArtifacts) {
          const artifact = artifactItems[safeIndex];
          if (artifact) acceptArtifact(artifact);
        }
        return;
      }
    }
    if (handleListKey(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (open) {
        setDismissed(true);
        setExplicitArtifactOpen(false);
      } else if (!isUploading) {
        onCancel?.();
      }
      return;
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!isUploading) onSubmit?.();
    }
  };

  return (
    <div
      className={cx(
        "relative flex flex-col rounded-xl border-2 bg-parchment-elevated transition-colors focus-within:ring-[3px] focus-within:ring-sky/40",
        dragOver ? "border-sky bg-sky/8" : "border-gold focus-within:border-gold-deep",
        className,
      )}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {open ? (
        <CaretMenu input={textareaRef}>
          {showMentions ? (
            <MentionSuggestions
              listId={listId}
              items={mentionAgents}
              files={files}
              truncated={truncated}
              activeIndex={safeIndex}
              onHover={(hovered) => setActiveIndex(hovered)}
              onPick={acceptMention}
              onPickFile={acceptFile}
            />
          ) : null}
          {showArtifacts ? (
            <ArtifactSuggestions
              listId={listId}
              items={artifactItems}
              activeIndex={safeIndex}
              onHover={(hovered) => setActiveIndex(hovered)}
              onPick={acceptArtifact}
            />
          ) : null}
        </CaretMenu>
      ) : null}
      <textarea
        ref={textareaRef}
        id={id}
        rows={2}
        value={bodyText}
        maxLength={maxLength}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && itemCount > 0 ? `${listId}-${safeIndex}` : undefined}
        placeholder={placeholder ?? t("whiteboard.quests.descriptionPlaceholder")}
        onChange={(event) => applyEdit(event.target.value, event.target.selectionStart)}
        onSelect={(event) => {
          const pos = event.currentTarget.selectionStart;
          caretRef.current = pos;
          setCaret(pos);
        }}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        {...ime.compositionHandlers}
        className="pcr-scroll max-h-[16rem] min-h-[3.75rem] w-full resize-none overflow-y-auto rounded-t-[calc(var(--radius-xl)-2px)] bg-transparent px-2.5 py-1.5 text-[12.5px] leading-relaxed text-ink outline-none placeholder:text-ink-muted disabled:opacity-60"
      />
      <QuestAttachmentsStrip
        projectId={projectId}
        attachments={attachments}
        pendingUploads={pendingUploads}
        editable
        disabled={disabled}
        onRemove={removeAttachment}
        className="border-t border-gold/25 px-2 py-1.5"
      />
      <div className="flex items-center gap-1 border-t border-gold/30 px-1.5 py-1">
        <button
          type="button"
          disabled={disabled}
          aria-label={t("whiteboard.quests.editor.mention")}
          title={t("whiteboard.quests.editor.mention")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => insertTrigger("@")}
          className={TOOLBAR_BTN_CLASS}
        >
          <AtSign size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          disabled={disabled}
          aria-label={t("whiteboard.quests.editor.artifact")}
          title={t("whiteboard.quests.editor.artifact")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => insertTrigger("#")}
          className={TOOLBAR_BTN_CLASS}
        >
          <Hash size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          disabled={disabled || uploading || !canAttach}
          aria-label={t("whiteboard.quests.editor.attach")}
          title={canAttach ? t("whiteboard.quests.editor.attach") : t("whiteboard.quests.editor.attachUnavailable")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => fileInputRef.current?.click()}
          className={TOOLBAR_BTN_CLASS}
        >
          {uploading ? (
            <Loader2 size={13} aria-hidden="true" className="animate-spin text-sky-deep" />
          ) : (
            <Paperclip size={13} aria-hidden="true" />
          )}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          tabIndex={-1}
          aria-hidden="true"
          onChange={handleFileInputChange}
          className="sr-only"
        />
        {uploading ? (
          <span role="status" className="ms-1 text-[11px] font-semibold text-sky-deep">
            {t("whiteboard.quests.editor.uploading")}
          </span>
        ) : dragOver ? (
          <span className="ms-1 text-[11px] font-semibold text-sky-deep">
            {t("whiteboard.quests.editor.dropHint")}
          </span>
        ) : null}
      </div>
    </div>
  );
}

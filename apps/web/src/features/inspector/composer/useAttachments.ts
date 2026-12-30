/**
 * Files of one draft: added by picking, pasting or dropping, held by the daemon until the prompt is sent.
 * On the desktop, a picked or dropped file inside the agent's own project becomes an `@path` mention instead
 * of a copy, so the agent edits the real file.
 */
import type { PickedPromptFiles, PromptAttachment, PromptFilesTarget } from "@acr/shared-types";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import type { TranslationKey } from "../../../i18n";
import { translateCurrent } from "../../../i18n";
import { randomId, rejectionMessage, toDaemonClientError } from "../../../services";
import type { AttachmentLimits } from "../../../services/fileLimits";
import { attachmentLimits } from "../../../services/fileLimits";
import { useGuildStore } from "../../../stores";
import { getClient } from "../../../stores/guild/support";
import { pushToast } from "../../../ui";
import type { DraftFile, RefusedFile } from "./attachmentModel";
import { guessKind, sortFiles } from "./attachmentModel";
import { readDraft, subscribeDrafts, writeDraft } from "./drafts";
import { updateStashedDraftFile } from "./promptHistory";
import { postPromptDrop } from "./webview2";

export type DraftFileUploadSettlement =
  | { ok: true; attachment: PromptAttachment }
  | { ok: false; errorMessage: string };

/**
 * Applies an asynchronous upload completion or failure to `fileKey` in either the active draft
 * or its stashed full draft (if the draft was stashed while the upload was still in flight).
 * Only calls `discard` when the file is no longer present in either active or stashed drafts.
 */
export function settleDraftFileUpload(
  draftKey: string,
  fileKey: string,
  result: DraftFileUploadSettlement,
  discard: (attachment: PromptAttachment) => void,
): void {
  const apply = (item: DraftFile): DraftFile =>
    result.ok
      ? {
          ...item,
          name: result.attachment.name,
          kind: result.attachment.kind,
          sizeBytes: result.attachment.sizeBytes,
          state: "ready",
          attachment: result.attachment,
        }
      : { ...item, state: "failed", error: result.errorMessage };

  const activeFiles = readDraft(draftKey).files;
  if (activeFiles.some((item) => item.key === fileKey)) {
    writeDraft(draftKey, { files: activeFiles.map((item) => (item.key === fileKey ? apply(item) : item)) });
    return;
  }
  if (updateStashedDraftFile(draftKey, fileKey, apply)) {
    return;
  }
  if (result.ok) {
    discard(result.attachment);
  }
}

const REFUSED: Readonly<Record<RefusedFile["reason"], TranslationKey>> = {
  empty: "composer.files.empty",
  too_large: "composer.files.tooLarge",
  too_many: "composer.files.tooMany",
  too_much: "composer.files.tooMuch",
};

export interface Attachments {
  supported: boolean;
  files: readonly DraftFile[];
  adding: boolean;
  ready: readonly PromptAttachment[];
  /** Files from the clipboard, or a drop with no desktop route: always copies. */
  add: (files: readonly File[]) => void;
  /** Files dropped on the composer: on the desktop project files become mentions and others copies; a refused drop is reported. */
  drop: (files: readonly File[]) => void;
  /** The system's own file dialog; a file input where there is none. */
  pick: () => void;
  remove: (key: string) => void;
  /** Takes the files out of the draft for sending. Give them back with `restore` when sending fails. */
  take: () => readonly DraftFile[];
  restore: (files: readonly DraftFile[]) => void;
}

function report(refused: readonly RefusedFile[], { count, fileBytes, totalBytes }: AttachmentLimits): void {
  const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);
  for (const { name, reason } of refused.slice(0, 3)) {
    pushToast({ tone: "warning", title: name, message: translateCurrent(REFUSED[reason], { max: mb(fileBytes), total: mb(totalBytes), count }) });
  }
}

export interface AttachmentOptions {
  /** Where picked and dropped files may stay in place as mentions; null copies everything. */
  target: PromptFilesTarget | null;
  /** Puts the mentions of files that stay in place into the draft. */
  onMentions: (paths: readonly string[]) => void;
}

/**
 * Active DOM-mounted browser file picker kept alive with a strong reference until the user
 * picks files or cancels. iPadOS / iOS WebKit frequently drops `change` events or refuses to open
 * the picker for detached `document.createElement("input")` nodes or `display: none` inputs.
 */
let activeBrowserFilePicker: { input: HTMLInputElement; cleanup: () => void } | null = null;

function openBrowserFilePicker(onPicked: (files: File[]) => void): void {
  activeBrowserFilePicker?.cleanup();
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.tabIndex = -1;
  input.setAttribute("aria-hidden", "true");
  Object.assign(input.style, {
    position: "fixed",
    left: "-9999px",
    top: "0",
    width: "1px",
    height: "1px",
    opacity: "0",
    pointerEvents: "none",
  });

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    input.removeEventListener("change", handleChange);
    input.removeEventListener("cancel", cleanup);
    if (activeBrowserFilePicker?.input === input) activeBrowserFilePicker = null;
    input.remove();
  };
  const handleChange = (): void => {
    const picked = [...(input.files ?? [])];
    cleanup();
    if (picked.length > 0) onPicked(picked);
  };

  input.addEventListener("change", handleChange, { once: true });
  input.addEventListener("cancel", cleanup, { once: true });
  document.body.appendChild(input);
  activeBrowserFilePicker = { input, cleanup };
  input.click();
}

export function useAttachments(enabled: boolean, draft: string, { target, onMentions }: AttachmentOptions): Attachments {
  const supported = useGuildStore((state) => state.capabilities.promptAttachments) && enabled;
  const nativeDrops = useGuildStore((state) => state.capabilities.promptDropPaths);
  const desktopAuthority = useGuildStore((state) => state.capabilities.desktopAuthority);
  const mode = useGuildStore((state) => state.transportMode);
  const readFiles = () => readDraft(draft).files;
  const files = useSyncExternalStore(subscribeDrafts, readFiles, readFiles);
  const settings = useGuildStore((state) => state.settings);
  const limits = useMemo(() => attachmentLimits(settings, mode === "companion" && !desktopAuthority), [settings, mode, desktopAuthority]);

  const current = useCallback((): readonly DraftFile[] => readDraft(draft).files, [draft]);
  const change = useCallback((next: (files: readonly DraftFile[]) => readonly DraftFile[]): void => writeDraft(draft, { files: next(readDraft(draft).files) }), [draft]);

  const discard = useCallback((attachment: PromptAttachment): void => {
    // Best effort: the daemon removes unused files by itself.
    void getClient().removePromptAttachment(attachment.attachmentId).catch(() => undefined);
  }, []);

  const add = useCallback(
    (added: readonly File[]): void => {
      if (!supported || added.length === 0) return;
      const { take, refused } = sortFiles(current(), added, limits);
      report(refused, limits);
      for (const file of take) {
        const key = randomId("file");
        const kind = guessKind(file.type, file.name);
        const pendingFile: DraftFile = { key, name: file.name, kind, sizeBytes: file.size, state: "adding", attachment: null, previewUrl: kind === "image" ? URL.createObjectURL(file) : null, error: null };
        change((now) => [...now, pendingFile]);
        void file
          .arrayBuffer()
          .then((buffer) => getClient().addPromptAttachment({ name: file.name, bytes: new Uint8Array(buffer) }))
          .then(
            (attachment) => settleDraftFileUpload(draft, key, { ok: true, attachment }, discard),
            (error: unknown) => {
              const message = rejectionMessage(toDaemonClientError(error));
              settleDraftFileUpload(draft, key, { ok: false, errorMessage: message }, discard);
              pushToast({ tone: "danger", title: translateCurrent("composer.files.addFailed"), message: `${file.name}: ${message}` });
            },
          );
      }
    },
    [supported, limits, change, current, discard, draft],
  );

  /** A pick or desktop drop the daemon refused as a whole, for example one file too large. */
  const failed = useCallback((message: string): void => {
    pushToast({ tone: "danger", title: translateCurrent("composer.files.addFailed"), message });
  }, []);

  /** A pick or desktop drop: copies join the strip, project files become mentions, folders from outside are refused. */
  const settle = useCallback(
    (picked: PickedPromptFiles): void => {
      const { take, refused } = sortFiles(current(), picked.attachments.map((attachment) => ({ name: attachment.name, size: attachment.sizeBytes, attachment })), limits);
      report(refused, limits);
      for (const item of picked.attachments) if (!take.some(({ attachment }) => attachment === item)) discard(item);
      change((now) => [
        ...now,
        ...take.map(({ attachment }): DraftFile => ({ key: randomId("file"), name: attachment.name, kind: attachment.kind, sizeBytes: attachment.sizeBytes, state: "ready", attachment, previewUrl: null, error: null })),
      ]);
      for (const { name } of picked.refused.slice(0, 3)) pushToast({ tone: "warning", title: name, message: translateCurrent("composer.files.folder") });
      if (picked.mentions.length > 0) onMentions(picked.mentions.map(({ path }) => path));
    },
    [current, limits, discard, change, onMentions],
  );

  const drop = useCallback(
    (dropped: readonly File[]): void => {
      if (!supported || dropped.length === 0) return;
      // Posted at once, while the drop's files are still live.
      const dropId = nativeDrops && target !== null ? postPromptDrop(dropped) : null;
      if (dropId === null) {
        add(dropped);
        return;
      }
      void getClient()
        .takeDroppedPromptFiles(dropId, target)
        .then(settle, (error: unknown) => {
          const failure = toDaemonClientError(error);
          // Only when the desktop never got the files are they copied instead; a file it refused is not read another way.
          if (failure.code === "INVALID_INPUT" || failure.code === "SERVICE_UNAVAILABLE") add(dropped);
          else failed(failure.message);
        });
    },
    [supported, nativeDrops, target, add, settle, failed],
  );

  const pick = useCallback((): void => {
    if (!supported) return;
    if (mode === "companion") {
      openBrowserFilePicker(add);
      return;
    }
    void getClient()
      .pickPromptFiles(target)
      .then(settle, (error: unknown) => failed(rejectionMessage(toDaemonClientError(error))));
  }, [supported, mode, add, target, settle, failed]);

  const remove = useCallback(
    (key: string): void => {
      const file = current().find((item) => item.key === key);
      if (!file) return;
      if (file.previewUrl !== null) URL.revokeObjectURL(file.previewUrl);
      if (file.attachment !== null) discard(file.attachment);
      change((now) => now.filter((item) => item.key !== key));
    },
    [change, current, discard],
  );

  const take = useCallback((): readonly DraftFile[] => {
    const taken = current();
    change(() => []);
    return taken;
  }, [change, current]);

  const restore = useCallback((back: readonly DraftFile[]): void => change((now) => [...back, ...now]), [change]);

  return {
    supported,
    files,
    adding: files.some(({ state }) => state === "adding"),
    ready: files.flatMap(({ attachment }) => (attachment === null ? [] : [attachment])),
    add,
    drop,
    pick,
    remove,
    take,
    restore,
  };
}

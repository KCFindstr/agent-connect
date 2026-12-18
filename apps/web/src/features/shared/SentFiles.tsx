/** Files that went out with a prompt, shown with a queued prompt or a chat message. */
import type { AttachmentKind, PromptAttachment } from "@acr/shared-types";
import { File, FileAudio, FileImage, FileText, FileVideo } from "lucide-react";
import type { MouseEvent, ReactElement } from "react";
import { useEffect, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { cx, pushToast } from "../../ui";
import {
  isAttachmentPreviewableInApp,
  PromptAttachmentPreviewModal,
} from "../workbench/PromptAttachmentViewerPane";
import { formatBytes } from "./format";
import { openRichContextMenu } from "./RichContextMenu";
import { canOpenPromptAttachmentExternally } from "./richMenu";

const ICON: Readonly<Record<AttachmentKind, typeof File>> = { image: FileImage, audio: FileAudio, video: FileVideo, pdf: FileText, text: FileText, other: File };

export const FILE_CARD = "flex min-w-0 max-w-[17rem] items-center gap-2 rounded-xl border-[1.5px] bg-parchment-elevated p-1 pe-2";

export function FileThumb({ kind, url }: { kind: AttachmentKind; url: string | null }): ReactElement {
  const Icon = ICON[kind];
  const [broken, setBroken] = useState<string | null>(null);
  return url === null || url === broken ? (
    <span className="grid size-9 flex-none place-items-center rounded-lg bg-vellum text-ink-soft">
      <Icon size={18} aria-hidden="true" />
    </span>
  ) : (
    <img src={url} alt="" onError={() => setBroken(url)} className="size-9 flex-none rounded-lg object-cover" />
  );
}

/** A picture the daemon holds, as an object URL. */
function usePicture(attachment: PromptAttachment, enabled: boolean): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const { attachmentId, mime, available } = attachment;
  useEffect(() => {
    if (!enabled || !available) return undefined;
    let made: string | null = null;
    let cancelled = false;
    void getClient()
      .readPromptAttachment(attachmentId)
      .then(({ bytes }) => {
        if (cancelled) return;
        made = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
        setUrl(made);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (made !== null) URL.revokeObjectURL(made);
    };
  }, [attachmentId, mime, available, enabled]);
  return url;
}

function SentFile({ attachment }: { attachment: PromptAttachment }): ReactElement {
  const { t, locale } = useI18n();
  const url = usePicture(attachment, attachment.kind === "image");
  const workbenchHosted = useUiStore((state) => state.workbenchHosted);
  const canOpenExternally =
    useGuildStore((state) => canOpenPromptAttachmentExternally(state.transportMode, state.capabilities.desktopAuthority)) &&
    attachment.available;
  const previewable = attachment.available && isAttachmentPreviewableInApp(attachment);
  const canOpen = previewable || canOpenExternally;
  const [modalOpen, setModalOpen] = useState(false);

  const preview = (beside: boolean): void => {
    if (workbenchHosted) {
      useUiStore.getState().openWorkbenchTab(
        {
          kind: "attachment",
          title: attachment.name,
          attachmentId: attachment.attachmentId,
          attachmentMime: attachment.mime,
          attachmentSizeBytes: attachment.sizeBytes,
        },
        { preview: !beside, openBeside: beside },
      );
      return;
    }
    setModalOpen(true);
  };

  const open = (event: MouseEvent<HTMLButtonElement>): void => {
    if (previewable) {
      preview(event.shiftKey);
      return;
    }
    void getClient()
      .openPromptAttachment(attachment.attachmentId)
      .catch((error: unknown) =>
        pushToast({ tone: "warning", title: attachment.name, message: toDaemonClientError(error).message }),
      );
  };
  return (
    <li className="min-w-0" onContextMenu={(event) => openRichContextMenu(event, { kind: "attachment", attachment, previewable, onPreview: () => preview(false) })}>
      <button
        type="button"
        disabled={!canOpen}
        title={attachment.available ? t("composer.files.open", { name: attachment.name }) : t("composer.files.gone")}
        onClick={open}
        className={cx(FILE_CARD, "border-gold/50 text-start enabled:cursor-pointer enabled:hover:border-gold-deep focus-visible:outline-2 focus-visible:outline-sky disabled:cursor-default", !attachment.available && "opacity-60")}
      >
        <FileThumb kind={attachment.kind} url={url} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[12.5px] font-bold text-ink">{attachment.name}</span>
          <span className="truncate text-[11px] text-ink-muted">{attachment.available ? formatBytes(locale, attachment.sizeBytes) : t("composer.files.gone")}</span>
        </span>
      </button>
      {modalOpen ? (
        <PromptAttachmentPreviewModal attachment={attachment} open={modalOpen} onClose={() => setModalOpen(false)} />
      ) : null}
    </li>
  );
}

export function SentFiles({ attachments, className }: { attachments: readonly PromptAttachment[]; className?: string }): ReactElement | null {
  const { t } = useI18n();
  if (attachments.length === 0) return null;
  return (
    <ul aria-label={t("composer.files.label")} className={cx("flex min-w-0 flex-wrap gap-1.5", className)}>
      {attachments.map((attachment) => (
        <SentFile key={attachment.attachmentId} attachment={attachment} />
      ))}
    </ul>
  );
}

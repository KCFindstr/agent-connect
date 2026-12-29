/** Files that went out with a prompt, shown with a queued prompt or a chat message. */
import type { PromptAttachment } from "@acr/shared-types";
import type { MouseEvent, ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { rejectionMessage, toDaemonClientError } from "../../services";
import { useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { cx, pushToast } from "../../ui";
import {
  isAttachmentPreviewableInApp,
  PromptAttachmentPreviewModal,
} from "../workbench/PromptAttachmentViewerPane";
import { FILE_CARD, FileCardBody } from "./FileCard";
import { useThumbnail } from "./useThumbnail";
import { formatBytes } from "./format";
import { openRichContextMenu } from "./RichContextMenu";
import { canOpenPromptAttachmentExternally } from "./richMenu";

function SentFile({ attachment }: { attachment: PromptAttachment }): ReactElement {
  const { t, locale } = useI18n();
  const url = useThumbnail(
    attachment.kind === "image" && attachment.available ? `attachment:${attachment.attachmentId}` : null,
    attachment.mime,
    (client) => client.readPromptAttachment(attachment.attachmentId),
  );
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
        pushToast({ tone: "warning", title: attachment.name, message: rejectionMessage(toDaemonClientError(error)) }),
      );
  };
  return (
    <li className="min-w-0" data-touch-menu="" onContextMenu={(event) => openRichContextMenu(event, { kind: "attachment", attachment, previewable, onPreview: () => preview(false) })}>
      <button
        type="button"
        disabled={!canOpen}
        title={attachment.available ? t("composer.files.open", { name: attachment.name }) : t("composer.files.gone")}
        onClick={open}
        className={cx(FILE_CARD, "border-gold/50 text-start enabled:cursor-pointer enabled:hover:border-gold-deep focus-visible:outline-2 focus-visible:outline-sky disabled:cursor-default", !attachment.available && "opacity-60")}
      >
        <FileCardBody
          mime={attachment.mime}
          name={attachment.name}
          url={url}
          detail={attachment.available ? formatBytes(locale, attachment.sizeBytes) : t("composer.files.gone")}
        />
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

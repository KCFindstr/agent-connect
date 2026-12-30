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
import { thumbnailFits, useThumbnail } from "./useThumbnail";
import { formatBytes } from "./format";
import { RichMenuButton, openRichContextMenu } from "./RichContextMenu";
import type { RichMenuTarget } from "./richMenu";
import { canOpenPromptAttachmentExternally } from "./richMenu";

function SentFile({ attachment }: { attachment: PromptAttachment }): ReactElement {
  const { t, locale } = useI18n();
  const fits = useGuildStore((state) => thumbnailFits(state.settings, attachment.sizeBytes));
  const url = useThumbnail(
    attachment.kind === "image" && attachment.available && fits ? `attachment:${attachment.attachmentId}` : null,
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
  const menuTarget: RichMenuTarget = { kind: "attachment", attachment, previewable, onPreview: () => preview(false) };
  return (
    <li className="min-w-0" data-touch-menu="" onContextMenu={(event) => openRichContextMenu(event, menuTarget)}>
      <div className={cx(FILE_CARD, "relative border-gold/50", canOpen && "hover:border-gold-deep", !attachment.available && "opacity-60")}>
        {/* Its click area is the whole card; the menu button sits above it. */}
        <button
          type="button"
          disabled={!canOpen}
          title={attachment.available ? t("composer.files.open", { name: attachment.name }) : t("composer.files.gone")}
          onClick={open}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-start outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:outline-2 focus-visible:after:outline-sky disabled:cursor-default"
        >
          <FileCardBody
            mime={attachment.mime}
            name={attachment.name}
            url={url}
            detail={attachment.available ? formatBytes(locale, attachment.sizeBytes) : t("composer.files.gone")}
          />
        </button>
        <span className="relative -me-1 flex-none empty:hidden">
          <RichMenuButton target={menuTarget} omit={["openPreview"]} />
        </span>
      </div>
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

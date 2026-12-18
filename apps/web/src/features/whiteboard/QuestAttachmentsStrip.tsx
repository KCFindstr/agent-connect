/**
 * Chat-style attachment preview card strip for Whiteboard quests (both display cards and inline edit/create mode).
 * Reuses `FILE_CARD` and `FileThumb` from `SentFiles` so quest attachments look and behave identically to chat files.
 */
import type { AttachmentKind, ProjectId, WhiteboardArtifact } from "@acr/shared-types";
import { Loader2, X } from "lucide-react";
import type { MouseEvent, ReactElement } from "react";
import { useEffect, useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { cx } from "../../ui";
import type { HtmlViewMode } from "../shared/artifactPreview";
import { ArtifactFullscreenModal, useArtifactContent } from "../shared/artifactPreview";
import { formatBytes } from "../shared/format";
import { openRichContextMenu } from "../shared/RichContextMenu";
import { FILE_CARD, FileThumb } from "../shared/SentFiles";
import { openRichTarget } from "../workbench/openRichTarget";
import type { QuestAttachmentRef } from "./questAttachments";
import { inferAttachmentKind } from "./questAttachments";

export interface PendingQuestUpload {
  id: string;
  name: string;
  kind: AttachmentKind;
  previewUrl: string | null;
}

const NO_ARTIFACTS: readonly WhiteboardArtifact[] = Object.freeze([]);

function useArtifactThumbnail(
  projectId: ProjectId,
  artifactId: string,
  mimeType: string,
  enabled: boolean,
): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) {
      setUrl(null);
      return undefined;
    }
    let made: string | null = null;
    let cancelled = false;
    void getClient()
      .readWhiteboardArtifact(projectId, artifactId)
      .then(({ mime, bytes }) => {
        if (cancelled) return;
        made = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime || mimeType }));
        setUrl(made);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (made !== null) URL.revokeObjectURL(made);
    };
  }, [projectId, artifactId, mimeType, enabled]);
  return url;
}

function ModalArtifactPreview({
  artifact,
  onClose,
}: {
  artifact: WhiteboardArtifact;
  onClose: () => void;
}): ReactElement {
  const content = useArtifactContent(artifact, true);
  const [htmlMode, setHtmlMode] = useState<HtmlViewMode>("rendered");
  return (
    <ArtifactFullscreenModal
      artifact={artifact}
      content={content}
      open
      onClose={onClose}
      htmlMode={htmlMode}
      onHtmlModeChange={setHtmlMode}
    />
  );
}

function QuestAttachmentCard({
  projectId,
  attachment,
  artifact,
  editable,
  disabled,
  onRemove,
  onOpenModal,
}: {
  projectId: ProjectId;
  attachment: QuestAttachmentRef;
  artifact: WhiteboardArtifact | null;
  editable: boolean;
  disabled: boolean;
  onRemove?: (artifactId: string) => void;
  onOpenModal: (artifact: WhiteboardArtifact) => void;
}): ReactElement {
  const { t, locale } = useI18n();
  const workbenchHosted = useUiStore((state) => state.workbenchHosted);
  const name = artifact?.title || attachment.label;
  const kind = inferAttachmentKind(artifact?.mimeType, artifact?.sourceRelPath || name);
  const thumbUrl = useArtifactThumbnail(
    projectId,
    attachment.artifactId,
    artifact?.mimeType ?? "image/png",
    kind === "image" && artifact !== null,
  );
  const canOpen = artifact !== null || workbenchHosted;

  const handleOpen = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (workbenchHosted) {
      void openRichTarget(
        { kind: "artifact", artifactId: attachment.artifactId },
        { openBeside: event.shiftKey, projectId, title: name },
      );
      return;
    }
    if (artifact) {
      onOpenModal(artifact);
    }
  };

  return (
    <li
      className="min-w-0"
      onContextMenu={(event) =>
        openRichContextMenu(event, { kind: "artifact", artifactId: attachment.artifactId, projectId, ...(artifact ? { artifact } : {}), title: name })
      }
    >
      <div
        className={cx(
          FILE_CARD,
          "border-gold/50 transition-colors",
          canOpen && "hover:border-gold-deep",
          editable && "pe-1",
        )}
      >
        <button
          type="button"
          disabled={!canOpen}
          title={t("composer.files.open", { name })}
          onClick={handleOpen}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-start outline-none focus-visible:outline-2 focus-visible:outline-sky disabled:cursor-default"
        >
          <FileThumb kind={kind} url={thumbUrl} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[12.5px] font-bold text-ink">{name}</span>
            <span className="truncate text-[11px] text-ink-muted">
              {artifact ? formatBytes(locale, artifact.byteSize) : t("whiteboard.pane.artifacts")}
            </span>
          </span>
        </button>
        {editable && onRemove ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={t("composer.files.remove", { name })}
            title={t("composer.files.remove", { name })}
            onClick={() => onRemove(attachment.artifactId)}
            className="grid size-6 flex-none cursor-pointer place-items-center rounded-full text-ink-muted hover:bg-vellum hover:text-ink disabled:cursor-not-allowed disabled:opacity-45"
          >
            <X size={13} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </li>
  );
}

export interface QuestAttachmentsStripProps {
  projectId: ProjectId;
  attachments: readonly QuestAttachmentRef[];
  pendingUploads?: readonly PendingQuestUpload[];
  editable?: boolean;
  disabled?: boolean;
  onRemove?: (artifactId: string) => void;
  className?: string;
}

export function QuestAttachmentsStrip({
  projectId,
  attachments,
  pendingUploads = [],
  editable = false,
  disabled = false,
  onRemove,
  className,
}: QuestAttachmentsStripProps): ReactElement | null {
  const { t } = useI18n();
  const artifacts = useGuildStore((state) => state.whiteboardsByProject[projectId]?.artifacts ?? NO_ARTIFACTS);
  const [modalArtifact, setModalArtifact] = useState<WhiteboardArtifact | null>(null);

  const artifactsById = useMemo(
    () => new Map(artifacts.map((item) => [item.artifactId, item])),
    [artifacts],
  );

  if (attachments.length === 0 && pendingUploads.length === 0) return null;

  return (
    <>
      <ul
        aria-label={t("composer.files.label")}
        className={cx("flex min-w-0 flex-wrap gap-1.5", className)}
      >
        {attachments.map((attachment) => (
          <QuestAttachmentCard
            key={attachment.artifactId}
            projectId={projectId}
            attachment={attachment}
            artifact={artifactsById.get(attachment.artifactId) ?? null}
            editable={editable}
            disabled={disabled}
            onRemove={onRemove}
            onOpenModal={setModalArtifact}
          />
        ))}
        {pendingUploads.map((item) => (
          <li key={item.id} className={cx(FILE_CARD, "border-gold/55 opacity-85")}>
            <FileThumb kind={item.kind} url={item.previewUrl} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[12.5px] font-bold text-ink">{item.name}</span>
              <span className="inline-flex items-center gap-1 truncate text-[11px] font-semibold text-sky-deep">
                <Loader2 size={11} aria-hidden="true" className="animate-spin" />
                {t("whiteboard.quests.editor.uploading")}
              </span>
            </span>
          </li>
        ))}
      </ul>
      {modalArtifact ? (
        <ModalArtifactPreview artifact={modalArtifact} onClose={() => setModalArtifact(null)} />
      ) : null}
    </>
  );
}

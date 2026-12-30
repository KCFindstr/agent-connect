/**
 * In-app preview pane & modal fallback for chat prompt attachments (`SentFiles`).
 * Reuses the exact same `toLoadedPreview` + `ArtifactView` + `CodeLinesView` + `MarkdownLite`
 * pipeline as Whiteboard artifacts, with an "Open externally" action for desktop hosts and direct
 * external fallback for unsupported binary formats (such as PDF under Tauri CSP). The pane header
 * keeps Rendered / Source and full screen; copying and the OS default app sit in its `⋯` menu.
 */
import type { PromptAttachment } from "@acr/shared-types";
import { ClipboardCopy, ExternalLink } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { rejectionMessage, toDaemonClientError } from "../../services";
import { previewLimitBytes } from "../../services/fileLimits";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildButton, GuildModal, pushToast } from "../../ui";
import type { ArtifactContent, HtmlViewMode } from "../shared/artifactPreview";
import { ArtifactView, artifactContentSource, disposeLoadedPreview, toLoadedPreview } from "../shared/artifactPreview";
import { copyToClipboard } from "../shared/clipboard";
import { formatBytes } from "../shared/format";
import { CodeLinesView } from "../shared/HighlightedCode";
import { languageForPath } from "../shared/highlightCode";
import { MarkdownLite } from "../shared/MarkdownLite";
import { canOpenPromptAttachmentExternally } from "../shared/richMenu";
import { PreviewModeTabs } from "../shared/PreviewModeTabs";
import { useSessionStableLoad } from "../shared/useSessionStableLoad";
import { inferAttachmentKind } from "../whiteboard/questAttachments";
import { ViewerDetails, ViewerHeader } from "./ViewerChrome";
import { WorkbenchPaneLayout } from "./WorkbenchPaneLayout";
import type { WorkbenchTab } from "./workbenchTypes";

/**
 * Returns true when a prompt attachment can be previewed cleanly inside the app.
 * PDFs and opaque binaries fall back to OS/external open because Tauri CSP disables `object-src`
 * and restricts `frame-src` away from `blob:` URLs.
 */
export function isAttachmentPreviewableInApp(
  attachment: Pick<PromptAttachment, "kind" | "mime" | "name">,
): boolean {
  if (attachment.kind === "pdf") return false;
  if (attachment.kind === "image" || attachment.kind === "video" || attachment.kind === "audio" || attachment.kind === "text") {
    return true;
  }
  const inferred = inferAttachmentKind(attachment.mime, attachment.name);
  return inferred === "image" || inferred === "video" || inferred === "audio" || inferred === "text";
}

function usePromptAttachmentContent(
  attachmentId: string | undefined,
  name: string,
  mimeHint: string | undefined,
  sizeBytes: number | undefined,
  enabled: boolean,
): { content: ArtifactContent; resolvedMime: string | null; byteSize: number | null } {
  const limitBytes = useGuildStore((state) => previewLimitBytes(state.settings));
  const tooLarge = sizeBytes !== undefined && sizeBytes > limitBytes;
  const load = useSessionStableLoad(
    enabled && attachmentId && !tooLarge ? `attachment\0${attachmentId}\0${name}\0${mimeHint ?? ""}` : null,
    async (client) => {
      const { mime, bytes } = await client.readPromptAttachment(attachmentId ?? "");
      return toLoadedPreview(mime || mimeHint || "application/octet-stream", name, bytes);
    },
    { dispose: disposeLoadedPreview },
  );
  if (attachmentId && tooLarge) {
    const file = { kind: "attachment", attachmentId } as const;
    return { content: { kind: "tooLarge", file, name, byteSize: sizeBytes, limitBytes }, resolvedMime: mimeHint ?? null, byteSize: sizeBytes };
  }
  if (load.state === "ready") {
    return { content: load.value.content, resolvedMime: load.value.mime, byteSize: load.value.byteSize };
  }
  return { content: { kind: load.state === "failed" ? "unavailable" : "loading" }, resolvedMime: mimeHint ?? null, byteSize: null };
}

function openExternally(attachmentId: string, name: string): void {
  void getClient()
    .openPromptAttachment(attachmentId)
    .catch((error: unknown) =>
      pushToast({ tone: "warning", title: name, message: rejectionMessage(toDaemonClientError(error)) }),
    );
}

function AttachmentContentBody({
  content,
  title,
  mode,
  attachmentId,
  canOpenExternally,
  onEscape,
}: {
  content: ArtifactContent;
  title: string;
  mode: HtmlViewMode;
  attachmentId: string;
  canOpenExternally: boolean;
  /** Escape pressed inside a full-screen HTML frame. */
  onEscape?: () => void;
}): ReactElement {
  const { t } = useI18n();
  const source = artifactContentSource(content);
  if (source !== null && mode === "source") {
    return <CodeLinesView code={source.text} lang={source.lang} ariaLabel={title} className="flex-1" />;
  }
  if (content.kind === "markdown") {
    return (
      <div className="pcr-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <MarkdownLite text={content.text} className="mx-auto max-w-[80ch] text-[14px] leading-relaxed text-ink" />
      </div>
    );
  }
  if (content.kind === "text") {
    return <CodeLinesView code={content.text} lang={languageForPath(title)} ariaLabel={title} className="flex-1" />;
  }
  if (content.kind === "unavailable") {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p role="status" className="text-[13px] text-ink-muted">
          {t("whiteboard.artifacts.previewUnavailable")}
        </p>
        {canOpenExternally ? (
          <GuildButton
            size="sm"
            variant="sky"
            leadingIcon={<ExternalLink />}
            onClick={() => openExternally(attachmentId, title)}
          >
            {t("composer.files.openExternally")}
          </GuildButton>
        ) : null}
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col p-2">
      <ArtifactView content={content} title={title} large htmlMode="rendered" onIframeEscape={onEscape} />
    </div>
  );
}

export function PromptAttachmentViewerPane({ tab }: { tab: WorkbenchTab }): ReactElement {
  const { t } = useI18n();
  const attachmentId = tab.attachmentId;
  const title = tab.title;
  const canOpenExternally = useGuildStore(
    (state) => canOpenPromptAttachmentExternally(state.transportMode, state.capabilities.desktopAuthority),
  );
  const { content, resolvedMime, byteSize } = usePromptAttachmentContent(
    attachmentId,
    title,
    tab.attachmentMime,
    tab.attachmentSizeBytes,
    Boolean(attachmentId),
  );
  const [mode, setMode] = useState<HtmlViewMode>("rendered");
  const [fullscreenOpen, setFullscreenOpen] = useState(false);

  if (!attachmentId) {
    return <p role="status" className="p-4 text-center text-[13px] text-ink-muted">{t("workbench.pane.unavailable")}</p>;
  }

  const displayMime = resolvedMime ?? tab.attachmentMime ?? null;
  const displayBytes = byteSize ?? tab.attachmentSizeBytes ?? null;
  const source = artifactContentSource(content);
  const copyableText = source?.text ?? (content.kind === "text" ? content.text : null);
  const allowFullscreen = (content.kind === "image" && mode === "rendered") || content.kind === "video" || content.kind === "html";

  const header = (
    <ViewerHeader
      mime={displayMime}
      name={title}
      title={title}
      mode={mode}
      onModeChange={source !== null ? setMode : undefined}
      onFullscreen={allowFullscreen ? () => setFullscreenOpen(true) : undefined}
      menuTarget={{ kind: "attachment", attachment: { attachmentId, name: title, available: true }, previewable: false }}
      menuExtra={
        copyableText !== null
          ? [
              {
                id: "copyContents",
                label: t("richMenu.copyContents"),
                icon: <ClipboardCopy size={13} className="text-oak" />,
                onSelect: () => copyToClipboard(copyableText),
              },
            ]
          : undefined
      }
    />
  );

  return (
    <WorkbenchPaneLayout header={header} scroll={false} padded={false}>
      <ViewerDetails mime={displayMime} byteSize={displayBytes} sandboxed={content.kind === "html"} />
      {fullscreenOpen && (content.kind === "video" || content.kind === "html") ? null : (
        <AttachmentContentBody
          content={content}
          title={title}
          mode={mode}
          attachmentId={attachmentId}
          canOpenExternally={canOpenExternally}
        />
      )}
      {fullscreenOpen ? (
        <GuildModal
          open
          onClose={() => setFullscreenOpen(false)}
          size="full"
          fixedHeight
          title={title}
          subtitle={displayMime ?? undefined}
          actions={content.kind === "html" ? <PreviewModeTabs mode={mode} onChange={setMode} /> : null}
        >
          <div className="flex h-[calc(100dvh_-_9rem)] min-h-0 flex-col gap-2">
            <AttachmentContentBody
              content={content}
              title={title}
              mode={mode}
              attachmentId={attachmentId}
              canOpenExternally={canOpenExternally}
              onEscape={() => setFullscreenOpen(false)}
            />
          </div>
        </GuildModal>
      ) : null}
    </WorkbenchPaneLayout>
  );
}

/** Modal fallback when clicking a previewable chat attachment outside the desktop Workbench (e.g. Pocket Companion). */
export function PromptAttachmentPreviewModal({
  attachment,
  open,
  onClose,
}: {
  attachment: PromptAttachment;
  open: boolean;
  onClose: () => void;
}): ReactElement {
  const { t, locale } = useI18n();
  const canOpenExternally = useGuildStore(
    (state) => canOpenPromptAttachmentExternally(state.transportMode, state.capabilities.desktopAuthority),
  );
  const { content, resolvedMime } = usePromptAttachmentContent(
    attachment.attachmentId,
    attachment.name,
    attachment.mime,
    attachment.sizeBytes,
    open,
  );
  const [mode, setMode] = useState<HtmlViewMode>("rendered");
  const subtitle = [resolvedMime || attachment.mime, formatBytes(locale, attachment.sizeBytes)]
    .filter(Boolean)
    .join(" · ");

  return (
    <GuildModal
      open={open}
      onClose={onClose}
      size="lg"
      title={attachment.name}
      subtitle={subtitle}
      footer={
        canOpenExternally ? (
          <div className="flex justify-end">
            <GuildButton
              size="sm"
              variant="ghost"
              leadingIcon={<ExternalLink />}
              onClick={() => openExternally(attachment.attachmentId, attachment.name)}
            >
              {t("composer.files.openExternally")}
            </GuildButton>
          </div>
        ) : undefined
      }
    >
      <div className="flex min-h-[45vh] flex-col">
        {artifactContentSource(content) !== null ? (
          <div className="mb-2 flex justify-end">
            <PreviewModeTabs mode={mode} onChange={setMode} />
          </div>
        ) : null}
        <AttachmentContentBody
          content={content}
          title={attachment.name}
          mode={mode}
          attachmentId={attachment.attachmentId}
          canOpenExternally={canOpenExternally}
        />
      </div>
    </GuildModal>
  );
}

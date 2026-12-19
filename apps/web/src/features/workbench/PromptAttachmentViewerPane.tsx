/**
 * In-app preview pane & modal fallback for chat prompt attachments (`SentFiles`).
 * Reuses the exact same `classifyArtifact` + `ArtifactView` + `CodeLinesView` + `MarkdownLite`
 * pipeline as Whiteboard artifacts, with an "Open externally" action for desktop hosts and direct
 * external fallback for unsupported binary formats (such as PDF under Tauri CSP). The pane header
 * keeps Rendered / Source and full screen; copying and the OS default app sit in its `⋯` menu.
 */
import type { PromptAttachment } from "@acr/shared-types";
import { ClipboardCopy, ExternalLink, File, FileAudio, FileImage, FileText, FileVideo, Maximize2, ShieldCheck } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildBadge, GuildButton, GuildModal, pushToast } from "../../ui";
import type { ArtifactContent, HtmlViewMode } from "../shared/artifactPreview";
import { ArtifactView, classifyArtifact } from "../shared/artifactPreview";
import { copyToClipboard } from "../shared/clipboard";
import { formatBytes } from "../shared/format";
import { CodeLinesView } from "../shared/HighlightedCode";
import { languageForPath } from "../shared/highlightCode";
import { MarkdownLite } from "../shared/MarkdownLite";
import { RichMenuButton } from "../shared/RichContextMenu";
import { canOpenPromptAttachmentExternally } from "../shared/richMenu";
import { PreviewModeToggle } from "../shared/RichDocumentPreview";
import { inferAttachmentKind } from "../whiteboard/questAttachments";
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
  enabled: boolean,
): { content: ArtifactContent; resolvedMime: string | null; byteSize: number | null } {
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const key = `${sessionGen}\0${attachmentId ?? ""}\0${name}`;
  const [state, setState] = useState<{
    key: string;
    content: ArtifactContent;
    resolvedMime: string | null;
    byteSize: number | null;
  }>({ key: "", content: { kind: "loading" }, resolvedMime: mimeHint ?? null, byteSize: null });

  useEffect(() => {
    if (!enabled || !attachmentId) return undefined;
    let alive = true;
    let url: string | null = null;
    setState({ key, content: { kind: "loading" }, resolvedMime: mimeHint ?? null, byteSize: null });
    getClient()
      .readPromptAttachment(attachmentId)
      .then(({ mime, bytes }) => {
        if (!alive) return;
        const effectiveMime = mime || mimeHint || "application/octet-stream";
        const shown = classifyArtifact(effectiveMime, name, bytes);
        if (shown.kind !== "media") {
          setState({ key, content: shown, resolvedMime: effectiveMime, byteSize: bytes.byteLength });
          return;
        }
        url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: effectiveMime }));
        setState({
          key,
          content: { kind: shown.media, url },
          resolvedMime: effectiveMime,
          byteSize: bytes.byteLength,
        });
      })
      .catch(() => {
        if (alive) {
          setState({ key, content: { kind: "unavailable" }, resolvedMime: mimeHint ?? null, byteSize: null });
        }
      });
    return () => {
      alive = false;
      if (url !== null) URL.revokeObjectURL(url);
    };
  }, [attachmentId, enabled, key, mimeHint, name]);

  if (state.key !== key) {
    return { content: { kind: "loading" }, resolvedMime: mimeHint ?? null, byteSize: null };
  }
  return { content: state.content, resolvedMime: state.resolvedMime, byteSize: state.byteSize };
}

function AttachmentKindGlyph({ mime, name }: { mime: string | null; name: string }): ReactElement {
  const kind = inferAttachmentKind(mime, name);
  const Icon =
    kind === "image"
      ? FileImage
      : kind === "video"
        ? FileVideo
        : kind === "audio"
          ? FileAudio
          : kind === "text" || kind === "pdf"
            ? FileText
            : File;
  return <Icon size={15} aria-hidden="true" className="flex-none text-ink-soft" />;
}

function openExternally(attachmentId: string, name: string): void {
  void getClient()
    .openPromptAttachment(attachmentId)
    .catch((error: unknown) =>
      pushToast({ tone: "warning", title: name, message: toDaemonClientError(error).message }),
    );
}

function AttachmentContentBody({
  content,
  title,
  mode,
  attachmentId,
  canOpenExternally,
}: {
  content: ArtifactContent;
  title: string;
  mode: HtmlViewMode;
  attachmentId: string;
  canOpenExternally: boolean;
}): ReactElement {
  const { t } = useI18n();
  if (content.kind === "html" && mode === "source") {
    return <CodeLinesView code={content.html} lang="html" ariaLabel={title} className="flex-1" />;
  }
  if (content.kind === "markdown" && mode === "source") {
    return <CodeLinesView code={content.text} lang="markdown" ariaLabel={title} className="flex-1" />;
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
      <ArtifactView content={content} title={title} large htmlMode="rendered" />
    </div>
  );
}

export function PromptAttachmentViewerPane({ tab }: { tab: WorkbenchTab }): ReactElement {
  const { t, locale } = useI18n();
  const attachmentId = tab.attachmentId;
  const title = tab.title;
  const canOpenExternally = useGuildStore(
    (state) => canOpenPromptAttachmentExternally(state.transportMode, state.capabilities.desktopAuthority),
  );
  const { content, resolvedMime, byteSize } = usePromptAttachmentContent(
    attachmentId,
    title,
    tab.attachmentMime,
    Boolean(attachmentId),
  );
  const [mode, setMode] = useState<HtmlViewMode>("rendered");
  const [fullscreenOpen, setFullscreenOpen] = useState(false);

  if (!attachmentId) {
    return <p role="status" className="p-4 text-center text-[13px] text-ink-muted">{t("workbench.pane.unavailable")}</p>;
  }

  const displayMime = resolvedMime ?? tab.attachmentMime ?? null;
  const displayBytes = byteSize ?? tab.attachmentSizeBytes ?? null;
  const hasSourceToggle = content.kind === "html" || content.kind === "markdown";
  const copyableText =
    content.kind === "html"
      ? content.html
      : content.kind === "markdown" || content.kind === "text"
        ? content.text
        : null;
  const allowFullscreen =
    content.kind === "image" || content.kind === "video" || content.kind === "html";

  const header = (
    <>
      <AttachmentKindGlyph mime={displayMime} name={title} />
      <span title={title} className="pcr-display min-w-[5rem] flex-1 truncate text-[13.5px] text-ink">
        {title}
      </span>
      {hasSourceToggle ? <PreviewModeToggle mode={mode} onChange={setMode} /> : null}
      {allowFullscreen ? (
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-label={t("whiteboard.artifacts.openFullscreen")}
          title={t("whiteboard.artifacts.openFullscreen")}
          onClick={() => setFullscreenOpen(true)}
        >
          <Maximize2 />
        </GuildButton>
      ) : null}
      <RichMenuButton
        target={{ kind: "attachment", attachment: { attachmentId, name: title, available: true }, previewable: false }}
        extra={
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
    </>
  );

  return (
    <WorkbenchPaneLayout header={header} scroll={false} padded={false}>
      {displayMime || displayBytes !== null || content.kind === "html" ? (
        <div className="flex min-w-0 flex-none items-center gap-1.5 border-b border-gold/25 px-3 py-1">
          {displayMime || displayBytes !== null ? (
            <GuildBadge size="sm" tone="neutral" variant="outline" title={displayMime ?? undefined} className="min-w-0 shrink font-mono">
              <span className="min-w-0 truncate">
                {[displayMime, displayBytes !== null ? formatBytes(locale, displayBytes) : null].filter(Boolean).join(" · ")}
              </span>
            </GuildBadge>
          ) : null}
          {content.kind === "html" ? (
            <GuildBadge size="sm" tone="mint" variant="outline" icon={<ShieldCheck size={12} strokeWidth={2.4} />} title={t("whiteboard.artifacts.sandboxedHint")} className="flex-none">
              {t("whiteboard.artifacts.sandboxed")}
            </GuildBadge>
          ) : null}
        </div>
      ) : null}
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
          open={fullscreenOpen}
          onClose={() => setFullscreenOpen(false)}
          size="xl"
          title={title}
          subtitle={displayMime ?? undefined}
        >
          <div className="flex min-h-[55vh] flex-col">
            <AttachmentContentBody
              content={content}
              title={title}
              mode={mode}
              attachmentId={attachmentId}
              canOpenExternally={canOpenExternally}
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
        {content.kind === "html" || content.kind === "markdown" ? (
          <div className="mb-2 flex items-center justify-end gap-1.5">
            {content.kind === "html" ? (
              <GuildBadge size="sm" tone="mint" variant="outline" icon={<ShieldCheck size={12} strokeWidth={2.4} />} className="me-auto">
                {t("whiteboard.artifacts.sandboxed")}
              </GuildBadge>
            ) : null}
            <PreviewModeToggle mode={mode} onChange={setMode} />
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

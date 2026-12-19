/**
 * Workbench file tab for explicit local paths and paths relative to the originating workspace, with
 * the same rich preview as pinned artifacts (`classifyWorkspaceFile`): Markdown renders with a
 * Rendered / Source toggle, HTML in the strict sandbox, SVG as an image (never inline, so its scripts
 * never run), images and video full screen, audio with controls, text and code line-numbered and
 * highlighted. A link to a line opens the source scrolled to `focusLine`; source rows carry
 * `data-line` for line-range and comment tools. A folder shows a short note instead of a preview.
 * Less-used path actions live in the header's `⋯` menu.
 */
import type { ProjectId, SeatId, WorkspaceFileView } from "@acr/shared-types";
import { FileCode2, FileWarning, FolderOpen, GitBranch, Maximize2, RotateCw } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useSeat } from "../../stores";
import { GuildBadge, GuildButton, GuildModal } from "../../ui";
import { fileReviewKey } from "../review/reviewDraftStore";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import { HtmlModeBar } from "../shared/artifactPreview";
import type { PreviewMode, WorkspaceFilePreview } from "../shared/documentPreview";
import { classifyWorkspaceFile, defaultPreviewMode, filePreviewCanFullscreen, filePreviewHasSourceToggle } from "../shared/documentPreview";
import { formatBytes } from "../shared/format";
import { CodeLinesView } from "../shared/HighlightedCode";
import { normalizeAbsoluteLocalPath, workspaceDocumentDirectory } from "../shared/markdownParser";
import { RichMenuButton } from "../shared/RichContextMenu";
import { CommentableMarkdown, PreviewModeToggle, SandboxedHtmlDocument } from "../shared/RichDocumentPreview";
import { languageForPath } from "../shared/highlightCode";
import { pathBasename, useBase64ObjectUrl, useTextObjectUrl } from "../shared/richMedia";
import { useClientQuery } from "../shared/useClientQuery";
import { runWorkspacePathAction } from "../shared/workspacePathActions";
import { WorkbenchPaneLayout } from "./WorkbenchPaneLayout";
import type { WorkbenchTab } from "./workbenchTypes";

function PaneNote({ children, tone = "muted" }: { children: string; tone?: "muted" | "error" }): ReactElement {
  return (
    <p role="status" className={tone === "error" ? "p-4 text-center text-[13px] text-rose-deep" : "p-4 text-center text-[13px] text-ink-muted"}>
      {children}
    </p>
  );
}

function CenteredNote({ icon, message, children }: { icon: ReactElement; message: string; children?: ReactElement | null }): ReactElement {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-[13px] text-ink-muted">
      {icon}
      <p role="status">{message}</p>
      {children}
    </div>
  );
}

interface FileFocus {
  focusLine?: number;
  focusEndLine?: number;
  focusNonce?: number;
}

/** Line-numbered source with line-range and selected-text review comments. */
function CommentableFileText({
  file,
  text,
  lang,
  reviewKey,
  target,
  focusLine,
  focusEndLine,
  focusNonce,
}: FileFocus & { file: WorkspaceFileView; text: string; lang: string; reviewKey: string; target: LineCommentTarget }): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const review = useViewerLineComments({ reviewKey, target, containerRef });
  return (
    <>
      <CodeLinesView
        code={text}
        lang={lang}
        focusStart={focusLine}
        focusEnd={focusEndLine}
        focusNonce={focusNonce}
        ariaLabel={file.relPath}
        className="flex-1"
        toolbar
        containerRef={containerRef}
        selectedRange={review.selectedRange}
        commentedLines={review.commentedLines}
        onGutterPointerDown={review.onGutterPointerDown}
        onGutterPointerEnter={review.onGutterPointerEnter}
      />
      {review.layer}
    </>
  );
}

/** A folder: never previewed; the desktop app offers the OS file manager. */
function FolderNote({ projectId, seatId, relPath }: { projectId: ProjectId; seatId: SeatId | undefined; relPath: string }): ReactElement {
  const { t } = useI18n();
  const canOpenNative = useGuildStore((state) => state.capabilities.workspacePathActions);
  return (
    <CenteredNote icon={<FolderOpen size={28} aria-hidden="true" className="text-oak-light" />} message={t("fileViewer.folder")}>
      {canOpenNative ? (
        <GuildButton
          size="sm"
          variant="sky"
          leadingIcon={<FolderOpen />}
          onClick={() => void runWorkspacePathAction("revealInFolder", { projectId, relPath, ...(seatId ? { seatId } : {}) })}
        >
          {t("richMenu.revealInExplorer")}
        </GuildButton>
      ) : null}
    </CenteredNote>
  );
}

interface FileBodyProps extends FileFocus {
  file: WorkspaceFileView;
  preview: WorkspaceFilePreview;
  mode: PreviewMode;
  /** Media object URL (image, video, audio) or the SVG document's URL. */
  mediaUrl: string | null;
  /** Full screen holds the one live frame / player, so the inline one steps aside. */
  fullscreenOpen: boolean;
  projectId: ProjectId;
  seatId: SeatId | undefined;
  relPath: string;
  reviewKey: string;
  target: LineCommentTarget;
}

function FileBody({ file, preview, mode, mediaUrl, fullscreenOpen, projectId, seatId, relPath, reviewKey, target, focusLine, focusEndLine, focusNonce }: FileBodyProps): ReactElement {
  const { t } = useI18n();
  const title = pathBasename(file.relPath);
  const isAbsoluteLocal = normalizeAbsoluteLocalPath(relPath) !== null;
  const workspaceRelPath = isAbsoluteLocal ? undefined : file.relPath;
  const baseDir = workspaceDocumentDirectory(workspaceRelPath) ?? undefined;
  const source = (text: string, lang: string): ReactElement => (
    <CommentableFileText
      file={file}
      text={text}
      lang={lang}
      reviewKey={reviewKey}
      target={target}
      focusLine={focusLine}
      focusEndLine={focusEndLine}
      focusNonce={focusNonce}
    />
  );
  switch (preview.kind) {
    case "directory":
      return <FolderNote projectId={projectId} seatId={seatId} relPath={relPath} />;
    case "markdown":
      return mode === "source" ? (
        source(preview.text, "markdown")
      ) : (
        <CommentableMarkdown
          text={preview.text}
          reviewKey={reviewKey}
          target={target}
          richContext={{
            projectId,
            ...(seatId ? { seatId } : {}),
            ...(baseDir ? { baseDir } : {}),
            ...(workspaceRelPath ? { sourceRelPath: workspaceRelPath } : {}),
            ...(isAbsoluteLocal ? { disableWorkspaceRelativeImages: true } : {}),
            strictOffline: true,
          }}
        />
      );
    case "html":
      if (mode === "source" || !preview.renderable) return source(preview.text, "html");
      return (
        <div className="flex min-h-0 flex-1 flex-col p-2">
          {fullscreenOpen ? null : (
            <SandboxedHtmlDocument
              html={preview.text}
              title={title}
              projectId={projectId}
              seatId={seatId}
              sourceRelPath={workspaceRelPath}
            />
          )}
        </div>
      );
    case "svg":
      if (mode === "source" || !preview.renderable) return source(preview.text, "xml");
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-vellum/45 p-4">
          {mediaUrl ? <img src={mediaUrl} alt={title} className="max-h-full max-w-full object-contain" /> : null}
        </div>
      );
    case "text":
      return source(preview.text, languageForPath(file.relPath));
    case "image":
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-vellum/45 p-4">
          {mediaUrl ? <img src={mediaUrl} alt={title} className="max-h-full max-w-full rounded-lg object-contain shadow-sm" /> : null}
        </div>
      );
    case "video":
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center bg-oak-deep/90 p-2">
          {mediaUrl && !fullscreenOpen ? <video src={mediaUrl} controls className="max-h-full max-w-full rounded-lg" /> : null}
        </div>
      );
    case "audio":
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          {mediaUrl ? <audio src={mediaUrl} controls className="w-full max-w-xl" /> : null}
        </div>
      );
    case "tooLarge":
      return (
        <CenteredNote
          icon={<FileWarning size={28} aria-hidden="true" className="text-oak-light" />}
          message={preview.media === "image" ? t("fileViewer.imageTooLarge") : t("fileViewer.mediaTooLarge")}
        />
      );
    case "binary":
      return <CenteredNote icon={<FileWarning size={28} aria-hidden="true" className="text-oak-light" />} message={t("fileViewer.binary")} />;
  }
}

function FileFullscreen({
  open,
  onClose,
  file,
  preview,
  mode,
  onModeChange,
  mediaUrl,
  projectId,
  seatId,
  sourceRelPath,
}: {
  open: boolean;
  onClose: () => void;
  file: WorkspaceFileView;
  preview: WorkspaceFilePreview;
  mode: PreviewMode;
  onModeChange: (mode: PreviewMode) => void;
  mediaUrl: string | null;
  projectId: ProjectId;
  seatId: SeatId | undefined;
  sourceRelPath: string | undefined;
}): ReactElement {
  const title = pathBasename(file.relPath);
  let body: ReactElement | null = null;
  if (preview.kind === "html") {
    body =
      mode === "source" ? (
        <CodeLinesView code={preview.text} lang="html" ariaLabel={file.relPath} className="min-h-0 flex-1 rounded-xl" />
      ) : (
        <SandboxedHtmlDocument
          html={preview.text}
          title={title}
          projectId={projectId}
          seatId={seatId}
          sourceRelPath={sourceRelPath}
          onEscape={onClose}
        />
      );
  } else if ((preview.kind === "image" || preview.kind === "svg") && mediaUrl) {
    body = (
      <div className="flex min-h-0 flex-1 items-center justify-center rounded-xl border border-gold/50 bg-vellum/55 p-4">
        <img src={mediaUrl} alt={title} className="h-full w-full object-contain" />
      </div>
    );
  } else if (preview.kind === "video" && mediaUrl) {
    body = (
      <div className="flex min-h-0 flex-1 items-center justify-center rounded-xl bg-oak-deep">
        <video src={mediaUrl} controls className="max-h-full w-full rounded-xl" />
      </div>
    );
  }
  return (
    <GuildModal open={open} onClose={onClose} size="full" fixedHeight title={title} subtitle={file.relPath}>
      <div className="flex h-[calc(100dvh_-_9rem)] min-h-0 flex-col gap-2">
        {preview.kind === "html" ? <HtmlModeBar mode={mode} onChange={onModeChange} /> : null}
        {body}
      </div>
    </GuildModal>
  );
}

const MEDIA_KINDS: ReadonlySet<WorkspaceFilePreview["kind"]> = new Set(["image", "video", "audio"]);

export function FileViewerPane({ tab }: { tab: WorkbenchTab }): ReactElement {
  const { t, locale } = useI18n();
  const canRead = useGuildStore((state) => state.capabilities.workspaceFileRead);
  const seat = useSeat(tab.seatId ?? null);
  const projectId = tab.projectId;
  const relPath = tab.relPath;
  const seatId = tab.seatId;
  const enabled = canRead && projectId !== undefined && relPath !== undefined;
  const query = useClientQuery(`workspace-file\u0001${projectId ?? ""}\u0001${seatId ?? ""}\u0001${relPath ?? ""}`, enabled, (client) =>
    projectId !== undefined && relPath !== undefined
      ? client.readWorkspaceFile(projectId, relPath, seatId ? { seatId } : undefined)
      : Promise.reject(new Error("missing file target")),
  );
  const file = query.data;
  const shownPath = relPath ?? tab.title;
  const preview = useMemo(() => (file ? classifyWorkspaceFile(file) : null), [file]);
  const isFolder = preview?.kind === "directory";

  // A new jump to a line (focusNonce) resets the view to its default, which is the source for a line.
  const modeKey = `${relPath ?? ""}\u0001${tab.focusNonce ?? 0}`;
  const [chosenMode, setChosenMode] = useState<{ key: string; mode: PreviewMode } | null>(null);
  const hasToggle = preview !== null && filePreviewHasSourceToggle(preview);
  const mode: PreviewMode = !hasToggle
    ? "rendered"
    : chosenMode?.key === modeKey
      ? chosenMode.mode
      : defaultPreviewMode(tab.focusLine);
  const setMode = (next: PreviewMode): void => setChosenMode({ key: modeKey, mode: next });
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const canFullscreen = preview !== null && filePreviewCanFullscreen(preview) && !(preview.kind === "svg" && mode === "source");
  // A refresh can turn the file into something that no longer goes full screen: drop the modal then.
  const showFullscreen = fullscreenOpen && canFullscreen;

  const mediaBase64 = preview !== null && MEDIA_KINDS.has(preview.kind) && "base64" in preview ? preview.base64 : null;
  const mediaObjectUrl = useBase64ObjectUrl(mediaBase64, file?.mimeType ?? "application/octet-stream");
  const svgUrl = useTextObjectUrl(preview?.kind === "svg" && preview.renderable ? preview.text : null, "image/svg+xml");
  const mediaUrl = preview?.kind === "svg" ? svgUrl : mediaObjectUrl;

  const reviewKey = projectId !== undefined && relPath !== undefined ? fileReviewKey(projectId, seatId, relPath) : "";
  const target = useMemo<LineCommentTarget>(() => ({ targetKind: "file", relPath, seatId, title: pathBasename(relPath ?? "") }), [relPath, seatId]);
  const textual = preview !== null && (preview.kind === "markdown" || preview.kind === "html" || preview.kind === "svg" || preview.kind === "text");

  const header = (
    <>
      {isFolder ? (
        <FolderOpen size={15} aria-hidden="true" className="flex-none text-oak" />
      ) : (
        <FileCode2 size={15} aria-hidden="true" className="flex-none text-oak" />
      )}
      <span title={shownPath} className="min-w-[5rem] flex-1 truncate font-mono text-[12.5px] font-bold text-ink">
        {shownPath}
      </span>
      {tab.focusLine !== undefined && !isFolder ? (
        <GuildBadge size="sm" tone="sky" className="flex-none">
          {tab.focusEndLine !== undefined && tab.focusEndLine > tab.focusLine
            ? t("fileViewer.lineRange", { start: tab.focusLine, end: tab.focusEndLine })
            : t("workbench.pane.fileLine", { line: tab.focusLine })}
        </GuildBadge>
      ) : null}
      {seat && relPath && !normalizeAbsoluteLocalPath(relPath) ? (
        <GuildBadge size="sm" tone="lavender" variant="outline" icon={<GitBranch size={11} strokeWidth={2.4} />} className="max-w-[30%] min-w-0 shrink">
          <span className="min-w-0 truncate">{seat.displayName}</span>
        </GuildBadge>
      ) : null}
      {file && !isFolder ? (
        <GuildBadge size="sm" tone="neutral" variant="outline" title={file.mimeType} className="max-w-[28%] min-w-0 shrink font-mono">
          <span className="min-w-0 truncate">
            {file.mimeType} · {formatBytes(locale, file.byteSize)}
          </span>
        </GuildBadge>
      ) : null}
      {hasToggle ? <PreviewModeToggle mode={mode} onChange={setMode} /> : null}
      {canFullscreen ? (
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
      {enabled ? (
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("common.refresh")} title={t("common.refresh")} onClick={query.reload}>
          <RotateCw />
        </GuildButton>
      ) : null}
      {relPath !== undefined ? (
        <RichMenuButton
          target={{ kind: "file", path: relPath, ...(projectId !== undefined ? { projectId } : {}), ...(seatId ? { seatId } : {}), directory: isFolder }}
          omit={["openPreview"]}
        />
      ) : null}
    </>
  );

  let body: ReactElement;
  if (!enabled) body = <PaneNote>{t("workbench.pane.unavailable")}</PaneNote>;
  else if (file && preview) {
    body = (
      <>
        {query.error !== null ? (
          <div
            role="alert"
            className="flex flex-none flex-wrap items-center gap-2 border-b border-rose/40 bg-rose/10 px-3 py-1 text-[11.5px] font-bold text-rose-deep"
          >
            <span className="min-w-0 flex-1">{t("fileViewer.error")}</span>
            <GuildButton size="xs" variant="ghost" leadingIcon={<RotateCw />} onClick={query.reload}>
              {t("common.retry")}
            </GuildButton>
          </div>
        ) : null}
        {file.truncated && textual ? (
          <p role="note" className="flex-none border-b border-amber/40 bg-amber/10 px-3 py-1 text-[11.5px] font-bold text-ink-soft">
            {t("fileViewer.truncated")}
          </p>
        ) : null}
        <FileBody
          file={file}
          preview={preview}
          mode={mode}
          mediaUrl={mediaUrl}
          fullscreenOpen={showFullscreen}
          projectId={projectId}
          seatId={seatId}
          relPath={relPath}
          reviewKey={reviewKey}
          target={target}
          focusLine={tab.focusLine}
          focusEndLine={tab.focusEndLine}
          focusNonce={tab.focusNonce}
        />
        {textual ? <ViewerReviewBar reviewKey={reviewKey} sourceProjectId={projectId} /> : null}
        {showFullscreen ? (
          <FileFullscreen
            open
            onClose={() => setFullscreenOpen(false)}
            file={file}
            preview={preview}
            mode={mode}
            onModeChange={setMode}
            mediaUrl={mediaUrl}
            projectId={projectId}
            seatId={seatId}
            sourceRelPath={normalizeAbsoluteLocalPath(relPath) ? undefined : file.relPath}
          />
        ) : null}
      </>
    );
  } else if (query.error !== null) {
    body = (
      <div className="flex flex-col items-center gap-2 p-4">
        <PaneNote tone="error">{t("fileViewer.error")}</PaneNote>
        <GuildButton size="xs" variant="ghost" leadingIcon={<RotateCw />} onClick={query.reload}>
          {t("common.retry")}
        </GuildButton>
      </div>
    );
  } else body = <PaneNote>{t("fileViewer.loading")}</PaneNote>;

  return (
    <WorkbenchPaneLayout header={header} scroll={false} padded={false}>
      {body}
    </WorkbenchPaneLayout>
  );
}

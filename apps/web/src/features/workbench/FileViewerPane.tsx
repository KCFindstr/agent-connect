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
import { FileWarning, FolderOpen, RotateCw } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { previewLimitBytes } from "../../services/fileLimits";
import { useGuildStore, useSeat } from "../../stores";
import { useDevicePref } from "../../stores/devicePrefs";
import { GuildButton, GuildModal } from "../../ui";
import { fileReviewKey } from "../review/reviewDraftStore";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import type { PreviewMode, WorkspaceFilePreview } from "../shared/documentPreview";
import { classifyWorkspaceFile, defaultPreviewMode, filePreviewCanFullscreen, filePreviewHasSourceToggle, readFileForPreview, readMediaBytes } from "../shared/documentPreview";
import { CodeLinesView } from "../shared/HighlightedCode";
import { normalizeAbsoluteLocalPath, workspaceDocumentDirectory } from "../shared/markdownParser";
import { PreviewModeTabs } from "../shared/PreviewModeTabs";
import { CommentableMarkdown, SandboxedHtmlDocument } from "../shared/RichDocumentPreview";
import { languageForPath } from "../shared/highlightCode";
import { pathBasename, useObjectUrl } from "../shared/richMedia";
import { TooLargeNote } from "../shared/TooLargeNote";
import { useClientQuery } from "../shared/useClientQuery";
import { runWorkspacePathAction } from "../shared/workspacePathActions";
import { ZoomableImageStage } from "../shared/ZoomableImageStage";
import { ViewerDetails, ViewerHeader } from "./ViewerChrome";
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

/** Whether this HTML file may load external HTTPS assets: off until asked for, and only for the text it was asked for. */
interface ExternalChoice {
  allowed: boolean;
  allow: () => void;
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
  limitBytes: number;
  projectId: ProjectId;
  seatId: SeatId | undefined;
  relPath: string;
  /** Path inside the workspace; omitted for a file somewhere else on the computer. */
  workspaceRelPath: string | undefined;
  external: ExternalChoice | undefined;
  /** Changes when the user refreshes, which starts the page again. */
  frameRun: number;
  reviewKey: string;
  target: LineCommentTarget;
}

function FileBody({ file, preview, mode, mediaUrl, fullscreenOpen, limitBytes, projectId, seatId, relPath, workspaceRelPath, external, frameRun, reviewKey, target, focusLine, focusEndLine, focusNonce }: FileBodyProps): ReactElement {
  const { t } = useI18n();
  const title = pathBasename(file.relPath);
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
            ...(workspaceRelPath === undefined ? { disableWorkspaceRelativeImages: true } : {}),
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
              key={frameRun}
              html={preview.text}
              title={title}
              projectId={projectId}
              seatId={seatId}
              sourceRelPath={workspaceRelPath}
              external={external}
            />
          )}
        </div>
      );
    case "svg":
      if (mode === "source" || !preview.renderable) return source(preview.text, "xml");
      return mediaUrl ? (
        <div className="flex min-h-0 flex-1 flex-col p-2">
          <ZoomableImageStage src={mediaUrl} alt={title} resetKey={file.relPath} className="h-full" />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center bg-vellum/45 p-4" />
      );
    case "text":
      return source(preview.text, languageForPath(file.relPath));
    case "image":
      return mediaUrl ? (
        <div className="flex min-h-0 flex-1 flex-col p-2">
          <ZoomableImageStage src={mediaUrl} alt={title} resetKey={file.relPath} className="h-full" imgClassName="rounded-lg shadow-sm" />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center bg-vellum/45 p-4" />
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
        <TooLargeNote
          file={{ kind: "file", projectId, ...(seatId ? { seatId } : {}), path: relPath }}
          name={title}
          byteSize={file.byteSize}
          limitBytes={limitBytes}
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
  workspaceRelPath,
  external,
  frameRun,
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
  workspaceRelPath: string | undefined;
  external: ExternalChoice | undefined;
  frameRun: number;
}): ReactElement {
  const title = pathBasename(file.relPath);
  let body: ReactElement | null = null;
  if (preview.kind === "html") {
    body =
      mode === "source" ? (
        <CodeLinesView code={preview.text} lang="html" ariaLabel={file.relPath} className="min-h-0 flex-1 rounded-xl" />
      ) : (
        <SandboxedHtmlDocument
          key={frameRun}
          html={preview.text}
          title={title}
          projectId={projectId}
          seatId={seatId}
          sourceRelPath={workspaceRelPath}
          external={external}
          onEscape={onClose}
        />
      );
  } else if ((preview.kind === "image" || preview.kind === "svg") && mediaUrl) {
    body = <ZoomableImageStage src={mediaUrl} alt={title} resetKey={`${file.relPath}:full`} className="h-full" />;
  } else if (preview.kind === "video" && mediaUrl) {
    body = (
      <div className="flex min-h-0 flex-1 items-center justify-center rounded-xl bg-oak-deep">
        <video src={mediaUrl} controls className="max-h-full w-full rounded-xl" />
      </div>
    );
  }
  return (
    <GuildModal
      open={open}
      onClose={onClose}
      size="full"
      fixedHeight
      title={title}
      subtitle={file.relPath}
      actions={preview.kind === "html" ? <PreviewModeTabs mode={mode} onChange={onModeChange} /> : null}
    >
      <div className="flex h-[calc(100dvh_-_9rem)] min-h-0 flex-col gap-2">{body}</div>
    </GuildModal>
  );
}

export function FileViewerPane({ tab }: { tab: WorkbenchTab }): ReactElement {
  const { t } = useI18n();
  const canRead = useGuildStore((state) => state.capabilities.workspaceFileRead);
  const seat = useSeat(tab.seatId ?? null);
  const projectId = tab.projectId;
  const relPath = tab.relPath;
  const seatId = tab.seatId;
  const contentGen = useGuildStore((state) => state.contentGen);
  const enabled = canRead && projectId !== undefined && relPath !== undefined;
  const limitBytes = useGuildStore((state) => previewLimitBytes(state.settings));
  const query = useClientQuery(
    `workspace-file\u0001${projectId ?? ""}\u0001${seatId ?? ""}\u0001${relPath ?? ""}\u0001${limitBytes}`,
    enabled,
    async (client) => {
      if (projectId === undefined || relPath === undefined) throw new Error("missing file target");
      const scope = seatId ? { seatId } : {};
      const view = await readFileForPreview(relPath, (maxBytes) =>
        client.readWorkspaceFile(projectId, relPath, { ...scope, ...(maxBytes !== undefined ? { maxBytes } : {}) }),
      );
      const media = await readMediaBytes(view, limitBytes, () => client.readFileContent({ kind: "file", projectId, ...scope, path: relPath }));
      return { view, media };
    },
    { retainOnHide: true },
  );
  const file = query.data?.view;
  const shownPath = relPath ?? tab.title;
  const preview = useMemo(() => (query.data ? classifyWorkspaceFile(query.data.view, query.data.media) : null), [query.data]);
  const isFolder = preview?.kind === "directory";
  // Files outside the workspace have no project to vouch for them, so they stay offline and unscoped.
  const workspaceRelPath = relPath === undefined || normalizeAbsoluteLocalPath(relPath) ? undefined : (file?.relPath ?? relPath);
  const html = preview?.kind === "html" ? preview.text : null;
  // The choice covers this exact page on this daemon run: a restart, another file or new content asks again.
  const externalScope = `${contentGen}\u0001${projectId ?? ""}\u0001${seatId ?? ""}\u0001${workspaceRelPath ?? ""}`;
  const [externalFor, setExternalFor] = useState<{ scope: string; html: string } | null>(null);
  const external =
    html !== null && workspaceRelPath !== undefined
      ? { allowed: externalFor?.scope === externalScope && externalFor.html === html, allow: () => setExternalFor({ scope: externalScope, html }) }
      : undefined;
  // A manual refresh also restarts the page, together with the new read, so it loads only once.
  const frameRun = query.refreshes;

  // A new jump to a line (focusNonce) resets the view to its default, which is the source for a line.
  const modeKey = `${relPath ?? ""}\u0001${tab.focusNonce ?? 0}`;
  const [chosenMode, setChosenMode] = useState<{ key: string; mode: PreviewMode } | null>(null);
  const hasToggle = preview !== null && filePreviewHasSourceToggle(preview);
  const docView = useDevicePref("files.docView");
  const mode: PreviewMode = !hasToggle
    ? "rendered"
    : chosenMode?.key === modeKey
      ? chosenMode.mode
      : defaultPreviewMode(tab.focusLine, preview?.kind === "markdown" ? docView : "rendered");
  const setMode = (next: PreviewMode): void => setChosenMode({ key: modeKey, mode: next });
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const canFullscreen = preview !== null && filePreviewCanFullscreen(preview) && !(preview.kind === "svg" && mode === "source");
  // A refresh can turn the file into something that no longer goes full screen: drop the modal then.
  const showFullscreen = fullscreenOpen && canFullscreen;

  const mediaUrl = useObjectUrl(
    preview?.kind === "svg" ? (preview.renderable ? preview.text : null) : preview !== null && "bytes" in preview ? preview.bytes : null,
    preview?.kind === "svg" ? "image/svg+xml" : (file?.mimeType ?? "application/octet-stream"),
  );

  const reviewKey = projectId !== undefined && relPath !== undefined ? fileReviewKey(projectId, seatId, relPath) : "";
  const target = useMemo<LineCommentTarget>(() => ({ targetKind: "file", relPath, seatId, title: pathBasename(relPath ?? "") }), [relPath, seatId]);
  const textual = preview !== null && (preview.kind === "markdown" || preview.kind === "html" || preview.kind === "svg" || preview.kind === "text");

  const header = (
    <ViewerHeader
      mime={file?.mimeType}
      name={shownPath}
      folder={isFolder}
      title={pathBasename(shownPath)}
      tooltip={shownPath}
      mode={mode}
      onModeChange={hasToggle ? setMode : undefined}
      onFullscreen={canFullscreen ? () => setFullscreenOpen(true) : undefined}
      onRefresh={enabled ? query.refresh : undefined}
      menuTarget={
        relPath === undefined
          ? null
          : { kind: "file", path: relPath, ...(projectId !== undefined ? { projectId } : {}), ...(seatId ? { seatId } : {}), directory: isFolder }
      }
    />
  );
  const lines =
    tab.focusLine === undefined
      ? null
      : tab.focusEndLine !== undefined && tab.focusEndLine > tab.focusLine
        ? `${tab.focusLine}-${tab.focusEndLine}`
        : String(tab.focusLine);
  const details = (
    <ViewerDetails
      origin={isFolder || lines === null ? shownPath : `${shownPath}:${lines}`}
      notes={seat && workspaceRelPath !== undefined ? [seat.displayName] : []}
      mime={file && !isFolder ? file.mimeType : null}
      byteSize={file && !isFolder ? file.byteSize : null}
      sandboxed={preview?.kind === "html" && preview.renderable}
    />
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
            <GuildButton size="xs" variant="ghost" leadingIcon={<RotateCw />} onClick={query.refresh}>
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
          limitBytes={limitBytes}
          projectId={projectId}
          seatId={seatId}
          relPath={relPath}
          workspaceRelPath={workspaceRelPath}
          external={external}
          frameRun={frameRun}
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
            workspaceRelPath={workspaceRelPath}
            external={external}
            frameRun={frameRun}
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
      {details}
      {body}
    </WorkbenchPaneLayout>
  );
}

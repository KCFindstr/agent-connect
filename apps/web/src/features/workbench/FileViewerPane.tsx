/**
 * Workbench file tab for explicit local paths and paths relative to the originating workspace.
 * Text renders line-numbered and syntax-highlighted,
 * scrolled to and highlighting `focusLine`; images render from a revoked-on-change `blob:` URL; other
 * binaries show a short note. Rows carry `data-line` for line-range and comment tools.
 */
import type { ProjectId, SeatId, WorkspaceFileView } from "@acr/shared-types";
import { Copy, FileCode2, FileWarning, GitBranch, RotateCw } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useRef } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useSeat } from "../../stores";
import { GuildBadge, GuildButton } from "../../ui";
import { fileReviewKey } from "../review/reviewDraftStore";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import { copyToClipboard } from "../shared/clipboard";
import { formatBytes } from "../shared/format";
import { CodeLinesView } from "../shared/HighlightedCode";
import { normalizeAbsoluteLocalPath } from "../shared/markdownParser";
import { isImageMime, pathBasename, pathExtension, useBase64ObjectUrl } from "../shared/richMedia";
import { useClientQuery } from "../shared/useClientQuery";
import { WorkspacePathButtons } from "../shared/workspacePathActions";
import { WorkbenchPaneLayout } from "./WorkbenchPaneLayout";
import type { WorkbenchTab } from "./workbenchTypes";

function PaneNote({ children, tone = "muted" }: { children: string; tone?: "muted" | "error" }): ReactElement {
  return (
    <p role="status" className={tone === "error" ? "p-4 text-center text-[13px] text-rose-deep" : "p-4 text-center text-[13px] text-ink-muted"}>
      {children}
    </p>
  );
}

function FileImage({ file }: { file: WorkspaceFileView }): ReactElement {
  const url = useBase64ObjectUrl(file.base64 ?? null, file.mimeType);
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-vellum/45 p-4">
      {url ? <img src={url} alt={pathBasename(file.relPath)} className="max-h-full max-w-full rounded-lg object-contain shadow-sm" /> : null}
    </div>
  );
}

interface FileFocus {
  focusLine?: number;
  focusEndLine?: number;
  focusNonce?: number;
}

/** Text file with line-range and selected-text review comments, queued in a bar under the code. */
function CommentableFileText({
  file,
  text,
  projectId,
  seatId,
  relPath,
  focusLine,
  focusEndLine,
  focusNonce,
}: FileFocus & { file: WorkspaceFileView; text: string; projectId: ProjectId; seatId: SeatId | undefined; relPath: string }): ReactElement {
  const { t } = useI18n();
  const reviewKey = fileReviewKey(projectId, seatId, relPath);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const target = useMemo<LineCommentTarget>(() => ({ targetKind: "file", relPath, seatId, title: pathBasename(relPath) }), [relPath, seatId]);
  const review = useViewerLineComments({ reviewKey, target, containerRef });
  return (
    <>
      {file.truncated ? (
        <p role="note" className="flex-none border-b border-amber/40 bg-amber/10 px-3 py-1 text-[11.5px] font-bold text-ink-soft">
          {t("fileViewer.truncated")}
        </p>
      ) : null}
      <CodeLinesView
        code={text}
        lang={pathExtension(file.relPath)}
        focusStart={focusLine}
        focusEnd={focusEndLine}
        focusNonce={focusNonce}
        ariaLabel={file.relPath}
        className="flex-1"
        containerRef={containerRef}
        selectedRange={review.selectedRange}
        commentedLines={review.commentedLines}
        onGutterPointerDown={review.onGutterPointerDown}
        onGutterPointerEnter={review.onGutterPointerEnter}
      />
      <ViewerReviewBar reviewKey={reviewKey} sourceProjectId={projectId} />
      {review.layer}
    </>
  );
}

function FileBody({
  file,
  projectId,
  seatId,
  relPath,
  focusLine,
  focusEndLine,
  focusNonce,
}: FileFocus & {
  file: WorkspaceFileView;
  projectId: ProjectId;
  seatId: SeatId | undefined;
  relPath: string;
}): ReactElement {
  const { t } = useI18n();
  if (file.binary && isImageMime(file.mimeType) && file.base64 !== undefined && !file.truncated) return <FileImage file={file} />;
  if (file.binary || file.text === undefined) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-[13px] text-ink-muted">
        <FileWarning size={28} aria-hidden="true" className="text-oak-light" />
        <p>{file.binary && isImageMime(file.mimeType) && file.truncated ? t("fileViewer.imageTooLarge") : t("fileViewer.binary")}</p>
      </div>
    );
  }
  return (
    <CommentableFileText
      file={file}
      text={file.text}
      projectId={projectId}
      seatId={seatId}
      relPath={relPath}
      focusLine={focusLine}
      focusEndLine={focusEndLine}
      focusNonce={focusNonce}
    />
  );
}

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

  const header = (
    <>
      <FileCode2 size={15} aria-hidden="true" className="flex-none text-oak" />
      <span title={shownPath} className="min-w-[5rem] flex-1 truncate font-mono text-[12.5px] font-bold text-ink">
        {shownPath}
      </span>
      {tab.focusLine !== undefined ? (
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
      {file ? (
        <GuildBadge size="sm" tone="neutral" variant="outline" title={file.mimeType} className="max-w-[34%] min-w-0 shrink font-mono">
          <span className="min-w-0 truncate">
            {file.mimeType} · {formatBytes(locale, file.byteSize)}
          </span>
        </GuildBadge>
      ) : null}
      <GuildButton
        size="xs"
        variant="ghost"
        iconOnly
        aria-label={t("fileViewer.copyPath")}
        title={t("fileViewer.copyPath")}
        onClick={() => copyToClipboard(shownPath)}
      >
        <Copy />
      </GuildButton>
      <WorkspacePathButtons target={projectId !== undefined && relPath !== undefined ? { projectId, relPath, seatId } : null} />
      {enabled ? (
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("common.refresh")} title={t("common.refresh")} onClick={query.reload}>
          <RotateCw />
        </GuildButton>
      ) : null}
    </>
  );

  let body: ReactElement;
  if (!enabled) body = <PaneNote>{t("workbench.pane.unavailable")}</PaneNote>;
  else if (file) {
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
        <FileBody file={file} projectId={projectId} seatId={seatId} relPath={relPath} focusLine={tab.focusLine} focusEndLine={tab.focusEndLine} focusNonce={tab.focusNonce} />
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

/**
 * Workbench artifact tab: one pinned artifact filling its column. HTML renders in the strict sandbox
 * (with the untrusted-project external HTTPS opt-in) or as line-numbered source; Markdown renders
 * rich or as source; text and code render line-numbered and highlighted; media render centered.
 * Source rows carry `data-line` for line-range and comment tools. The header keeps the viewing
 * controls (Rendered / Source, full screen); path, OS and chat actions sit in its `⋯` menu.
 */
import type { ArtifactVersion, WhiteboardArtifact } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildSelect } from "../../ui";
import { toArtifactDraftRef } from "../inspector/composer/composerModel";
import { artifactReviewKey } from "../review/reviewDraftStore";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import type { HtmlViewMode } from "../shared/artifactPreview";
import {
  ArtifactFullscreenModal,
  ArtifactView,
  artifactContentSource,
  canOpenArtifactFullscreen,
  isHtmlArtifact,
  useArtifactContent,
  useArtifactFrameUrl,
} from "../shared/artifactPreview";
import { useArtifactPinMenuItem } from "../shared/artifactPin";
import { resolveArtifactProvenance } from "../shared/artifactProvenance";
import { useFormatters } from "../shared/format";
import { CodeLinesView } from "../shared/HighlightedCode";
import { languageForPath } from "../shared/highlightCode";
import { workspaceDocumentDirectory } from "../shared/markdownParser";
import { CommentableMarkdown } from "../shared/RichDocumentPreview";
import { useSessionStableLoad } from "../shared/useSessionStableLoad";
import { ViewerDetails, ViewerHeader } from "./ViewerChrome";
import { WorkbenchPaneLayout } from "./WorkbenchPaneLayout";

function artifactCommentTarget({ artifactId, sourceRelPath, title }: WhiteboardArtifact): LineCommentTarget {
  return { targetKind: "artifact", artifactId, relPath: sourceRelPath, title };
}

/** Line-numbered source (code, text, HTML or Markdown source) with line-range and selected-text comments. */
function CommentableSource({ artifact, code, lang }: { artifact: WhiteboardArtifact; code: string; lang: string }): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const target = useMemo(() => artifactCommentTarget(artifact), [artifact]);
  const review = useViewerLineComments({ reviewKey: artifactReviewKey(artifact.artifactId), target, containerRef });
  return (
    <>
      <CodeLinesView
        code={code}
        lang={lang}
        ariaLabel={artifact.title}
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

/** Every saved version, newest first; empty while there is only one or the list is not here yet. */
function useArtifactVersions({ projectId, artifactId, version = 1 }: WhiteboardArtifact): readonly ArtifactVersion[] {
  const canList = useGuildStore((state) => state.capabilities.artifactPinning);
  const load = useSessionStableLoad(canList && version > 1 ? `artifact-versions\0${projectId}\0${artifactId}\0${version}` : null, (client) =>
    client.listArtifactVersions(projectId, artifactId),
  );
  return useMemo(() => (load.state === "ready" ? [...load.value].sort((a, b) => b.version - a.version) : []), [load]);
}

export function ArtifactViewerPane({ artifact }: { artifact: WhiteboardArtifact }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const [mode, setMode] = useState<HtmlViewMode>("rendered");
  const versions = useArtifactVersions(artifact);
  /** Null follows the newest version. */
  const [pastVersion, setPastVersion] = useState<number | null>(null);
  const shown = pastVersion === null ? null : (versions.find((item) => item.version === pastVersion) ?? null);
  const isPast = pastVersion !== null;
  // While the list of versions is read again, the picked one stays on show.
  const past = pastVersion === null ? null : (shown ?? { version: pastVersion, byteSize: artifact.byteSize });
  const pinItem = useArtifactPinMenuItem(artifact);
  // The frame fetches the page itself. Remotely its source waits for that, so the same bytes do not share a
  // slow link with it.
  const showsFrameFirst = useArtifactFrameUrl(artifact) !== null && isHtmlArtifact(artifact) && !isPast;
  const remote = useGuildStore((state) => state.transportMode === "companion");
  const [frameLoaded, setFrameLoaded] = useState(false);
  const content = useArtifactContent(artifact, !(showsFrameFirst && remote) || frameLoaded || mode === "source", past);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [fullscreenMounted, setFullscreenMounted] = useState(false);
  const { branch, commit, relPath, producer } = resolveArtifactProvenance(artifact);
  const source = artifactContentSource(content);
  const allowFullscreen =
    content.kind !== "loading" &&
    canOpenArtifactFullscreen(artifact, content) &&
    !(content.kind === "markdown" || content.kind === "text" || (content.kind === "image" && mode === "source"));
  const reviewKey = artifactReviewKey(artifact.artifactId);
  const commentTarget = useMemo(() => artifactCommentTarget(artifact), [artifact]);

  const header = (
    <ViewerHeader
      mime={artifact.mimeType}
      name={relPath}
      title={artifact.title}
      picker={
        versions.length > 1 ? (
          <GuildSelect
            size="sm"
            aria-label={t("whiteboard.artifacts.versionPicker")}
            value={String(pastVersion ?? versions[0]!.version)}
            onChange={(value) => setPastVersion(Number(value) === versions[0]!.version ? null : Number(value))}
            options={versions.map((item) => ({
              value: String(item.version),
              label: `${t("whiteboard.artifacts.version", { version: item.version })} · ${relative(item.createdAt)}`,
            }))}
            className="flex-none"
          />
        ) : null
      }
      mode={mode}
      onModeChange={source !== null || (showsFrameFirst && content.kind === "loading") ? setMode : undefined}
      onFullscreen={
        allowFullscreen
          ? () => {
              setFullscreenMounted(true);
              setFullscreenOpen(true);
            }
          : undefined
      }
      menuTarget={{ kind: "artifact", artifactId: artifact.artifactId, projectId: artifact.projectId, artifact, ...(past ? { version: past.version } : {}) }}
      menuExtra={pinItem ? [pinItem] : undefined}
    />
  );

  let body: ReactElement;
  if (isPast) {
    // Read only: comments and the served page are about the newest version.
    body = (
      <div className="flex min-h-0 flex-1 flex-col p-2">
        {source !== null && mode === "source" ? (
          <CodeLinesView code={source.text} lang={source.lang} ariaLabel={artifact.title} className="flex-1" toolbar />
        ) : content.kind === "text" ? (
          <CodeLinesView code={content.text} lang={languageForPath(relPath)} ariaLabel={artifact.title} className="flex-1" toolbar />
        ) : fullscreenOpen && (content.kind === "video" || content.kind === "html") ? null : (
          <ArtifactView content={content} title={artifact.title} large />
        )}
      </div>
    );
  } else if (source !== null && mode === "source") {
    body = <CommentableSource artifact={artifact} code={source.text} lang={source.lang} />;
  } else if (content.kind === "markdown") {
    const isGenerated = artifact.provenance?.kind === "generated";
    const baseDir = isGenerated ? undefined : (workspaceDocumentDirectory(relPath) ?? undefined);
    const seatId = isGenerated ? undefined : (artifact.pinnedBySeatId ?? undefined);
    body = (
      <CommentableMarkdown
        text={content.text}
        reviewKey={reviewKey}
        target={commentTarget}
        richContext={{
          projectId: artifact.projectId,
          ...(seatId ? { seatId } : {}),
          ...(baseDir ? { baseDir } : {}),
        }}
      />
    );
  } else if (content.kind === "text") {
    body = <CommentableSource artifact={artifact} code={content.text} lang={languageForPath(relPath)} />;
  } else {
    body = (
      <div className="flex min-h-0 flex-1 flex-col p-2">
        {fullscreenOpen && (content.kind === "video" || content.kind === "html") ? null : (
          <ArtifactView
            content={content}
            title={artifact.title}
            large
            htmlMode={content.kind === "loading" ? mode : "rendered"}
            artifact={artifact}
            onFrameLoad={() => setFrameLoaded(true)}
          />
        )}
      </div>
    );
  }

  return (
    <WorkbenchPaneLayout header={header} scroll={false} padded={false}>
      <ViewerDetails
        origin={`${
          producer !== null
            ? t("artifacts.generated", { producer })
            : t("artifacts.repo", {
                branch: branch ?? "-",
                commit: commit && /^[0-9a-f]{9,}$/i.test(commit) ? commit.slice(0, 8) : (commit || "-"),
              })
        } · ${relPath}`}
        mime={shown?.mimeType ?? artifact.mimeType}
        byteSize={shown?.byteSize ?? artifact.byteSize}
        sandboxed={content.kind === "html" || (showsFrameFirst && content.kind === "loading")}
      />
      {body}
      {isPast ? null : <ViewerReviewBar reviewKey={reviewKey} sourceProjectId={artifact.projectId} artifactRef={toArtifactDraftRef(artifact)} />}
      {fullscreenMounted ? (
        <ArtifactFullscreenModal
          artifact={artifact}
          content={content}
          open={fullscreenOpen}
          onClose={() => setFullscreenOpen(false)}
          subtitle={relPath}
          htmlMode={mode}
          onHtmlModeChange={setMode}
          isPastVersion={isPast}
        />
      ) : null}
    </WorkbenchPaneLayout>
  );
}

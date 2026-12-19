/**
 * Workbench artifact tab: one pinned artifact filling its column. HTML renders in the strict sandbox
 * (with the untrusted-project external HTTPS opt-in) or as line-numbered source; Markdown renders
 * rich or as source; text and code render line-numbered and highlighted; media render centered.
 * Source rows carry `data-line` for line-range and comment tools. The header keeps the viewing
 * controls (Rendered / Source, full screen); path, OS and chat actions sit in its `⋯` menu.
 */
import type { WhiteboardArtifact } from "@acr/shared-types";
import { GitCommitHorizontal, Maximize2, ShieldCheck } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { GuildBadge, GuildButton } from "../../ui";
import { toArtifactDraftRef } from "../inspector/composer/composerModel";
import { artifactReviewKey } from "../review/reviewDraftStore";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import type { HtmlViewMode } from "../shared/artifactPreview";
import { ArtifactFullscreenModal, ArtifactView, canOpenArtifactFullscreen, useArtifactContent } from "../shared/artifactPreview";
import { ArtifactKindIcon, resolveArtifactProvenance } from "../shared/ArtifactCard";
import { formatBytes } from "../shared/format";
import { CodeLinesView } from "../shared/HighlightedCode";
import { languageForPath } from "../shared/highlightCode";
import { workspaceDocumentDirectory } from "../shared/markdownParser";
import { RichMenuButton } from "../shared/RichContextMenu";
import { CommentableMarkdown, PreviewModeToggle } from "../shared/RichDocumentPreview";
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

export function ArtifactViewerPane({ artifact }: { artifact: WhiteboardArtifact }): ReactElement {
  const { t, locale } = useI18n();
  const content = useArtifactContent(artifact, true);
  const [mode, setMode] = useState<HtmlViewMode>("rendered");
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [fullscreenMounted, setFullscreenMounted] = useState(false);
  const { branch, commit, relPath, producer } = resolveArtifactProvenance(artifact);
  const hasSource = content.kind === "html" || content.kind === "markdown";
  const allowFullscreen = content.kind !== "loading" && canOpenArtifactFullscreen(artifact, content) && !(content.kind === "markdown" || content.kind === "text");
  const reviewKey = artifactReviewKey(artifact.artifactId);
  const commentTarget = useMemo(() => artifactCommentTarget(artifact), [artifact]);

  const header = (
    <>
      <ArtifactKindIcon artifact={artifact} />
      <span title={artifact.title} className="pcr-display min-w-[5rem] flex-1 truncate text-[13.5px] text-ink">
        {artifact.title}
      </span>
      {hasSource ? <PreviewModeToggle mode={mode} onChange={setMode} /> : null}
      {allowFullscreen ? (
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-label={t("whiteboard.artifacts.openFullscreen")}
          title={t("whiteboard.artifacts.openFullscreen")}
          onClick={() => {
            setFullscreenMounted(true);
            setFullscreenOpen(true);
          }}
        >
          <Maximize2 />
        </GuildButton>
      ) : null}
      <RichMenuButton target={{ kind: "artifact", artifactId: artifact.artifactId, projectId: artifact.projectId, artifact }} omit={["openPreview"]} />
    </>
  );

  let body: ReactElement;
  if (content.kind === "html" && mode === "source") {
    body = <CommentableSource artifact={artifact} code={content.html} lang="html" />;
  } else if (content.kind === "markdown" && mode === "source") {
    body = <CommentableSource artifact={artifact} code={content.text} lang="markdown" />;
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
          <ArtifactView content={content} title={artifact.title} large htmlMode="rendered" artifact={artifact} />
        )}
      </div>
    );
  }

  return (
    <WorkbenchPaneLayout header={header} scroll={false} padded={false}>
      <div className="flex min-w-0 flex-none items-center gap-1.5 border-b border-gold/25 px-3 py-1 text-[11.5px] text-ink-soft">
        <GitCommitHorizontal size={13} aria-hidden="true" className="flex-none" />
        <span title={relPath} className="min-w-0 flex-1 truncate font-mono">
          {producer !== null
            ? t("artifacts.generated", { producer })
            : t("artifacts.repo", {
                branch: branch ?? "-",
                commit: commit && /^[0-9a-f]{9,}$/i.test(commit) ? commit.slice(0, 8) : (commit || "-"),
              })}
          {" · "}
          {relPath}
        </span>
        <GuildBadge size="sm" tone="neutral" variant="outline" title={artifact.mimeType} className="max-w-[34%] min-w-0 shrink font-mono">
          <span className="min-w-0 truncate">
            {artifact.mimeType} · {formatBytes(locale, artifact.byteSize)}
          </span>
        </GuildBadge>
        {content.kind === "html" ? (
          <GuildBadge size="sm" tone="mint" variant="outline" icon={<ShieldCheck size={12} strokeWidth={2.4} />} title={t("whiteboard.artifacts.sandboxedHint")} className="flex-none">
            {t("whiteboard.artifacts.sandboxed")}
          </GuildBadge>
        ) : null}
      </div>
      {body}
      <ViewerReviewBar reviewKey={reviewKey} sourceProjectId={artifact.projectId} artifactRef={toArtifactDraftRef(artifact)} />
      {fullscreenMounted ? (
        <ArtifactFullscreenModal
          artifact={artifact}
          content={content}
          open={fullscreenOpen}
          onClose={() => setFullscreenOpen(false)}
          subtitle={relPath}
          htmlMode={mode}
          onHtmlModeChange={setMode}
        />
      ) : null}
    </WorkbenchPaneLayout>
  );
}

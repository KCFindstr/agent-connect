/**
 * Workbench artifact tab: one pinned artifact filling its column. HTML renders in the strict sandbox
 * (with the untrusted-project external HTTPS opt-in) or as line-numbered source; Markdown renders
 * rich or as source; text and code render line-numbered and highlighted; media render centered.
 * Source rows carry `data-line` for line-range and comment tools.
 */
import type { WhiteboardArtifact } from "@acr/shared-types";
import { AtSign, Code2, Copy, Eye, GitCommitHorizontal, Maximize2, ShieldCheck } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { GuildBadge, GuildButton } from "../../ui";
import { toArtifactDraftRef } from "../inspector/composer/composerModel";
import { artifactReviewKey } from "../review/reviewDraftStore";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import type { HtmlViewMode } from "../shared/artifactPreview";
import { ArtifactFullscreenModal, ArtifactView, canOpenArtifactFullscreen, useArtifactContent } from "../shared/artifactPreview";
import { ArtifactKindIcon, resolveArtifactProvenance } from "../shared/ArtifactCard";
import { copyToClipboard } from "../shared/clipboard";
import { formatBytes } from "../shared/format";
import { CodeLinesView } from "../shared/HighlightedCode";
import { MarkdownLite } from "../shared/MarkdownLite";
import { mentionArtifactInChat } from "../shared/mentionInChat";
import { pathExtension } from "../shared/richMedia";
import { WorkspacePathButtons } from "../shared/workspacePathActions";
import { WorkbenchPaneLayout } from "./WorkbenchPaneLayout";

function ModeToggle({ mode, onChange }: { mode: HtmlViewMode; onChange: (mode: HtmlViewMode) => void }): ReactElement {
  const { t } = useI18n();
  return (
    <div role="group" className="inline-flex flex-none items-center">
      <GuildButton
        size="xs"
        variant={mode === "rendered" ? "sky" : "ghost"}
        iconOnly
        aria-pressed={mode === "rendered"}
        aria-label={t("richOutput.html.preview")}
        title={t("richOutput.html.preview")}
        onClick={() => onChange("rendered")}
      >
        <Eye />
      </GuildButton>
      <GuildButton
        size="xs"
        variant={mode === "source" ? "sky" : "ghost"}
        iconOnly
        aria-pressed={mode === "source"}
        aria-label={t("richOutput.html.source")}
        title={t("richOutput.html.source")}
        onClick={() => onChange("source")}
      >
        <Code2 />
      </GuildButton>
    </div>
  );
}

/** Source lines of a passage picked from rendered Markdown, matching verbatim or by its first line. */
function locateSourceLines(source: string, selectedText: string): { startLine: number; endLine: number } | null {
  const normalizedSource = source.replace(/\r\n/g, "\n");
  const normalizedSelection = selectedText.replace(/\r\n/g, "\n").trim();
  if (normalizedSelection === "") return null;
  const countLines = (text: string): number => text.split("\n").length - 1;
  const exact = normalizedSource.indexOf(normalizedSelection);
  if (exact >= 0) {
    const startLine = countLines(normalizedSource.slice(0, exact)) + 1;
    return { startLine, endLine: startLine + countLines(normalizedSelection) };
  }
  const firstLine = normalizedSelection.split("\n").find((line) => line.trim().length > 0)?.trim();
  if (!firstLine) return null;
  const approx = normalizedSource.indexOf(firstLine);
  if (approx < 0) return null;
  const startLine = countLines(normalizedSource.slice(0, approx)) + 1;
  return { startLine, endLine: startLine + countLines(normalizedSelection) };
}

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

/** Rendered Markdown where any selected passage becomes a comment, located back in the source when possible. */
function CommentableMarkdown({ artifact, text }: { artifact: WhiteboardArtifact; text: string }): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const target = useMemo(() => artifactCommentTarget(artifact), [artifact]);
  const resolveLines = useCallback((selected: string) => locateSourceLines(text, selected), [text]);
  const review = useViewerLineComments({ reviewKey: artifactReviewKey(artifact.artifactId), target, containerRef, resolveLines });
  return (
    <div ref={containerRef} className="pcr-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3">
      <MarkdownLite text={text} className="mx-auto max-w-[80ch] text-[14px] leading-relaxed text-ink" richContext={{ projectId: artifact.projectId }} />
      {review.layer}
    </div>
  );
}

export function ArtifactViewerPane({ artifact }: { artifact: WhiteboardArtifact }): ReactElement {
  const { t, locale } = useI18n();
  const canMention = useUiStore((state) => state.workbenchHosted);
  const content = useArtifactContent(artifact, true);
  const [mode, setMode] = useState<HtmlViewMode>("rendered");
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [fullscreenMounted, setFullscreenMounted] = useState(false);
  const { branch, commit, relPath, producer } = resolveArtifactProvenance(artifact);
  const hasSource = content.kind === "html" || content.kind === "markdown";
  const allowFullscreen = content.kind !== "loading" && canOpenArtifactFullscreen(artifact, content) && !(content.kind === "markdown" || content.kind === "text");

  const header = (
    <>
      <ArtifactKindIcon artifact={artifact} />
      <span title={artifact.title} className="pcr-display min-w-[5rem] flex-1 truncate text-[13.5px] text-ink">
        {artifact.title}
      </span>
      <GuildBadge size="sm" tone="neutral" variant="outline" title={artifact.mimeType} className="max-w-[34%] min-w-0 shrink font-mono">
        <span className="min-w-0 truncate">
          {artifact.mimeType} · {formatBytes(locale, artifact.byteSize)}
        </span>
      </GuildBadge>
      {canMention ? (
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-label={t("artifacts.mentionInChat")}
          title={t("artifacts.mentionInChat")}
          onClick={() => mentionArtifactInChat(artifact)}
        >
          <AtSign />
        </GuildButton>
      ) : null}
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
    </>
  );

  let body: ReactElement;
  if (content.kind === "html" && mode === "source") {
    body = <CommentableSource artifact={artifact} code={content.html} lang="html" />;
  } else if (content.kind === "markdown" && mode === "source") {
    body = <CommentableSource artifact={artifact} code={content.text} lang="markdown" />;
  } else if (content.kind === "markdown") {
    body = <CommentableMarkdown artifact={artifact} text={content.text} />;
  } else if (content.kind === "text") {
    body = <CommentableSource artifact={artifact} code={content.text} lang={pathExtension(relPath)} />;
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
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("whiteboard.artifacts.copyPath")} title={t("whiteboard.artifacts.copyPath")} onClick={() => copyToClipboard(relPath)}>
          <Copy />
        </GuildButton>
        <WorkspacePathButtons
          target={
            artifact.provenance?.kind !== "generated" && relPath
              ? { projectId: artifact.projectId, relPath, seatId: artifact.pinnedBySeatId ?? undefined }
              : null
          }
        />
        {content.kind === "html" ? (
          <GuildBadge size="sm" tone="mint" variant="outline" icon={<ShieldCheck size={12} strokeWidth={2.4} />} title={t("whiteboard.artifacts.sandboxedHint")} className="flex-none">
            {t("whiteboard.artifacts.sandboxed")}
          </GuildBadge>
        ) : null}
        {hasSource ? <ModeToggle mode={mode} onChange={setMode} /> : null}
      </div>
      {body}
      <ViewerReviewBar reviewKey={artifactReviewKey(artifact.artifactId)} sourceProjectId={artifact.projectId} artifactRef={toArtifactDraftRef(artifact)} />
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

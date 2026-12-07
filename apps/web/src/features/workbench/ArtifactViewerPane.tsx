/**
 * Workbench artifact tab: one pinned artifact filling its column. HTML renders in the strict sandbox
 * (with the untrusted-project external HTTPS opt-in) or as line-numbered source; Markdown renders
 * rich or as source; text and code render line-numbered and highlighted; media render centered.
 * Source rows carry `data-line` for line-range and comment tools.
 */
import type { WhiteboardArtifact } from "@acr/shared-types";
import { AtSign, Code2, Copy, Eye, GitCommitHorizontal, Maximize2, ShieldCheck } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { GuildBadge, GuildButton } from "../../ui";
import type { HtmlViewMode } from "../shared/artifactPreview";
import { ArtifactFullscreenModal, ArtifactView, canOpenArtifactFullscreen, useArtifactContent } from "../shared/artifactPreview";
import { ArtifactKindIcon, resolveArtifactProvenance } from "../shared/ArtifactCard";
import { copyToClipboard } from "../shared/clipboard";
import { formatBytes } from "../shared/format";
import { CodeLinesView } from "../shared/HighlightedCode";
import { MarkdownLite } from "../shared/MarkdownLite";
import { mentionArtifactInChat } from "../shared/mentionInChat";
import { pathExtension } from "../shared/richMedia";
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
    body = <CodeLinesView code={content.html} lang="html" ariaLabel={artifact.title} className="flex-1" />;
  } else if (content.kind === "markdown" && mode === "source") {
    body = <CodeLinesView code={content.text} lang="markdown" ariaLabel={artifact.title} className="flex-1" />;
  } else if (content.kind === "markdown") {
    body = (
      <div className="pcr-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <MarkdownLite text={content.text} className="mx-auto max-w-[80ch] text-[14px] leading-relaxed text-ink" richContext={{ projectId: artifact.projectId }} />
      </div>
    );
  } else if (content.kind === "text") {
    body = <CodeLinesView code={content.text} lang={pathExtension(relPath)} ariaLabel={artifact.title} className="flex-1" />;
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
            : t("artifacts.repo", { branch: branch ?? "-", commit: (commit ?? "").slice(0, 8) || "-" })}
          {" · "}
          {relPath}
        </span>
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("whiteboard.artifacts.copyPath")} title={t("whiteboard.artifacts.copyPath")} onClick={() => copyToClipboard(relPath)}>
          <Copy />
        </GuildButton>
        {content.kind === "html" ? (
          <GuildBadge size="sm" tone="mint" variant="outline" icon={<ShieldCheck size={12} strokeWidth={2.4} />} title={t("whiteboard.artifacts.sandboxedHint")} className="flex-none">
            {t("whiteboard.artifacts.sandboxed")}
          </GuildBadge>
        ) : null}
        {hasSource ? <ModeToggle mode={mode} onChange={setMode} /> : null}
      </div>
      {body}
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

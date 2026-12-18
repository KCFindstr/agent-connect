/**
 * Viewer pieces shared by the file, artifact and attachment panes: the Rendered / Source toggle,
 * rendered Markdown that takes review comments, and a sandboxed frame for raw HTML text (workspace
 * files) that goes through the same inline preview protocol as chat HTML embeds.
 */
import type { InlineHtmlPreviewHandle, ProjectId, SeatId } from "@acr/shared-types";
import { Code2, Eye } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildButton, cx } from "../../ui";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { createArtifactFrameToken, isArtifactEscapeMessage } from "./artifactPreview";
import type { PreviewMode } from "./documentPreview";
import { locateSourceLines } from "./documentPreview";
import { HtmlFrame } from "./InlineHtmlArtifact";
import type { MarkdownRichContext } from "./MarkdownLite";
import { MarkdownLite } from "./MarkdownLite";
import { contentKey } from "./richMedia";

/** Icon-only Rendered / Source switch for pane headers. */
export function PreviewModeToggle({ mode, onChange }: { mode: PreviewMode; onChange: (mode: PreviewMode) => void }): ReactElement {
  const { t } = useI18n();
  return (
    <div role="group" aria-label={t("fileViewer.viewMode")} className="inline-flex flex-none items-center">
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

/** Rendered Markdown where any selected passage becomes a review comment, located back in the source when possible. */
export function CommentableMarkdown({
  text,
  reviewKey,
  target,
  richContext,
}: {
  text: string;
  reviewKey: string;
  /** Memoize: a new object re-keys the comment layer. */
  target: LineCommentTarget;
  richContext?: MarkdownRichContext;
}): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const resolveLines = useCallback((selected: string) => locateSourceLines(text, selected), [text]);
  const review = useViewerLineComments({ reviewKey, target, containerRef, resolveLines });
  return (
    <div ref={containerRef} className="pcr-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3">
      <MarkdownLite text={text} className="mx-auto max-w-[80ch] text-[14px] leading-relaxed text-ink" richContext={richContext} />
      {review.layer}
    </div>
  );
}

interface Registration {
  scope: string;
  handle: InlineHtmlPreviewHandle | null;
}

/**
 * Raw HTML text in the strict sandbox (`allow-scripts` only, opaque origin). The desktop app and a
 * Remote PC grant serve it through the registered inline preview protocol, because the app's CSP
 * would block scripts in a `srcDoc`; other transports (and a failed registration) use the strict-CSP
 * `srcDoc`. External assets stay blocked. `onEscape` lets a full-screen view close on Escape pressed
 * inside the frame.
 */
export function SandboxedHtmlDocument({
  html,
  title,
  projectId,
  seatId,
  sourceRelPath,
  onEscape,
  className,
}: {
  html: string;
  title: string;
  projectId: ProjectId | undefined;
  seatId?: SeatId;
  /** Verified workspace-relative path of the HTML file, used to scope `<base href>` to its directory. */
  sourceRelPath?: string;
  onEscape?: () => void;
  className?: string;
}): ReactElement {
  const { t } = useI18n();
  const protocol = useGuildStore((state) => state.capabilities.inlineHtmlProtocol);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const useProtocol = protocol && projectId !== undefined;
  const scope = `${sessionGen}\u0001${projectId ?? ""}\u0001${seatId ?? ""}\u0001${sourceRelPath ?? ""}\u0001${contentKey(html)}`;
  const [registration, setRegistration] = useState<Registration | null>(null);
  const hasEscape = onEscape !== undefined;
  const escapeToken = useMemo(() => (hasEscape ? createArtifactFrameToken() : undefined), [hasEscape]);
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const frameRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    if (!useProtocol || projectId === undefined) {
      setRegistration(null);
      return undefined;
    }
    let alive = true;
    let pending: Promise<InlineHtmlPreviewHandle>;
    try {
      pending = getClient().registerInlineHtmlPreview({
        projectId,
        html,
        allowExternal: false,
        strictOffline: true,
        ...(seatId ? { seatId } : {}),
        ...(sourceRelPath ? { sourceRelPath } : {}),
      });
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(
      (handle) => {
        if (alive) setRegistration({ scope, handle });
      },
      () => {
        if (alive) setRegistration({ scope, handle: null });
      },
    );
    return () => {
      alive = false;
    };
  }, [useProtocol, projectId, seatId, sourceRelPath, html, scope]);

  useEffect(() => {
    if (!escapeToken) return undefined;
    const handleMessage = (event: MessageEvent): void => {
      const frameWindow = frameRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      if (isArtifactEscapeMessage(event.data, escapeToken)) onEscapeRef.current?.();
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [escapeToken]);

  const current = registration?.scope === scope ? registration : null;
  return (
    <div className={cx("min-h-0 flex-1 overflow-hidden rounded-xl border border-gold/50 bg-white", className)}>
      {useProtocol && current === null ? (
        <p role="status" className="px-3 py-2 text-[12px] text-ink-muted">
          {t("common.loading")}
        </p>
      ) : (
        <HtmlFrame title={title} html={html} handle={current?.handle ?? null} escapeToken={escapeToken} frameRef={frameRef} />
      )}
    </div>
  );
}

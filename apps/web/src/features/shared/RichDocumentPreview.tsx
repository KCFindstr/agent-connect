/**
 * Viewer pieces shared by the file, artifact and attachment panes: rendered Markdown
 * that takes review comments, and a sandboxed frame for raw HTML text (workspace files) that goes
 * through the same inline preview protocol as chat HTML embeds.
 */
import type { InlineHtmlPreviewHandle, ProjectId, SeatId } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { cx } from "../../ui";
import type { LineCommentTarget } from "../review/useViewerLineComments";
import { useViewerLineComments } from "../review/useViewerLineComments";
import { createArtifactFrameToken, isArtifactEscapeMessage } from "./artifactSandbox";
import { ExternalAssetsBar } from "./ExternalAssetsBar";
import { locateSourceLines } from "./documentPreview";
import { HtmlFrame } from "./InlineHtmlArtifact";
import type { MarkdownRichContext } from "./MarkdownLite";
import { MarkdownLite } from "./MarkdownLite";
import { isRefusal, useSessionStableLoad } from "./useSessionStableLoad";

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

/**
 * Raw HTML text in the strict sandbox (`allow-scripts` only, opaque origin). The desktop app and a
 * Remote PC grant serve it through the registered inline preview protocol, because the app's CSP
 * would block scripts in a `srcDoc`; other transports (and a failed registration) use the strict-CSP
 * `srcDoc`. External assets stay blocked: `external` offers the same one-click HTTPS opt-in as pinned
 * artifacts, and project trust never turns it on by itself. `onEscape` lets a full-screen view close on
 * Escape pressed inside the frame.
 */
export function SandboxedHtmlDocument({
  html,
  title,
  projectId,
  seatId,
  sourceRelPath,
  external,
  onEscape,
  className,
}: {
  html: string;
  title: string;
  projectId: ProjectId | undefined;
  seatId?: SeatId;
  /** Verified workspace-relative path of the HTML file, used to scope `<base href>` to its directory. */
  sourceRelPath?: string;
  /** The user's choice for this document's external HTTPS assets; omit to keep it offline with no offer. */
  external?: { allowed: boolean; allow: () => void };
  onEscape?: () => void;
  className?: string;
}): ReactElement {
  const { t } = useI18n();
  const protocol = useGuildStore((state) => state.capabilities.inlineHtmlProtocol);
  const useProtocol = protocol && projectId !== undefined;
  const hasEscape = onEscape !== undefined;
  const escapeToken = useMemo(() => (hasEscape ? createArtifactFrameToken() : undefined), [hasEscape]);
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const frameRef = useRef<HTMLIFrameElement | null>(null);

  const allowExternal = external?.allowed === true;
  const [renewals, setRenewals] = useState(0);
  const renew = useCallback(() => setRenewals((value) => value + 1), []);
  const registration = useSessionStableLoad<InlineHtmlPreviewHandle>(
    useProtocol ? `html\0${projectId}\0${seatId ?? ""}\0${sourceRelPath ?? ""}\0${allowExternal ? "1" : "0"}\0${renewals}` : null,
    (client) =>
      projectId === undefined
        ? Promise.reject(new Error("missing project"))
        : client.registerInlineHtmlPreview({
            projectId,
            html,
            allowExternal,
            strictOffline: !allowExternal,
            ...(seatId ? { seatId } : {}),
            ...(sourceRelPath ? { sourceRelPath } : {}),
          }),
    { input: html, keepFailure: isRefusal },
  );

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

  const handle = registration.state === "ready" ? registration.value : null;
  const offerExternal = external !== undefined && handle !== null && handle.url !== "" && handle.hasExternalUrls && !handle.externalAllowed;
  return (
    <div className={cx("flex min-h-0 flex-1 flex-col gap-1.5", className)}>
      {offerExternal ? <ExternalAssetsBar busy={false} onAllow={external.allow} /> : null}
      <div className="min-h-0 flex-1 overflow-hidden rounded-xl border border-gold/50 bg-white">
        {useProtocol && registration.state === "loading" ? (
          <p role="status" className="px-3 py-2 text-[12px] text-ink-muted">
            {t("common.loading")}
          </p>
        ) : (
          <HtmlFrame title={title} html={html} handle={handle} escapeToken={escapeToken} frameRef={frameRef} onRenew={renew} />
        )}
      </div>
    </div>
  );
}

/**
 * Inline preview of a pinned artifact, shared by the Seat Inspector and the Whiteboard: the bytes come
 * from the transport (the daemon's verified blob, or the demo's seeded files), and the MIME type picks
 * the view. Every view opens full screen: text reads in a wide column, media fills the window.
 */
import type { WhiteboardArtifact } from "@acr/shared-types";
import { Maximize2 } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import { useI18n } from "../../i18n";
import { getClient } from "../../stores/guild/support";
import { GuildButton, GuildModal, cx } from "../../ui";
import { MarkdownLite } from "./MarkdownLite";
import { OakConsole } from "./OakConsole";

export type ArtifactContent =
  | { kind: "loading" }
  | { kind: "markdown" | "text"; text: string }
  | { kind: "image" | "video" | "audio"; url: string }
  | { kind: "unavailable" };

const MARKDOWN_PATH = /\.(md|markdown|mdx)$/i;

/** How to show these bytes: media by MIME type, anything that decodes as UTF-8 as text. */
export function classifyArtifact(rawMime: string, relPath: string, bytes: Uint8Array): ArtifactContent | { kind: "media"; media: "image" | "video" | "audio" } {
  const mime = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
  const family = mime.split("/")[0];
  if (family === "image" || family === "video" || family === "audio") return { kind: "media", media: family };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\u0000")) return { kind: "unavailable" };
    return { kind: mime === "text/markdown" || MARKDOWN_PATH.test(relPath) ? "markdown" : "text", text };
  } catch {
    return { kind: "unavailable" };
  }
}

function useArtifactContent(artifact: WhiteboardArtifact): ArtifactContent {
  const [content, setContent] = useState<ArtifactContent>({ kind: "loading" });
  useEffect(() => {
    let alive = true;
    let url: string | null = null;
    setContent({ kind: "loading" });
    getClient()
      .readWhiteboardArtifact(artifact.projectId, artifact.artifactId)
      .then(({ mime, bytes }) => {
        if (!alive) return;
        const shown = classifyArtifact(mime, artifact.sourceRelPath, bytes);
        if (shown.kind !== "media") {
          setContent(shown);
          return;
        }
        url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
        setContent({ kind: shown.media, url });
      })
      .catch(() => {
        if (alive) setContent({ kind: "unavailable" });
      });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [artifact.projectId, artifact.artifactId, artifact.sourceRelPath]);
  return content;
}

function ArtifactView({ content, title, large }: { content: ArtifactContent; title: string; large: boolean }): ReactElement {
  const { t } = useI18n();
  switch (content.kind) {
    case "loading":
      return <p className="px-3 py-2 text-[12px] text-ink-muted">{t("common.loading")}</p>;
    case "markdown":
      return (
        <div className={cx("pcr-scroll overflow-auto rounded-xl border border-gold/50 bg-vellum/55", large ? "mx-auto h-full w-full max-w-[80ch] px-6 py-4" : "max-h-72 px-3 py-2")}>
          <MarkdownLite text={content.text} className={cx("leading-relaxed text-ink", large ? "text-[15px]" : "text-[12.5px]")} />
        </div>
      );
    case "text":
      return (
        <OakConsole wrap className={large ? "h-full" : undefined} maxHeightClassName={large ? "h-full" : "max-h-72"}>
          {content.text}
        </OakConsole>
      );
    case "image":
      return (
        <div className={cx("flex items-center justify-center rounded-xl border border-gold/50 bg-vellum/55", large ? "h-full p-4" : "p-3")}>
          <img src={content.url} alt={title} className={cx("rounded-lg object-contain", large ? "h-full w-full" : "max-h-40 w-auto")} />
        </div>
      );
    case "video":
      return (
        <div className={cx("flex items-center justify-center rounded-xl bg-oak-deep", large ? "h-full" : "")}>
          <video src={content.url} controls className={cx("w-full rounded-xl", large ? "max-h-full" : "max-h-48")} />
        </div>
      );
    case "audio":
      return <audio src={content.url} controls className="w-full" />;
    case "unavailable":
      return (
        <p className="rounded-xl border border-dashed border-gold/50 bg-vellum/45 px-2.5 py-2 text-[12px] leading-snug text-ink-muted">
          {t("whiteboard.artifacts.previewUnavailable")}
        </p>
      );
  }
}

export function ArtifactPreviewBox({ artifact }: { artifact: WhiteboardArtifact }): ReactElement {
  const { t } = useI18n();
  const content = useArtifactContent(artifact);
  const [fullscreen, setFullscreen] = useState(false);
  // Audio has nothing to enlarge; a video plays in one place at a time, so the inline player steps aside.
  const canExpand = content.kind !== "loading" && content.kind !== "unavailable" && content.kind !== "audio";
  return (
    <div className="relative">
      {fullscreen && content.kind === "video" ? null : <ArtifactView content={content} title={artifact.title} large={false} />}
      {canExpand ? (
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-label={t("whiteboard.artifacts.fullscreen")}
          title={t("whiteboard.artifacts.fullscreen")}
          className="absolute end-1.5 top-1.5"
          onClick={() => setFullscreen(true)}
        >
          <Maximize2 />
        </GuildButton>
      ) : null}
      <GuildModal open={fullscreen} onClose={() => setFullscreen(false)} size="full" fixedHeight title={artifact.title}>
        <div className="h-[calc(100dvh_-_9rem)] min-h-0">
          <ArtifactView content={content} title={artifact.title} large />
        </div>
      </GuildModal>
    </div>
  );
}

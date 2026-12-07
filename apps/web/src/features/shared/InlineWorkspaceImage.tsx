/**
 * Inline Markdown image. Pinned artifacts and workspace files load through the active transport once
 * the image nears the viewport, become a `blob:` URL that is revoked on change or unmount, and open
 * their workbench tab on click (Shift+Click opens beside). Remote `http(s)` images are never fetched
 * automatically (no tracking pings): they render as a click-to-open chip instead.
 */
import type { ProjectId, SeatId } from "@acr/shared-types";
import { ExternalLink, Image as ImageIcon, ImageOff } from "lucide-react";
import type { MouseEvent, ReactElement } from "react";
import { useEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { openRichTarget } from "../workbench/openRichTarget";
import type { MarkdownImageSource } from "./markdownParser";
import { base64ToBytes, isImageMime, pathBasename, useInView } from "./richMedia";

/** Upper bound requested for a workspace image read. */
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

type ImageState = { kind: "idle" } | { kind: "loading" } | { kind: "ready"; url: string } | { kind: "unavailable" };

function findArtifactProject(
  boards: Readonly<Record<string, { artifacts: ReadonlyArray<{ artifactId: string }> }>>,
  artifactId: string,
): string | undefined {
  for (const [projectId, board] of Object.entries(boards)) {
    if (board.artifacts.some((artifact) => artifact.artifactId === artifactId)) return projectId;
  }
  return undefined;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

async function loadImageBytes(
  source: Exclude<MarkdownImageSource, { kind: "external" }>,
  projectId: ProjectId,
  seatId: SeatId | undefined,
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const client = getClient();
  if (source.kind === "artifact") {
    const { mime, bytes } = await client.readWhiteboardArtifact(projectId, source.artifactId);
    return isImageMime(mime) ? { bytes, mimeType: mime } : null;
  }
  const file = await client.readWorkspaceFile(projectId, source.relPath, {
    ...(seatId ? { seatId } : {}),
    maxBytes: MAX_INLINE_IMAGE_BYTES,
  });
  if (file.truncated || !isImageMime(file.mimeType)) return null;
  if (file.base64 !== undefined) {
    const bytes = base64ToBytes(file.base64);
    return bytes ? { bytes, mimeType: file.mimeType } : null;
  }
  // SVG may come back as text; inside `<img>` its scripts never run.
  if (file.text !== undefined) return { bytes: new TextEncoder().encode(file.text), mimeType: file.mimeType };
  return null;
}

export interface InlineWorkspaceImageProps {
  alt: string;
  source: MarkdownImageSource;
  projectId?: ProjectId;
  seatId?: SeatId;
  /** The workbench can open the image's artifact / file tab. */
  interactive: boolean;
}

function ExternalImageChip({ alt, url }: { alt: string; url: string }): ReactElement {
  const { t } = useI18n();
  const host = hostOf(url);
  return (
    <button
      type="button"
      title={`${t("richOutput.image.openInBrowser")}\n${url}`}
      onClick={() => void openRichTarget({ kind: "external", url })}
      className="rc-chip my-0.5 cursor-pointer border-sky/45 bg-sky/8 text-sky-deep hover:border-sky/70 hover:bg-sky/18"
    >
      <ImageIcon aria-hidden="true" />
      <span className="flex-none">{t("richOutput.image.external")}</span>
      <bdi className="min-w-0 truncate font-semibold opacity-85">{alt.trim() ? `${alt.trim()} (${host})` : host}</bdi>
      <ExternalLink aria-hidden="true" />
    </button>
  );
}

function LocalImage({ alt, source, projectId: contextProjectId, seatId, interactive }: InlineWorkspaceImageProps & { source: Exclude<MarkdownImageSource, { kind: "external" }> }): ReactElement {
  const { t } = useI18n();
  const canReadWorkspace = useGuildStore((state) => state.capabilities.workspaceFileRead);
  const canPreviewArtifact = useGuildStore((state) => state.capabilities.artifactPreview);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const artifactId = source.kind === "artifact" ? source.artifactId : null;
  const projectId = useGuildStore((state) =>
    contextProjectId ?? (artifactId ? findArtifactProject(state.whiteboardsByProject, artifactId) : undefined),
  );
  const sourceKey = source.kind === "artifact" ? `a:${source.artifactId}` : `w:${source.relPath}`;
  const requestKey = `${sessionGen}\0${projectId ?? ""}\0${seatId ?? ""}\0${sourceKey}`;
  // A streaming message re-parses on every chunk: key the load on `requestKey`, not object identity.
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const [requested, setRequested] = useState(false);
  const [viewRef, inView] = useInView<HTMLSpanElement>({ enabled: !requested });
  const [stored, setStored] = useState<{ key: string; state: ImageState }>({ key: "", state: { kind: "idle" } });
  const state: ImageState = stored.key === requestKey ? stored.state : { kind: "idle" };

  useEffect(() => {
    if (inView) setRequested(true);
  }, [inView]);

  useEffect(() => {
    if (!requested) return undefined;
    const readable = projectId !== undefined && (sourceRef.current.kind === "artifact" ? canPreviewArtifact : canReadWorkspace);
    if (!readable) {
      setStored({ key: requestKey, state: { kind: "unavailable" } });
      return undefined;
    }
    let alive = true;
    let url: string | null = null;
    setStored({ key: requestKey, state: { kind: "loading" } });
    loadImageBytes(sourceRef.current, projectId, seatId)
      .then((loaded) => {
        if (!alive) return;
        if (!loaded) {
          setStored({ key: requestKey, state: { kind: "unavailable" } });
          return;
        }
        url = URL.createObjectURL(new Blob([new Uint8Array(loaded.bytes)], { type: loaded.mimeType }));
        setStored({ key: requestKey, state: { kind: "ready", url } });
      })
      .catch(() => {
        if (alive) setStored({ key: requestKey, state: { kind: "unavailable" } });
      });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [requested, requestKey, projectId, seatId, canReadWorkspace, canPreviewArtifact]);

  const label = alt.trim() || (source.kind === "workspace" ? pathBasename(source.relPath) : source.artifactId);
  const open = (event: MouseEvent<HTMLElement>): void => {
    const options = { openBeside: event.shiftKey, ...(projectId ? { projectId } : {}), ...(seatId ? { seatId } : {}) };
    void openRichTarget(source.kind === "artifact" ? { kind: "artifact", artifactId: source.artifactId } : { kind: "file", relPath: source.relPath }, options);
  };

  if (state.kind === "ready") {
    const image = <img src={state.url} alt={label} className="block max-h-72 max-w-full rounded-lg object-contain" />;
    return interactive ? (
      <button
        type="button"
        onClick={open}
        title={`${label}\n${t("richOutput.link.shiftClickBeside")}`}
        className="my-1 inline-block max-w-full cursor-pointer rounded-xl border border-gold/50 bg-vellum/50 p-1 align-top transition-colors hover:border-sky focus-visible:outline-2 focus-visible:outline-sky"
      >
        {image}
      </button>
    ) : (
      <span className="my-1 inline-block max-w-full rounded-xl border border-gold/50 bg-vellum/50 p-1 align-top">{image}</span>
    );
  }

  const unavailable = state.kind === "unavailable";
  return (
    <span
      ref={viewRef}
      role="status"
      title={label}
      className="my-0.5 inline-flex max-w-full items-center gap-1.5 rounded-xl border border-dashed border-gold/55 bg-vellum/40 px-2.5 py-1 align-middle text-[12px] text-ink-muted"
    >
      {unavailable ? <ImageOff size={14} aria-hidden="true" className="flex-none" /> : <ImageIcon size={14} aria-hidden="true" className="flex-none animate-pulse" />}
      <span className="flex-none">{unavailable ? t("richOutput.image.unavailable") : t("richOutput.image.loading")}</span>
      <bdi className="min-w-0 truncate font-mono text-[11px] opacity-80">{label}</bdi>
    </span>
  );
}

export function InlineWorkspaceImage(props: InlineWorkspaceImageProps): ReactElement {
  const { source } = props;
  if (source.kind === "external") return <ExternalImageChip alt={props.alt} url={source.url} />;
  return <LocalImage {...props} source={source} />;
}

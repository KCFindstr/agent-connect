/**
 * A file an agent shows in its reply: `![label](path)`, `![label](acr://artifact/<id>)`, or a pinned
 * artifact mentioned on a line of its own. Images, video and audio show in place; everything else is the
 * same file card a prompt attachment gets, with the less common actions in its `⋯` menu (right-click works
 * on all of them). Clicking opens the one workbench preview (Shift+Click beside).
 *
 * Bytes load through the active transport once the embed nears the viewport, become a `blob:` URL that is
 * revoked on change or unmount, and stay put across a brief reconnect. Two kinds never load on their own:
 * a file outside the workspace is a card that is read when clicked, and remote `http(s)` media (no
 * tracking pings) is a click-to-open chip.
 *
 * Everything here is phrasing content, because an embed may sit inside a paragraph.
 */
import type { ProjectId, SeatId, WorkspaceFileView } from "@acr/shared-types";
import { ExternalLink } from "lucide-react";
import type { MouseEvent, ReactElement } from "react";
import { useEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import type { DaemonClient } from "../../services";
import { previewLimitBytes } from "../../services/fileLimits";
import { useGuildStore } from "../../stores";
import { useDevicePref } from "../../stores/devicePrefs";
import { cx } from "../../ui";
import { inferAttachmentKind } from "../whiteboard/questAttachments";
import { openRichTarget } from "../workbench/openRichTarget";
import { canOpenArtifactFullscreen } from "./artifactMetadata";
import { ArtifactPreviewModal } from "./ArtifactPreviewModal";
import { BidiSafeText } from "./bidiSafe";
import { wholeDocumentBytes } from "./documentPreview";
import { FileCardBody, FileKindIcon, INLINE_FILE_CARD } from "./FileCard";
import { findArtifact } from "./findArtifact";
import { formatBytes } from "./format";
import type { MarkdownImageSource } from "./markdownParser";
import { normalizeAbsoluteLocalPath } from "./markdownParser";
import { RichMenuButton, fullscreenMenuItem, openRichContextMenu } from "./RichContextMenu";
import type { RichMenuTarget } from "./richMenu";
import { base64ToBytes, pathBasename, useInView } from "./richMedia";
import { useSessionStableLoad } from "./useSessionStableLoad";

/** Larger media stays a card, so scrolling past it never pulls it over a remote connection. Settings can change the limit. */
export const DEFAULT_INLINE_MEDIA_BYTES = 16 * 1024 * 1024;
/** Enough for the daemon to tell a file's type from its first bytes when the name does not. */
const TYPE_PROBE_BYTES = 512;

type LocalSource = Exclude<MarkdownImageSource, { kind: "external" }>;
type MediaKind = "image" | "video" | "audio";

interface LoadedFile {
  mime: string;
  byteSize: number;
  folder: boolean;
  media: { kind: MediaKind; url: string } | null;
}

/** How a file shows in place, or `null` when it becomes a card. */
export function inlineMediaKind(mime: string | null | undefined, name: string): MediaKind | null {
  const kind = inferAttachmentKind(mime, name);
  return kind === "image" || kind === "video" || kind === "audio" ? kind : null;
}

function toMedia(kind: MediaKind | null, bytes: Uint8Array | null, mime: string): LoadedFile["media"] {
  return kind === null || bytes === null ? null : { kind, url: URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime })) };
}

/** Reads what an embed shows: the whole file when it is media that fits, just its type and size otherwise. */
export async function loadWorkspaceFile(
  client: DaemonClient,
  { projectId, seatId, relPath }: { projectId: ProjectId; seatId: SeatId | undefined; relPath: string },
  maxMediaBytes: number = DEFAULT_INLINE_MEDIA_BYTES,
): Promise<LoadedFile> {
  const read = (maxBytes: number): Promise<WorkspaceFileView> => client.readWorkspaceFile(projectId, relPath, { ...(seatId ? { seatId } : {}), maxBytes });
  const mediaBytes = (mime?: string): number => wholeDocumentBytes(relPath, mime) ?? maxMediaBytes;
  const named = inlineMediaKind(null, relPath) !== null;
  // A card only needs the size and type, which a short read brings along.
  let file = await read(named ? mediaBytes() : TYPE_PROBE_BYTES);
  if (!named && file.truncated && inlineMediaKind(file.mimeType, "") !== null) {
    const whole = mediaBytes(file.mimeType);
    if (file.byteSize <= whole) file = await read(whole);
  }
  const kind = inlineMediaKind(file.mimeType, "");
  let bytes: Uint8Array | null = null;
  if (!file.truncated) {
    // SVG may come back as text; inside `<img>` its scripts never run.
    bytes = file.base64 !== undefined ? base64ToBytes(file.base64) : file.text !== undefined ? new TextEncoder().encode(file.text) : null;
  } else if (kind !== null && file.byteSize <= maxMediaBytes && wholeDocumentBytes(relPath, file.mimeType) === undefined) {
    // Larger media does not come along with the answer.
    ({ bytes } = await client.readFileContent({ kind: "file", projectId, ...(seatId ? { seatId } : {}), path: relPath }));
  }
  return { mime: file.mimeType, byteSize: file.byteSize, folder: file.isDirectory === true, media: toMedia(kind, bytes, file.mimeType) };
}

async function loadArtifact(client: DaemonClient, projectId: ProjectId, artifactId: string): Promise<LoadedFile> {
  const { mime, bytes } = await client.readWhiteboardArtifact(projectId, artifactId);
  return { mime, byteSize: bytes.byteLength, folder: false, media: toMedia(inlineMediaKind(mime, ""), bytes, mime) };
}

function disposeLoadedFile({ media }: LoadedFile): void {
  if (media) URL.revokeObjectURL(media.url);
}

export interface FileEmbedProps {
  /** Caption the agent wrote; the artifact title or file name otherwise. */
  label: string;
  source: MarkdownImageSource;
  projectId?: ProjectId;
  seatId?: SeatId;
  /** The workbench can open the file's tab. */
  interactive: boolean;
  /** Inside a link, which already has its own click: nothing in here may be pressed. */
  nested?: boolean;
}

function ExternalMediaChip({ label, url, nested }: { label: string; url: string; nested: boolean }): ReactElement {
  const { t } = useI18n();
  let host = url;
  let name = "";
  try {
    const parsed = new URL(url);
    host = parsed.hostname;
    name = pathBasename(parsed.pathname);
  } catch {
    // The parser only lets well-formed http(s) addresses through; show anything else as written.
  }
  const isFile = inlineMediaKind(null, name) !== "image" && inferAttachmentKind(null, name) !== "other";
  const body = (
    <>
      <FileKindIcon name={isFile ? name : "image.png"} />
      {isFile ? null : <span className="flex-none">{t("richOutput.image.external")}</span>}
      <bdi className="min-w-0 truncate font-semibold opacity-85"><BidiSafeText text={label.trim() ? `${label.trim()} (${host})` : host} /></bdi>
    </>
  );
  const chip = "rc-chip my-0.5 border-sky/45 bg-sky/8 text-sky-deep";
  if (nested) return <span className={chip}>{body}</span>;
  return (
    <button
      type="button"
      title={`${t("richOutput.image.openInBrowser")}\n${url}`}
      onClick={() => void openRichTarget({ kind: "external", url })}
      className={cx(chip, "cursor-pointer hover:border-sky/70 hover:bg-sky/18")}
    >
      {body}
      <ExternalLink aria-hidden="true" />
    </button>
  );
}

function LocalFileEmbed({ label, source, projectId: contextProjectId, seatId, interactive, nested = false }: FileEmbedProps & { source: LocalSource }): ReactElement {
  const { t, locale } = useI18n();
  const canReadWorkspace = useGuildStore((state) => state.capabilities.workspaceFileRead);
  const canReadArtifact = useGuildStore((state) => state.capabilities.artifactPreview);
  const artifactId = source.kind === "artifact" ? source.artifactId : null;
  const artifact = useGuildStore((state) => (artifactId === null ? null : findArtifact(state.whiteboardsByProject, contextProjectId, artifactId)));
  const projectId = artifact?.projectId ?? contextProjectId;
  const relPath = source.kind === "workspace" ? source.relPath : null;
  const fileName = pathBasename(relPath ?? artifact?.sourceRelPath ?? "");
  const name = label.trim() || artifact?.title || fileName || artifactId || "";
  const autoLoadMb = useDevicePref("chat.autoLoadMb");
  const previewLimit = useGuildStore((state) => previewLimitBytes(state.settings));
  const maxMediaBytes = autoLoadMb === null ? null : Math.min(autoLoadMb * 1024 * 1024, previewLimit);

  // A pinned artifact's type and size are known up front, so only media that fits is ever read.
  const readable =
    projectId !== undefined &&
    maxMediaBytes !== null &&
    (artifact !== null
      ? canReadArtifact && artifact.byteSize <= maxMediaBytes && inlineMediaKind(artifact.mimeType, artifact.sourceRelPath) !== null
      : relPath !== null && canReadWorkspace && normalizeAbsoluteLocalPath(relPath) === null);
  const [requested, setRequested] = useState(false);
  const [viewRef, inView] = useInView<HTMLElement>({ enabled: readable && !requested });
  useEffect(() => {
    if (inView) setRequested(true);
  }, [inView]);
  const load = useSessionStableLoad(
    readable && requested ? `embed\0${projectId}\0${seatId ?? ""}\0${artifactId === null ? `file:${relPath}` : `artifact:${artifactId}`}\0${maxMediaBytes}` : null,
    (client) => {
      if (projectId === undefined) return Promise.reject(new Error("missing project"));
      return artifactId !== null ? loadArtifact(client, projectId, artifactId) : loadWorkspaceFile(client, { projectId, seatId, relPath: relPath ?? "" }, maxMediaBytes ?? DEFAULT_INLINE_MEDIA_BYTES);
    },
    { dispose: disposeLoadedFile },
  );
  const loaded = load.state === "ready" ? load.value : null;
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  // A player's own controls cannot sit inside a link, so there video and audio stay a card.
  const media = loaded?.media && loaded.media.url !== brokenUrl && (!nested || loaded.media.kind === "image") ? loaded.media : null;
  const mime = loaded?.mime ?? artifact?.mimeType ?? null;
  const byteSize = artifact?.byteSize ?? (loaded && !loaded.folder ? loaded.byteSize : null);

  const [modalOpen, setModalOpen] = useState(false);
  const opensModal = !interactive && !nested && artifact !== null && canReadArtifact;
  const canOpen = interactive || opensModal;
  const playerRef = useRef<HTMLMediaElement | null>(null);
  const open = (event: MouseEvent<HTMLElement>): void => {
    // The preview has its own player, and one of them at a time is enough.
    playerRef.current?.pause();
    if (opensModal) {
      setModalOpen(true);
      return;
    }
    const options = { openBeside: event.shiftKey, ...(projectId ? { projectId } : {}), ...(seatId ? { seatId } : {}) };
    void openRichTarget(
      artifactId !== null ? { kind: "artifact", artifactId } : { kind: "file", relPath: relPath ?? "" },
      artifact ? { ...options, title: artifact.title } : options,
    );
  };
  const menuTarget: RichMenuTarget =
    artifactId !== null
      ? { kind: "artifact", artifactId, ...(projectId ? { projectId } : {}), ...(artifact ? { artifact } : {}), title: name }
      : { kind: "file", path: relPath ?? "", ...(projectId ? { projectId } : {}), ...(seatId ? { seatId } : {}), ...(loaded?.folder ? { directory: true } : {}) };
  const lead =
    !nested && artifact !== null && canReadArtifact && canOpenArtifactFullscreen(artifact)
      ? [
          fullscreenMenuItem(t, () => {
            playerRef.current?.pause();
            setModalOpen(true);
          }),
        ]
      : [];
  const onContextMenu = nested ? undefined : (event: MouseEvent<HTMLElement>): void => openRichContextMenu(event, menuTarget, { lead });
  const touchMenu = nested ? undefined : "inline";
  const title = [name, relPath, canOpen && interactive ? t("richOutput.link.shiftClickBeside") : null].filter((line, index, lines) => line && lines.indexOf(line) === index).join("\n");
  const modal = modalOpen && artifact ? <ArtifactPreviewModal artifact={artifact} onClose={() => setModalOpen(false)} /> : null;
  const focusRing = "focus-visible:outline-2 focus-visible:outline-sky";

  if (media?.kind === "image") {
    const image = <img src={media.url} alt={name} onError={() => setBrokenUrl(media.url)} className="block max-h-72 max-w-full rounded-lg object-contain" />;
    const frame = "my-1 inline-block max-w-full rounded-xl border border-gold/50 bg-vellum/50 p-1 align-top";
    return (
      <>
        {canOpen ? (
          <button type="button" data-file-embed="image" title={title} onClick={open} data-touch-menu={touchMenu} onContextMenu={onContextMenu} className={cx(frame, "cursor-pointer transition-colors hover:border-sky", focusRing)}>
            {image}
          </button>
        ) : (
          <span data-file-embed="image" title={title} data-touch-menu={touchMenu} onContextMenu={onContextMenu} className={nested ? "inline-block max-w-full align-top" : frame}>
            {image}
          </span>
        )}
        {modal}
      </>
    );
  }

  if (media) {
    // Playing takes the click, so the name under the player opens the preview.
    const caption = (
      <>
        <FileKindIcon mime={mime} name={fileName} size={13} />
        <span className="min-w-0 truncate">
          <BidiSafeText text={name} />
        </span>
        {byteSize !== null ? <span className="flex-none font-normal text-ink-muted">{formatBytes(locale, byteSize)}</span> : null}
      </>
    );
    const captionClass = "flex w-0 min-w-full items-center gap-1.5 rounded-md px-1 text-start text-[11.5px] font-bold text-ink-soft";
    const player = { src: media.url, controls: true, preload: "metadata", "aria-label": name, onError: () => setBrokenUrl(media.url) } as const;
    return (
      <>
        <span data-file-embed={media.kind} onContextMenu={onContextMenu} className="my-1 inline-flex max-w-full flex-col gap-1 rounded-xl border border-gold/50 bg-vellum/50 p-1 align-top">
          {media.kind === "video" ? (
            <video
              {...player}
              ref={(node) => {
                playerRef.current = node;
              }}
              playsInline
              className="block max-h-80 max-w-full rounded-lg bg-oak-deep"
            />
          ) : (
            <audio
              {...player}
              ref={(node) => {
                playerRef.current = node;
              }}
              className="block h-9 w-72 max-w-full"
            />
          )}
          {canOpen ? (
            <button type="button" title={title} data-touch-menu={touchMenu} onClick={open} className={cx(captionClass, "cursor-pointer hover:text-ink", focusRing)}>
              {caption}
            </button>
          ) : (
            <span title={title} data-touch-menu={touchMenu} className={captionClass}>
              {caption}
            </span>
          )}
        </span>
        {modal}
      </>
    );
  }

  const detail =
    load.state === "failed"
      ? t("richOutput.embed.unavailable")
      : byteSize !== null
        ? formatBytes(locale, byteSize)
        : readable && loaded === null
          ? t("common.loading")
          : (relPath ?? t("whiteboard.pane.artifacts"));
  const card = cx(INLINE_FILE_CARD, "my-0.5 border-gold/50 text-start align-middle", load.state === "failed" && "opacity-60");
  const body = <FileCardBody mime={mime} name={fileName || name} label={name} folder={loaded?.folder} detail={detail} />;
  return (
    <>
      <span ref={viewRef} data-file-embed="card" title={canOpen ? undefined : title} data-touch-menu={touchMenu} onContextMenu={onContextMenu} className={cx(card, "relative", canOpen && "hover:border-gold-deep")}>
        {canOpen ? (
          // Its click area is the whole card; the menu button sits above it.
          <button
            type="button"
            title={title}
            onClick={open}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-start outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:outline-2 focus-visible:after:outline-sky"
          >
            {body}
          </button>
        ) : (
          body
        )}
        {nested ? null : (
          <span className="relative -me-1 flex-none empty:hidden">
            <RichMenuButton target={menuTarget} omit={["openPreview"]} lead={lead} />
          </span>
        )}
      </span>
      {modal}
    </>
  );
}

export function FileEmbed(props: FileEmbedProps): ReactElement {
  const { source } = props;
  if (source.kind === "external") return <ExternalMediaChip label={props.label} url={source.url} nested={props.nested === true} />;
  return <LocalFileEmbed {...props} source={source} />;
}

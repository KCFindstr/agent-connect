/**
 * The one look for a file anywhere it is named as a thing of its own: sent with a prompt, attached to a
 * quest, embedded in a reply, or open in a viewer header. A small thumbnail or kind icon, the name, and one
 * quiet line under it.
 */
import type { AttachmentKind } from "@acr/shared-types";
import type { LucideIcon } from "lucide-react";
import { File, FileAudio, FileCode2, FileImage, FileText, FileVideo, Folder, Globe } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useState } from "react";

import { cx } from "../../ui";
import { inferAttachmentKind } from "../whiteboard/questAttachments";
import { bidiSafeNode } from "./bidiSafe";
import { classifyDocumentPreview } from "./documentPreview";
import { languageForPath } from "./highlightCode";

const CARD_SHAPE = "min-w-0 max-w-[17rem] items-center gap-2 rounded-xl border-[1.5px] bg-parchment-elevated p-1 pe-2";
export const FILE_CARD = `flex ${CARD_SHAPE}`;
/** The same card flowing with text. */
export const INLINE_FILE_CARD = `inline-flex ${CARD_SHAPE}`;

export type FileIconKind = "folder" | "html" | "markdown" | "code" | AttachmentKind;

const ICON: Readonly<Record<FileIconKind, { Icon: LucideIcon; tone: string }>> = {
  folder: { Icon: Folder, tone: "text-oak" },
  html: { Icon: Globe, tone: "text-sky-deep" },
  image: { Icon: FileImage, tone: "text-lavender-deep" },
  video: { Icon: FileVideo, tone: "text-rose-deep" },
  audio: { Icon: FileAudio, tone: "text-amber-deep" },
  markdown: { Icon: FileText, tone: "text-oak" },
  pdf: { Icon: FileText, tone: "text-rose-deep" },
  code: { Icon: FileCode2, tone: "text-oak" },
  text: { Icon: FileText, tone: "text-oak" },
  other: { Icon: File, tone: "text-ink-soft" },
};

/** Which icon a file gets, from its MIME type when known and its name otherwise. */
export function fileIconKind(mime: string | null | undefined, name: string): FileIconKind {
  const kind = inferAttachmentKind(mime, name);
  if (kind !== "text") return kind;
  const preview = classifyDocumentPreview(mime ?? "", name);
  if (preview === "html" || preview === "markdown") return preview;
  return languageForPath(name) === "plain" ? "text" : "code";
}

export function FileKindIcon({ mime, name, folder = false, size = 15, className }: {
  mime?: string | null;
  name: string;
  folder?: boolean;
  size?: number;
  className?: string;
}): ReactElement {
  const { Icon, tone } = ICON[folder ? "folder" : fileIconKind(mime, name)];
  return <Icon size={size} aria-hidden="true" className={cx("flex-none", tone, className)} />;
}

export function FileThumb({ mime, name, folder, url }: { mime?: string | null; name: string; folder?: boolean; url: string | null }): ReactElement {
  const [broken, setBroken] = useState<string | null>(null);
  return url === null || url === broken ? (
    <span className="grid size-9 flex-none place-items-center rounded-lg bg-vellum">
      <FileKindIcon mime={mime} name={name} folder={folder} size={18} />
    </span>
  ) : (
    <img src={url} alt="" onError={() => setBroken(url)} className="size-9 flex-none rounded-lg object-cover" />
  );
}

/** Thumbnail, name and detail line: the inside of every file card. */
export function FileCardBody({ mime, name, label, folder, url = null, detail }: {
  mime?: string | null;
  /** File name or path, which picks the icon. */
  name: string;
  /** Shown instead of the name (an artifact's title). */
  label?: ReactNode;
  folder?: boolean;
  url?: string | null;
  detail: ReactNode;
}): ReactElement {
  return (
    <>
      <FileThumb mime={mime} name={name} folder={folder} url={url} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[12.5px] font-bold text-ink">{bidiSafeNode(label ?? name)}</span>
        <span className="truncate text-[11px] text-ink-muted">{bidiSafeNode(detail)}</span>
      </span>
    </>
  );
}

/** Pinned artifacts offered by `#query` (and as a group inside `@query`): icon, title, relative path, MIME badge. */
import type { WhiteboardArtifact } from "@acr/shared-types";
import { FileCode2, FileImage, FileText, Globe } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import { GuildBadge, cx } from "../../../ui";
import { isHtmlArtifactMeta } from "../../shared/artifactMetadata";

const MARKDOWN_EXT = /\.(md|markdown|mdx)$/i;

function ArtifactIcon({ artifact }: { artifact: WhiteboardArtifact }): ReactElement {
  const mime = artifact.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const Icon = isHtmlArtifactMeta(mime, artifact.sourceRelPath)
    ? Globe
    : mime.startsWith("image/")
      ? FileImage
      : mime === "text/markdown" || MARKDOWN_EXT.test(artifact.sourceRelPath)
        ? FileText
        : FileCode2;
  return (
    <span className="grid size-[34px] flex-none place-items-center rounded-lg bg-vellum text-ink-soft">
      <Icon size={17} aria-hidden="true" />
    </span>
  );
}

export interface ArtifactSuggestionRowProps {
  artifact: WhiteboardArtifact;
  id: string;
  active: boolean;
  onHover: () => void;
  onPick: () => void;
}

export function ArtifactSuggestionRow({ artifact, id, active, onHover, onPick }: ArtifactSuggestionRowProps): ReactElement {
  return (
    <li
      id={id}
      role="option"
      aria-selected={active}
      onMouseEnter={onHover}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onPick}
      className={cx("flex cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5", active ? "bg-lavender/15" : "hover:bg-vellum")}
    >
      <ArtifactIcon artifact={artifact} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[13px] font-bold text-ink">{artifact.title}</span>
        <span className="truncate font-mono text-[11.5px] text-ink-muted" dir="rtl">
          <bdi dir="ltr">{artifact.sourceRelPath}</bdi>
        </span>
      </span>
      <GuildBadge size="sm" tone="sky" variant="outline" className="max-w-[9rem] flex-none font-mono">
        <span className="truncate">{artifact.mimeType}</span>
      </GuildBadge>
    </li>
  );
}

export interface ArtifactSuggestionsProps {
  listId: string;
  items: readonly WhiteboardArtifact[];
  activeIndex: number;
  onHover: (index: number) => void;
  onPick: (artifact: WhiteboardArtifact) => void;
}

/** The `#query` dropdown over the project's pinned artifacts. */
export function ArtifactSuggestions({ listId, items, activeIndex, onHover, onPick }: ArtifactSuggestionsProps): ReactElement {
  const { t } = useI18n();
  return (
    <div className="pcr-target-menu pcr-panel pcr-panel--glass absolute inset-x-0 bottom-full z-10 mb-2 overflow-hidden">
      <div className="pcr-panel-body border-b-2 border-gold/40 px-3 py-1.5">
        <span className="pcr-display text-[12px] text-ink-soft">{t("composer.artifacts.title")}</span>
      </div>
      <ul id={listId} role="listbox" aria-label={t("composer.artifacts.title")} className="pcr-panel-body pcr-scroll max-h-[min(15rem,var(--menu-room,calc(100dvh-11rem)))] overflow-y-auto p-1">
        {items.length === 0 ? (
          <li role="presentation" className="px-2 py-3 text-center text-[12.5px] text-ink-muted">{t("composer.artifacts.empty")}</li>
        ) : (
          items.map((artifact, index) => (
            <ArtifactSuggestionRow
              key={artifact.artifactId}
              artifact={artifact}
              id={`${listId}-${index}`}
              active={index === activeIndex}
              onHover={() => onHover(index)}
              onPick={() => onPick(artifact)}
            />
          ))
        )}
      </ul>
    </div>
  );
}

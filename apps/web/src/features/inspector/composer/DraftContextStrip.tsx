/**
 * Chips kept with a composer draft, above its textarea: pinned artifacts mentioned with `#` / `@`, and the
 * line comments and image regions attached from a viewer. Every chip removes itself; a chip that names an
 * artifact or file opens it as a Guild Workbench tab.
 */
import type { ArtifactId, ProjectId } from "@acr/shared-types";
import { FileCode2, FileImage, MessageSquareText, X } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useMemo } from "react";

import { useI18n } from "../../../i18n";
import { useUiStore } from "../../../stores";
import { GuildBadge, cx } from "../../../ui";
import type { Draft, DraftImageAnnotation, DraftLineComment } from "./drafts";
import { removeDraftArtifactMention, removeDraftImageAnnotation, removeDraftLineComment } from "./drafts";

type DraftContext = Pick<Draft, "artifactMentions" | "lineComments" | "imageAnnotations">;

interface ChipOpen {
  artifactId?: ArtifactId;
  relPath?: string;
}

interface ChipProps {
  name: string;
  icon: ReactNode;
  badge?: string;
  open: ChipOpen | null;
  projectId: ProjectId | null;
  onRemove: () => void;
}

function Chip({ name, icon, badge, open, projectId, onRemove }: ChipProps): ReactElement {
  const { t } = useI18n();
  const hosted = useUiStore((state) => state.workbenchHosted);
  const openable = hosted && open !== null;

  const openInWorkbench = (): void => {
    if (open === null) return;
    const base = projectId === null ? {} : { projectId };
    const ui = useUiStore.getState();
    if (open.artifactId !== undefined) {
      ui.openWorkbenchTab({ kind: "artifact", artifactId: open.artifactId, title: name, ...base }, { preview: false });
    } else if (open.relPath !== undefined) {
      ui.openWorkbenchTab({ kind: "file", relPath: open.relPath, title: name, ...base }, { preview: false });
    }
  };

  const label = (
    <>
      <span aria-hidden="true" className="flex-none text-ink-soft">{icon}</span>
      <span className="min-w-0 truncate">{name}</span>
      {badge ? <GuildBadge size="sm" tone="neutral" variant="soft" className="flex-none">{badge}</GuildBadge> : null}
    </>
  );

  return (
    <li className="inline-flex h-7 min-w-0 max-w-full items-center rounded-full border-[1.5px] border-gold/60 bg-parchment-elevated ps-2 pe-0.5 text-[12px] font-bold text-ink-soft">
      {openable ? (
        <button
          type="button"
          title={t("composer.chips.open", { name })}
          aria-label={t("composer.chips.open", { name })}
          onClick={openInWorkbench}
          className="flex min-w-0 items-center gap-1.5 rounded-full outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-sky"
        >
          {label}
        </button>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5">{label}</span>
      )}
      <button
        type="button"
        title={t("composer.chips.remove", { name })}
        aria-label={t("composer.chips.remove", { name })}
        onClick={onRemove}
        className={cx("ms-1 grid size-5 flex-none place-items-center rounded-full text-ink-muted", "hover:bg-rose/20 hover:text-rose-deep focus-visible:outline-2 focus-visible:outline-sky")}
      >
        <X size={12} strokeWidth={2.6} aria-hidden="true" />
      </button>
    </li>
  );
}

interface CommentGroup {
  key: string;
  title: string;
  open: ChipOpen | null;
  ids: string[];
}

/** Line comments grouped by the artifact or file they annotate. */
function groupLineComments(comments: readonly DraftLineComment[]): CommentGroup[] {
  const groups = new Map<string, CommentGroup>();
  for (const comment of comments) {
    const key = `${comment.targetKind}:${comment.artifactId ?? comment.relPath ?? comment.title}`;
    const existing = groups.get(key);
    if (existing) {
      existing.ids.push(comment.id);
      continue;
    }
    const open: ChipOpen | null =
      comment.targetKind === "artifact" && comment.artifactId !== undefined
        ? { artifactId: comment.artifactId }
        : comment.targetKind === "file" && comment.relPath !== undefined
          ? { relPath: comment.relPath }
          : null;
    groups.set(key, { key, title: comment.title, open, ids: [comment.id] });
  }
  return [...groups.values()];
}

/** Image regions grouped by the artifact they mark. */
function groupImageAnnotations(annotations: readonly DraftImageAnnotation[]): CommentGroup[] {
  const groups = new Map<string, CommentGroup>();
  for (const annotation of annotations) {
    const existing = groups.get(annotation.artifactId);
    if (existing) existing.ids.push(annotation.id);
    else groups.set(annotation.artifactId, { key: annotation.artifactId, title: annotation.title, open: { artifactId: annotation.artifactId }, ids: [annotation.id] });
  }
  return [...groups.values()];
}

export interface DraftContextStripProps {
  draftKey: string;
  context: DraftContext;
  /** Project the conversation belongs to, so an opened artifact tab finds its board at once. */
  projectId: ProjectId | null;
}

export function DraftContextStrip({ draftKey, context, projectId }: DraftContextStripProps): ReactElement | null {
  const { t } = useI18n();
  const { artifactMentions, lineComments, imageAnnotations } = context;
  const commentGroups = useMemo(() => groupLineComments(lineComments), [lineComments]);
  const regionGroups = useMemo(() => groupImageAnnotations(imageAnnotations), [imageAnnotations]);
  if (artifactMentions.length === 0 && commentGroups.length === 0 && regionGroups.length === 0) return null;

  return (
    <ul aria-label={t("composer.chips.label")} className="flex min-w-0 flex-wrap items-center gap-1.5 px-0.5">
      {artifactMentions.map((ref) => (
        <Chip
          key={`artifact:${ref.artifactId}`}
          name={ref.title}
          icon={<FileCode2 size={13} />}
          open={{ artifactId: ref.artifactId }}
          projectId={projectId}
          onRemove={() => removeDraftArtifactMention(draftKey, ref.artifactId)}
        />
      ))}
      {commentGroups.map((group) => (
        <Chip
          key={`comments:${group.key}`}
          name={group.title}
          icon={<MessageSquareText size={13} />}
          badge={group.ids.length === 1 ? t("composer.chips.commentsCountOne") : t("composer.chips.commentsCount", { count: group.ids.length })}
          open={group.open}
          projectId={projectId}
          onRemove={() => {
            for (const id of group.ids) removeDraftLineComment(draftKey, id);
          }}
        />
      ))}
      {regionGroups.map((group) => (
        <Chip
          key={`regions:${group.key}`}
          name={group.title}
          icon={<FileImage size={13} />}
          badge={group.ids.length === 1 ? t("composer.chips.regionsCountOne") : t("composer.chips.regionsCount", { count: group.ids.length })}
          open={group.open}
          projectId={projectId}
          onRemove={() => {
            for (const id of group.ids) removeDraftImageAnnotation(draftKey, id);
          }}
        />
      ))}
    </ul>
  );
}

/**
 * Chips kept with a composer draft, above its textarea: pinned artifacts mentioned with `#` / `@`, and the
 * line comments and image regions attached from a viewer. Every chip removes itself; a chip that names an
 * artifact or file opens it as a Guild Workbench tab. A comment or region chip also expands an inline panel
 * where each queued item can be edited or deleted before sending.
 */
import type { ArtifactId, ProjectId, SeatId } from "@acr/shared-types";
import { ChevronDown, FileCode2, FileImage, MessageSquareText, X } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";

import { useI18n } from "../../../i18n";
import { useUiStore } from "../../../stores";
import { GuildBadge, cx } from "../../../ui";
import { ReviewItemList } from "../../review/ReviewItemList";
import type { Draft, DraftImageAnnotation, DraftLineComment } from "./drafts";
import {
  addDraftImageAnnotations,
  addDraftLineComments,
  removeDraftArtifactMention,
  removeDraftImageAnnotation,
  removeDraftLineComment,
} from "./drafts";

type DraftContext = Pick<Draft, "artifactMentions" | "lineComments" | "imageAnnotations">;

interface ChipOpen {
  artifactId?: ArtifactId;
  relPath?: string;
  seatId?: SeatId;
}

interface ChipProps {
  name: string;
  icon: ReactNode;
  badge?: string;
  open: ChipOpen | null;
  projectId: ProjectId | null;
  onRemove: () => void;
  /** Present on comment and region chips: toggles the inline editor panel. */
  expanded?: boolean;
  onToggle?: () => void;
}

function Chip({ name, icon, badge, open, projectId, onRemove, expanded, onToggle }: ChipProps): ReactElement {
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
      ui.openWorkbenchTab({ kind: "file", relPath: open.relPath, ...(open.seatId ? { seatId: open.seatId } : {}), title: name, ...base }, { preview: false });
    }
  };

  const label = (
    <>
      <span aria-hidden="true" className="flex-none text-ink-soft">{icon}</span>
      <span className="min-w-0 truncate">{name}</span>
      {badge && onToggle === undefined ? <GuildBadge size="sm" tone="neutral" variant="soft" className="flex-none">{badge}</GuildBadge> : null}
    </>
  );

  const toggle =
    onToggle !== undefined ? (
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={t("review.bar.toggleList")}
        title={t("review.bar.toggleList")}
        onClick={onToggle}
        className="ms-1 flex flex-none items-center gap-0.5 rounded-full outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-sky"
      >
        {badge ? <GuildBadge size="sm" tone="neutral" variant="soft">{badge}</GuildBadge> : null}
        <ChevronDown size={13} strokeWidth={3} aria-hidden="true" className={cx("text-gold-deep transition-transform", expanded && "rotate-180")} />
      </button>
    ) : null;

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
      ) : onToggle !== undefined ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={t("review.bar.toggleList")}
          title={t("review.bar.toggleList")}
          onClick={onToggle}
          className="flex min-w-0 items-center gap-1.5 rounded-full outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-sky"
        >
          {label}
        </button>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5">{label}</span>
      )}
      {toggle}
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
  comments: DraftLineComment[];
  regions: DraftImageAnnotation[];
}

/** Line comments grouped by the artifact or file they annotate. */
function groupLineComments(comments: readonly DraftLineComment[]): CommentGroup[] {
  const groups = new Map<string, CommentGroup>();
  for (const comment of comments) {
    const key = `${comment.targetKind}:${comment.seatId ?? ""}:${comment.artifactId ?? comment.relPath ?? comment.title}`;
    const existing = groups.get(key);
    if (existing) {
      existing.comments.push(comment);
      continue;
    }
    const open: ChipOpen | null =
      comment.targetKind === "artifact" && comment.artifactId !== undefined
        ? { artifactId: comment.artifactId }
        : comment.targetKind === "file" && comment.relPath !== undefined
          ? { relPath: comment.relPath, ...(comment.seatId ? { seatId: comment.seatId } : {}) }
          : null;
    groups.set(key, { key, title: comment.title, open, comments: [comment], regions: [] });
  }
  return [...groups.values()];
}

/** Image regions grouped by the artifact they mark. */
function groupImageAnnotations(annotations: readonly DraftImageAnnotation[]): CommentGroup[] {
  const groups = new Map<string, CommentGroup>();
  for (const annotation of annotations) {
    const existing = groups.get(annotation.artifactId);
    if (existing) existing.regions.push(annotation);
    else groups.set(annotation.artifactId, { key: annotation.artifactId, title: annotation.title, open: { artifactId: annotation.artifactId }, comments: [], regions: [annotation] });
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
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const expanded =
    expandedKey === null
      ? null
      : commentGroups.map((group) => ({ id: `comments:${group.key}`, group })).find(({ id }) => id === expandedKey) ??
        regionGroups.map((group) => ({ id: `regions:${group.key}`, group })).find(({ id }) => id === expandedKey) ??
        null;

  useEffect(() => {
    // Every item of the open group was deleted: fold the panel away for good.
    if (expandedKey !== null && expanded === null) setExpandedKey(null);
  }, [expandedKey, expanded]);

  const workbenchHosted = useUiStore((state) => state.workbenchHosted);
  const openCommentTarget = (comment: DraftLineComment): void => {
    if (!workbenchHosted) return;
    const base = projectId === null ? {} : { projectId };
    const ui = useUiStore.getState();
    const focus = { focusLine: comment.startLine, ...(comment.endLine > comment.startLine ? { focusEndLine: comment.endLine } : {}) };
    if (comment.targetKind === "artifact" && comment.artifactId !== undefined) {
      ui.openWorkbenchTab({ kind: "artifact", artifactId: comment.artifactId, title: comment.title, ...focus, ...base }, { preview: false });
    } else if (comment.relPath !== undefined) {
      ui.openWorkbenchTab({ kind: "file", relPath: comment.relPath, seatId: comment.seatId, title: comment.title, ...focus, ...base }, { preview: false });
    }
  };
  const openRegionTarget = (region: DraftImageAnnotation): void => {
    if (!workbenchHosted) return;
    const artifactProject = artifactMentions.find((ref) => ref.artifactId === region.artifactId)?.projectId;
    const targetProject = artifactProject ?? projectId;
    useUiStore
      .getState()
      .openWorkbenchTab(
        { kind: "artifact", artifactId: region.artifactId, title: region.title, ...(targetProject ? { projectId: targetProject } : {}) },
        { preview: false },
      );
  };

  if (artifactMentions.length === 0 && commentGroups.length === 0 && regionGroups.length === 0) return null;
  const toggle = (id: string) => (): void => setExpandedKey((current) => (current === id ? null : id));

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <ul aria-label={t("composer.chips.label")} className="flex min-w-0 flex-wrap items-center gap-1.5 px-0.5">
        {artifactMentions.map((ref) => (
          <Chip
            key={`artifact:${ref.artifactId}`}
            name={ref.title}
            icon={<FileCode2 size={13} />}
            open={{ artifactId: ref.artifactId }}
            projectId={ref.projectId ?? projectId}
            onRemove={() => removeDraftArtifactMention(draftKey, ref.artifactId)}
          />
        ))}
        {commentGroups.map((group) => (
          <Chip
            key={`comments:${group.key}`}
            name={group.title}
            icon={<MessageSquareText size={13} />}
            badge={group.comments.length === 1 ? t("composer.chips.commentsCountOne") : t("composer.chips.commentsCount", { count: group.comments.length })}
            open={group.open}
            projectId={projectId}
            expanded={expandedKey === `comments:${group.key}`}
            onToggle={toggle(`comments:${group.key}`)}
            onRemove={() => {
              for (const { id } of group.comments) removeDraftLineComment(draftKey, id);
            }}
          />
        ))}
        {regionGroups.map((group) => (
          <Chip
            key={`regions:${group.key}`}
            name={group.title}
            icon={<FileImage size={13} />}
            badge={group.regions.length === 1 ? t("composer.chips.regionsCountOne") : t("composer.chips.regionsCount", { count: group.regions.length })}
            open={group.open}
            projectId={projectId}
            expanded={expandedKey === `regions:${group.key}`}
            onToggle={toggle(`regions:${group.key}`)}
            onRemove={() => {
              for (const { id } of group.regions) removeDraftImageAnnotation(draftKey, id);
            }}
          />
        ))}
      </ul>
      {expanded ? (
        <div className="rounded-xl border border-gold/50 bg-parchment-elevated/95 p-2">
          <ReviewItemList
            comments={expanded.group.comments}
            regions={expanded.group.regions}
            className="max-h-48"
            onSaveComment={(comment, body) => addDraftLineComments(draftKey, [{ ...comment, body }])}
            onDeleteComment={(comment) => removeDraftLineComment(draftKey, comment.id)}
            onSaveRegion={(region, body) => addDraftImageAnnotations(draftKey, [{ ...region, body }])}
            onDeleteRegion={(region) => removeDraftImageAnnotation(draftKey, region.id)}
            onOpenComment={workbenchHosted ? openCommentTarget : undefined}
            onOpenRegion={workbenchHosted ? openRegionTarget : undefined}
          />
        </div>
      ) : null}
    </div>
  );
}

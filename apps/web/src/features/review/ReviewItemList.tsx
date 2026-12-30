/**
 * Compact editable list of queued review items (line comments and image regions). Shared by the viewer
 * review bar and the composer's attached-context strip; each caller supplies the store operations.
 */
import { Check, Crosshair, Pencil, SquareDashed, Trash2 } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useState } from "react";

import { isImeComposing, useRegisterFocusScope } from "../../hooks";
import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { GuildBadge, GuildButton, cx } from "../../ui";
import type { DraftImageAnnotation, DraftLineComment } from "../inspector/composer/drafts";
import { handleListKey } from "../shared/listEditing";

export interface ReviewItemListProps {
  comments: readonly DraftLineComment[];
  regions: readonly DraftImageAnnotation[];
  onSaveComment: (comment: DraftLineComment, body: string) => void;
  onDeleteComment: (comment: DraftLineComment) => void;
  onSaveRegion: (region: DraftImageAnnotation, body: string) => void;
  onDeleteRegion: (region: DraftImageAnnotation) => void;
  /** Optional handler to jump to a line comment's file or artifact (e.g. from DraftContextStrip). */
  onOpenComment?: (comment: DraftLineComment) => void;
  /** Optional handler to open an image region's artifact (e.g. from DraftContextStrip). */
  onOpenRegion?: (region: DraftImageAnnotation) => void;
  className?: string;
}

export function lineBadgeText(t: TranslateFn, comment: Pick<DraftLineComment, "startLine" | "endLine" | "diffSides">): string {
  const sides = comment.diffSides;
  if (sides) {
    const start = t(`review.comment.${sides.start}Line`, { line: comment.startLine });
    return sides.start === sides.end && comment.startLine === comment.endLine ? start
      : `${start} – ${t(`review.comment.${sides.end}Line`, { line: comment.endLine })}`;
  }
  return comment.endLine > comment.startLine
    ? t("review.comment.lineRange", { start: comment.startLine, end: comment.endLine })
    : t("review.comment.lineSingle", { line: comment.startLine });
}

interface RowShellProps {
  id: string;
  body: string;
  editing: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onSave: (body: string) => void;
  onDelete: () => void;
  onOpen?: () => void;
  openTitle?: string;
  head: ReactElement;
  quote?: string;
}

function ItemRow({ id, body, editing, onEdit, onCancel, onSave, onDelete, onOpen, openTitle, head, quote }: RowShellProps): ReactElement {
  const { t } = useI18n();
  const [value, setValue] = useState(body);
  useRegisterFocusScope("composer", editing);
  const trimmed = value.trim();
  const save = (): void => {
    if (trimmed !== "") onSave(trimmed);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (isImeComposing(event.nativeEvent) || handleListKey(event)) return;
    if (event.key === "Escape") {
      // Local only: a surrounding modal or popover must stay open.
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      onCancel();
    } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      save();
    }
  };
  const clickable = !editing && onOpen !== undefined;
  return (
    <li
      data-review-item={id}
      className={cx(
        "flex min-w-0 flex-col gap-1 rounded-lg border border-gold/40 bg-vellum/70 px-2 py-1.5",
        clickable && "transition-colors hover:border-gold-deep/70 hover:bg-vellum",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        {clickable ? (
          <button
            type="button"
            title={openTitle}
            aria-label={openTitle}
            onClick={onOpen}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-sky"
          >
            {head}
          </button>
        ) : (
          head
        )}
        {clickable ? null : <span className="ms-auto" />}
        {editing ? null : (
          <>
            <GuildButton
              size="xs"
              variant="ghost"
              iconOnly
              aria-label={t("review.comment.editAria")}
              title={t("review.comment.editAria")}
              onClick={() => {
                setValue(body);
                onEdit();
              }}
            >
              <Pencil />
            </GuildButton>
            <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("review.comment.delete")} title={t("review.comment.delete")} onClick={onDelete} className="text-rose-deep">
              <Trash2 />
            </GuildButton>
          </>
        )}
      </div>
      {quote ? (
        <p dir="ltr" title={quote} className="line-clamp-1 border-s-2 border-gold/70 ps-1.5 font-mono text-[11px] text-ink-muted">
          {quote}
        </p>
      ) : null}
      {editing ? (
        <div className="flex flex-col gap-1.5">
          <textarea
            autoFocus
            onFocus={({ currentTarget: field }) => field.setSelectionRange(field.value.length, field.value.length)}
            value={value}
            rows={2}
            maxLength={4000}
            aria-label={t("review.comment.editAria")}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={onKeyDown}
            className="pcr-scroll max-h-32 min-h-[3rem] w-full resize-y rounded-md border-[1.5px] border-gold/60 bg-parchment-elevated px-2 py-1 text-[12.5px] leading-snug text-ink outline-none focus:border-sky focus:ring-2 focus:ring-sky/40"
          />
          <div className="flex items-center justify-end gap-1.5">
            <GuildButton size="xs" variant="ghost" onClick={onCancel}>
              {t("review.comment.cancel")}
            </GuildButton>
            <GuildButton size="xs" variant="gold" leadingIcon={<Check />} disabled={trimmed === ""} onClick={save}>
              {t("review.comment.update")}
            </GuildButton>
          </div>
        </div>
      ) : clickable ? (
        <button
          type="button"
          title={openTitle}
          onClick={onOpen}
          className="cursor-pointer rounded-sm text-start text-[12.5px] leading-snug break-words whitespace-pre-wrap text-ink outline-none focus-visible:ring-2 focus-visible:ring-sky"
        >
          {body}
        </button>
      ) : (
        <p className="text-[12.5px] leading-snug break-words whitespace-pre-wrap text-ink">{body}</p>
      )}
    </li>
  );
}

export function ReviewItemList({
  comments,
  regions,
  onSaveComment,
  onDeleteComment,
  onSaveRegion,
  onDeleteRegion,
  onOpenComment,
  onOpenRegion,
  className,
}: ReviewItemListProps): ReactElement {
  const { t } = useI18n();
  const [editingId, setEditingId] = useState<string | null>(null);
  return (
    <ul className={cx("pcr-scroll flex min-w-0 flex-col gap-1.5 overflow-y-auto", className)}>
      {comments.map((comment) => (
        <ItemRow
          key={comment.id}
          id={comment.id}
          body={comment.body}
          quote={comment.selectedText}
          editing={editingId === comment.id}
          onEdit={() => setEditingId(comment.id)}
          onCancel={() => setEditingId(null)}
          onSave={(body) => {
            onSaveComment(comment, body);
            setEditingId(null);
          }}
          onDelete={() => onDeleteComment(comment)}
          onOpen={onOpenComment && comment.targetKind !== "diff" ? () => onOpenComment(comment) : undefined}
          openTitle={onOpenComment ? t("composer.chips.open", { name: comment.title }) : undefined}
          head={
            <GuildBadge size="sm" tone="sky" variant="soft" className="flex-none font-mono">
              {lineBadgeText(t, comment)}
            </GuildBadge>
          }
        />
      ))}
      {regions.map((region, index) => (
        <ItemRow
          key={region.id}
          id={region.id}
          body={region.body}
          editing={editingId === region.id}
          onEdit={() => setEditingId(region.id)}
          onCancel={() => setEditingId(null)}
          onSave={(body) => {
            onSaveRegion(region, body);
            setEditingId(null);
          }}
          onDelete={() => onDeleteRegion(region)}
          onOpen={onOpenRegion ? () => onOpenRegion(region) : undefined}
          openTitle={onOpenRegion ? t("composer.chips.open", { name: region.title }) : undefined}
          head={
            <>
              <GuildBadge size="sm" tone="lavender" variant="soft" className="flex-none">
                {t("review.image.regionLabel", { number: index + 1 })}
              </GuildBadge>
              <span className="inline-flex flex-none items-center gap-1 text-[11px] font-bold text-ink-muted [&>svg]:size-3">
                {region.shape === "box" ? <SquareDashed aria-hidden="true" /> : <Crosshair aria-hidden="true" />}
                {region.shape === "box" ? t("review.image.modeBox") : t("review.image.modePin")}
              </span>
            </>
          }
        />
      ))}
    </ul>
  );
}

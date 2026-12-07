/**
 * Sticky footer under a viewer: how many review comments and image regions are queued, an expandable
 * editable list, `Clear all`, and `Send comments...`. It takes no space while nothing is queued.
 */
import type { ProjectId } from "@acr/shared-types";
import { ChevronUp, FileImage, MessageSquareText, Send } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import { useI18n } from "../../i18n";
import { GuildButton, cx } from "../../ui";
import type { ArtifactDraftRef } from "../inspector/composer/drafts";
import { ReviewItemList } from "./ReviewItemList";
import { SendCommentsPickerModal } from "./SendCommentsPickerModal";
import {
  clearViewerReview,
  removeViewerComment,
  removeViewerImageRegion,
  updateViewerComment,
  updateViewerImageRegion,
  useViewerReview,
} from "./reviewDraftStore";

export interface ViewerReviewBarProps {
  reviewKey: string;
  preferredProjectId?: ProjectId | null;
  artifactRef?: ArtifactDraftRef;
  onDelivered?: () => void;
  className?: string;
}

export function ViewerReviewBar({ reviewKey, preferredProjectId, artifactRef, onDelivered, className }: ViewerReviewBarProps): ReactElement | null {
  const { t } = useI18n();
  const { comments, regions } = useViewerReview(reviewKey);
  const [expanded, setExpanded] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const empty = comments.length === 0 && regions.length === 0;

  useEffect(() => {
    if (empty) {
      setExpanded(false);
      setPickerOpen(false);
    }
  }, [empty]);

  if (empty) return null;

  return (
    <div className={cx("flex min-w-0 flex-none flex-col border-t-[1.5px] border-gold/55 bg-vellum/85", className)}>
      {expanded ? (
        <ReviewItemList
          comments={comments}
          regions={regions}
          className="max-h-48 border-b border-gold/30 p-2"
          onSaveComment={(comment, body) => updateViewerComment(reviewKey, comment.id, body)}
          onDeleteComment={(comment) => removeViewerComment(reviewKey, comment.id)}
          onSaveRegion={(region, body) => updateViewerImageRegion(reviewKey, region.id, body)}
          onDeleteRegion={(region) => removeViewerImageRegion(reviewKey, region.id)}
        />
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={t("review.bar.toggleList")}
          title={t("review.bar.toggleList")}
          onClick={() => setExpanded((value) => !value)}
          className="flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-0.5 text-[12px] font-extrabold text-ink-soft outline-none hover:bg-gold/15 focus-visible:ring-2 focus-visible:ring-sky"
        >
          <ChevronUp size={14} strokeWidth={3} aria-hidden="true" className={cx("flex-none text-gold-deep transition-transform", !expanded && "rotate-180")} />
          {comments.length > 0 ? (
            <span className="inline-flex min-w-0 items-center gap-1 [&>svg]:size-3.5 [&>svg]:flex-none">
              <MessageSquareText aria-hidden="true" />
              <span className="truncate">{t(comments.length === 1 ? "review.bar.commentsCountOne" : "review.bar.commentsCount", { count: comments.length })}</span>
            </span>
          ) : null}
          {regions.length > 0 ? (
            <span className="inline-flex min-w-0 items-center gap-1 [&>svg]:size-3.5 [&>svg]:flex-none">
              <FileImage aria-hidden="true" />
              <span className="truncate">{t(regions.length === 1 ? "review.bar.regionsCountOne" : "review.bar.regionsCount", { count: regions.length })}</span>
            </span>
          ) : null}
        </button>
        <span className="ms-auto" />
        <GuildButton size="xs" variant="ghost" onClick={() => clearViewerReview(reviewKey)}>
          {t("review.bar.clearAll")}
        </GuildButton>
        <GuildButton size="xs" variant="gold" leadingIcon={<Send />} onClick={() => setPickerOpen(true)}>
          {t("review.bar.sendComments")}
        </GuildButton>
      </div>
      <SendCommentsPickerModal
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onDelivered={onDelivered}
        reviewKey={reviewKey}
        preferredProjectId={preferredProjectId}
        artifactRef={artifactRef}
      />
    </div>
  );
}

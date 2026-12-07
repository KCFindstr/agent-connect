/**
 * "Send comments..." destination picker: the active conversation first (Enter delivers at once), then
 * live agents and Project Talk rooms. Delivering moves the queued review into that conversation's
 * composer draft and focuses it.
 */
import type { ProjectId } from "@acr/shared-types";
import { Bot, MessageSquare, Users } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores/guildStore";
import { useUiStore } from "../../stores/uiStore";
import { pushToast } from "../../ui";
import type { ArtifactDraftRef } from "../inspector/composer/drafts";
import { rankMatches } from "../shared/fuzzy";
import type { SearchPickerItem } from "../shared/SearchPicker";
import { SearchPickerModal } from "../shared/SearchPicker";
import type { CommentRecipient } from "./deliverComments";
import { buildCommentRecipients, deliverReviewToRecipient } from "./deliverComments";

export interface SendCommentsPickerModalProps {
  open: boolean;
  onClose: () => void;
  onDelivered?: () => void;
  reviewKey: string;
  preferredProjectId?: ProjectId | null;
  artifactRef?: ArtifactDraftRef;
}

type RecipientItem = CommentRecipient & SearchPickerItem;

const GROUP_ICON = {
  active: <MessageSquare size={18} aria-hidden="true" className="flex-none text-sky" />,
  agents: <Bot size={18} aria-hidden="true" className="flex-none text-oak" />,
  projectTalk: <Users size={18} aria-hidden="true" className="flex-none text-lavender-deep" />,
} satisfies Record<CommentRecipient["group"], ReactElement>;

export function SendCommentsPickerModal({ open, onClose, onDelivered, reviewKey, preferredProjectId, artifactRef }: SendCommentsPickerModalProps): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const items = useMemo<RecipientItem[]>(() => {
    if (!open) return [];
    // Read once per opening: the active target is derived, so it is not a stable store selection.
    const activeTarget = useUiStore.getState().getActiveConversationTarget();
    return buildCommentRecipients(snapshot, activeTarget, preferredProjectId).map((recipient) => ({ ...recipient, visual: GROUP_ICON[recipient.group] }));
  }, [open, snapshot, preferredProjectId]);

  const pick = (item: RecipientItem): void => {
    deliverReviewToRecipient(reviewKey, item, { ...(artifactRef ? { artifactRef } : {}), focusComposer: true });
    onClose();
    onDelivered?.();
    pushToast({ tone: "success", title: t("review.bar.delivered", { name: item.title }) });
  };

  return (
    <SearchPickerModal
      open={open}
      items={items}
      rank={(all, query) => rankMatches(all, query, (item) => ({ title: item.title, rest: item.subtitle }))}
      label={t("review.picker.title")}
      placeholder={t("review.picker.placeholder")}
      empty={t("review.picker.empty")}
      hint={t("review.picker.hint")}
      groupLabel={(group) => t(`review.picker.group.${group}`)}
      onPick={pick}
      onClose={onClose}
    />
  );
}

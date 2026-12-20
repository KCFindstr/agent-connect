/**
 * "Peer review" picker: every other live companion in the project. Picking one pins this round's
 * unified diff as a project artifact, attaches it as an artifact chip, and drafts a concise review
 * request in that companion's composer.
 */
import type { ProjectId, SeatId } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useMemo, useRef } from "react";

import { useI18n } from "../../i18n";
import { findSeat } from "../../stores";
import { useGuildStore } from "../../stores/guildStore";
import { CharacterPortraitFrame, seatVisualFamily } from "../../ui";
import { rankMatches } from "../shared/fuzzy";
import type { SearchPickerItem } from "../shared/SearchPicker";
import { SearchPickerModal } from "../shared/SearchPicker";
import type { CommentRecipient } from "./deliverComments";
import type { PeerDiffReviewInput } from "./peerDiffReview";
import { buildPeerReviewRecipients, deliverPeerDiffReview } from "./peerDiffReview";

export interface PeerReviewPickerModalProps {
  open: boolean;
  onClose: () => void;
  /** The seat whose changes are under review; never offered as its own reviewer. */
  authorSeatId: SeatId;
  projectId: ProjectId;
  review: PeerDiffReviewInput;
}

type PeerItem = CommentRecipient & SearchPickerItem;

export function PeerReviewPickerModal({ open, onClose, authorSeatId, projectId, review }: PeerReviewPickerModalProps): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const busyRef = useRef(false);
  const items = useMemo<PeerItem[]>(() => {
    if (!open) return [];
    return buildPeerReviewRecipients(snapshot, authorSeatId, projectId).map((recipient) => {
      const seat = findSeat(snapshot, recipient.seatId ?? null);
      return {
        ...recipient,
        visual: seat ? (
          <CharacterPortraitFrame family={seatVisualFamily(seat)} name={seat.displayName} seatRole={seat.seatRole} size={28} showCrown={false} framed={false} />
        ) : null,
      };
    });
  }, [open, snapshot, authorSeatId, projectId]);

  const pick = (item: PeerItem): void => {
    if (busyRef.current) return;
    busyRef.current = true;
    void deliverPeerDiffReview(item, review)
      .then(() => {
        onClose();
      })
      .finally(() => {
        busyRef.current = false;
      });
  };

  return (
    <SearchPickerModal
      open={open}
      items={items}
      rank={(all, query) => rankMatches(all, query, (item) => ({ title: item.title, rest: item.subtitle }))}
      label={t("changes.peerReviewTitle")}
      placeholder={t("changes.peerReviewPlaceholder")}
      empty={t("changes.peerReviewEmpty")}
      hint={t("review.picker.hint")}
      groupLabel={(group) => t(`review.picker.group.${group}`)}
      onPick={pick}
      onClose={onClose}
    />
  );
}

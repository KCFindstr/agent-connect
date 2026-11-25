/** Quest chat for the lead or a subagent thread, plus the routing-aware composer for the drawer footer. */
import type { SeatInstance, SubagentSummary } from "@agc/shared-types";
import { GitBranch, MessagesSquare, Radio } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { childThreadKey, seatThreadKey } from "../../services";
import { dispatchTargetFor, useChatThread } from "../../stores";
import { GuildBadge } from "../../ui";
import { ChatTimeline } from "../shared/ChatTimeline";
import { ComposerBar } from "./ComposerBar";

export interface QuestChatProps {
  seat: SeatInstance;
  child: SubagentSummary | null;
}

export function QuestChatTab({ seat, child }: QuestChatProps): ReactElement {
  const entries = useChatThread(child ? childThreadKey(seat.seatId, child.childId) : seatThreadKey(seat.seatId));
  return <ChatTimeline entries={entries} />;
}

/**
 * Composer that switches between Lead session, Direct Native Thread, and "Steer via Lead" relay —
 * only for actions the child explicitly offers; approval-and-cancel children get no composer.
 */
export function QuestComposer({ seat, child }: QuestChatProps): ReactElement {
  const { t } = useI18n();
  const target = useMemo(() => dispatchTargetFor(seat.seatId, child), [seat.seatId, child]);
  if (!target) {
    return (
      <p role="note" className="w-full rounded-2xl border-2 border-dashed border-lavender/60 px-3 py-2 text-[12.5px] text-ink-soft">
        {t("composer.noChildChat", { name: child?.nickname ?? "" })}
      </p>
    );
  }
  const direct = target.kind === "subagent_direct";
  const relay = target.kind === "subagent_steer_via_lead";
  const placeholder = !child
    ? t("composer.placeholder.seat", { name: seat.displayName })
    : direct
      ? t("composer.placeholder.direct", { name: child.nickname })
      : t("composer.placeholder.relay", { name: child.nickname, lead: seat.displayName });
  const modeLabel = (
    <GuildBadge
      size="sm"
      tone={direct ? "mint" : relay ? "lavender" : "gold"}
      icon={direct ? <Radio size={12} /> : relay ? <GitBranch size={12} /> : <MessagesSquare size={12} />}
    >
      {direct ? t("composer.mode.direct") : relay ? t("composer.mode.relay", { lead: seat.displayName }) : t("composer.mode.lead")}
    </GuildBadge>
  );
  return (
    <ComposerBar
      key={child?.childId ?? seat.seatId}
      target={target}
      commandSeatId={child ? null : seat.seatId}
      placeholder={placeholder}
      modeLabel={modeLabel}
      className="w-full"
    />
  );
}

/** What the composer's usage chip stands for: how full the context is, and what is left of the account's limits. */
import type { SeatInstance } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import { useQuotaRead } from "../../../stores";
import { cx } from "../../../ui";
import { AGENT_HOVER_CARD_SHELL_CLASS, ContextRow, QuotaRows, useSeatQuota } from "../../shared/AgentHoverCard";

export interface UsageCardProps {
  seat: SeatInstance;
  context: { fillPct: number; used: number; limit: number } | null;
  /** A click on the chip types `/compact`. */
  compactable?: boolean;
  /** Inside a popover, which brings its own frame. */
  bare?: boolean;
}

export function UsageCard({ seat, context, compactable = false, bare = false }: UsageCardProps): ReactElement {
  const { t } = useI18n();
  const rows = useSeatQuota(seat);
  useQuotaRead(seat.harness);
  return (
    <div className={bare ? "w-[min(264px,var(--overlay-max-w,264px))]" : cx(AGENT_HOVER_CARD_SHELL_CLASS, "border-gold-deep bg-parchment-elevated/96")}>
      <span className="flex flex-col gap-1.5 px-2.5 py-2 text-[11px] font-semibold leading-snug text-ink-soft">
        {context ? <ContextRow {...context} /> : null}
        {rows.length > 0 ? <QuotaRows rows={rows} /> : null}
        {compactable ? <span className="text-[10.5px] font-normal text-ink-muted">{t("composer.contextFill.compactHint")}</span> : null}
      </span>
    </div>
  );
}

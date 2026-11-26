/** Pulsing rose/amber wax seal — rendered ONLY while approvals or questions are pending. */
import type { ReactElement, RefObject } from "react";

import { useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import type { CampusCanvasHandle } from "../../campus";
import { usePendingApprovals, useUiStore } from "../../stores";
import { CountBubble, GuildButton } from "../../ui";

export interface ApprovalAlertSealProps {
  canvasRef: RefObject<CampusCanvasHandle | null>;
}

export function ApprovalAlertSeal({ canvasRef }: ApprovalAlertSealProps): ReactElement | null {
  const { t } = useI18n();
  const { isDesktop } = useViewport();
  const pending = usePendingApprovals();
  const openInspector = useUiStore((state) => state.openInspector);
  const inspectorWidth = useUiStore((state) => state.inspectorWidthPx);
  const first = pending[0];
  if (!first) return null;

  const label = t("hud.approvalSeal", { count: pending.length });
  const open = (): void => {
    openInspector(first.seatId, { childId: first.childId, tab: "chat", approvalId: first.approvalId });
    // The Inspector is about to cover the right edge on desktop — centre the seat in what remains.
    canvasRef.current?.focusSeat(first.seatId, isDesktop ? inspectorWidth : 0);
  };

  return (
    <div className="pointer-events-auto relative">
      <span aria-hidden="true" className="animate-pcr-pulse-halo absolute -inset-1.5 rounded-full bg-rose/35 blur-sm" />
      <GuildButton
        variant="rose"
        size="md"
        aria-label={label}
        onClick={open}
        leadingIcon={<span className="pcr-display inline-flex items-center justify-center text-[17px] leading-none">!</span>}
        className="relative shadow-lg"
      >
        <span className="hidden leading-none sm:inline">{label}</span>
        <CountBubble count={pending.length} className="sm:hidden" />
      </GuildButton>
    </div>
  );
}

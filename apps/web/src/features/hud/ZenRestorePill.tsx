/**
 * Minimal top-right restore pill shown only while Zen / Cinema HUD Mode is active.
 * Keeps the campus wide open while surfacing a 1-click exit pill ("Exit Zen" + `H` / `Esc` keycaps)
 * and an urgent approval pill whenever any companion is awaiting permission so requests are never missed.
 */
import { Eye } from "lucide-react";
import type { ReactElement, RefObject } from "react";

import type { CampusCanvasHandle } from "../../campus";
import { useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import { hudText } from "../../i18n/zh-CN.hud";
import { usePendingApprovals, useUiStore } from "../../stores";
import { CountBubble, GuildButton } from "../../ui";

export interface ZenRestorePillProps {
  canvasRef: RefObject<CampusCanvasHandle | null>;
}

export function ZenRestorePill({ canvasRef }: ZenRestorePillProps): ReactElement {
  const { locale } = useI18n();
  const { isDesktop } = useViewport();
  const pending = usePendingApprovals();
  const setZenMode = useUiStore((state) => state.setZenMode);
  const openInspector = useUiStore((state) => state.openInspector);
  const inspectorWidth = useUiStore((state) => state.inspectorWidthPx);
  const firstPending = pending[0];

  const handleOpenPendingApproval = (): void => {
    if (!firstPending) return;
    setZenMode(false);
    openInspector(firstPending.seatId, {
      childId: firstPending.childId,
      tab: "chat",
      approvalId: firstPending.approvalId,
    });
    canvasRef.current?.focusSeat(firstPending.seatId, isDesktop ? inspectorWidth : 0);
  };

  return (
    <div
      role="toolbar"
      aria-label={hudText(locale, "hud.zen.toolbar")}
      className="pointer-events-none flex items-center gap-2"
    >
      {firstPending ? (
        <div className="pointer-events-auto relative">
          <span
            aria-hidden="true"
            className="animate-pcr-pulse-halo pointer-events-none absolute -inset-1 rounded-full bg-rose/35 blur-sm"
          />
          <GuildButton
            variant="rose"
            size="sm"
            aria-label={hudText(locale, "hud.zen.pendingApprovalsLabel", { count: pending.length })}
            onClick={handleOpenPendingApproval}
            leadingIcon={<span className="pcr-display inline-flex items-center justify-center text-[14px] leading-none">!</span>}
            className="relative shadow-lg"
          >
            <span className="hidden leading-none sm:inline">
              {hudText(locale, "hud.zen.pendingApprovals", { count: pending.length })}
            </span>
            <CountBubble count={pending.length} className="sm:hidden" />
          </GuildButton>
        </div>
      ) : null}

      <button
        type="button"
        onClick={() => setZenMode(false)}
        aria-label={hudText(locale, "hud.zen.exitLabel")}
        aria-keyshortcuts="H Escape"
        className="pcr-zen-pill pointer-events-auto"
      >
        <span className="pcr-zen-pill-icon" aria-hidden="true">
          <Eye size={14} strokeWidth={2.3} />
        </span>
        <span className="pcr-display leading-none">{hudText(locale, "hud.zen.exitShort")}</span>
        <span className="pcr-zen-pill-keys" aria-hidden="true">
          <kbd className="pcr-keycap">H</kbd>
          <kbd className="pcr-keycap max-sm:hidden">Esc</kbd>
        </span>
      </button>
    </div>
  );
}

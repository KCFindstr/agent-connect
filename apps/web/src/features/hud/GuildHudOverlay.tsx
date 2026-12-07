/**
 * Game-first minimal edge HUD. The wrapper never intercepts pointer input (only the small pills
 * hugging the edges opt back in), so the sunlit Guildhouse canvas stays wide open. In Build Mode the
 * Build dock takes the bottom edge and the party bar / minimap step aside. In Zen / Cinema Mode all
 * peripheral HUD chrome hides and only the floating `ZenRestorePill` remains in the top-right corner.
 * While the Full-Screen Workbench covers the campus, only the top crest + orb row stays, floating over the
 * workbench's reserved top band.
 */
import type { ReactElement, RefObject } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

import type { CampusCanvasHandle } from "../../campus";
import { useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import { useCanvasRightInset, usePendingApprovals, useUiStore } from "../../stores";
import { BuildModeDock } from "../build-mode";
import { isWorkbenchOccluding } from "../workbench/workbenchChrome";
import { ApprovalAlertSeal } from "./ApprovalAlertSeal";
import { BottomPartyAndPromptBar } from "./BottomPartyAndPromptBar";
import { CampusMinimap } from "./CampusMinimap";
import { TopLeftGuildCrest } from "./TopLeftGuildCrest";
import { TopRightOrbCluster } from "./TopRightOrbCluster";
import { ZenRestorePill } from "./ZenRestorePill";
import { useCampusEffectsBridge } from "./useCampusEffectsBridge";

const EDGE_PX = 12;
const SEAL_TOP_INLINE_PX = EDGE_PX + 2;
const SEAL_TOP_FALLBACK_PX = EDGE_PX + 54;
const SEAL_GAP_PX = 12;

export interface GuildHudOverlayProps {
  canvasRef: RefObject<CampusCanvasHandle | null>;
  /** True only when the owning desktop campus WebGL renderer is in the `"ready"` state. */
  campusReady?: boolean;
  /** Optional Activity Drawer open state forwarded to `TopRightOrbCluster`. */
  activityOpen?: boolean;
  /** Optional unread badge count for the Activity Drawer button. */
  activityUnread?: number;
  /** Optional toggle callback for the Activity Drawer button. */
  onToggleActivity?: () => void;
}

export function GuildHudOverlay({
  canvasRef,
  campusReady = true,
  activityOpen,
  activityUnread,
  onToggleActivity,
}: GuildHudOverlayProps): ReactElement {
  const { locale } = useI18n();
  const { isDesktop, width: viewportWidth } = useViewport();
  const zenMode = useUiStore((state) => state.zenMode);
  const workbenchFullscreen = useUiStore((state) => isWorkbenchOccluding(state));
  const baseRightInset = useCanvasRightInset(isDesktop);
  const rightInset = zenMode ? 0 : baseRightInset;
  const building = useUiStore((state) => state.buildModeEnabled);
  const pendingCount = usePendingApprovals().length;
  const overlayRef = useRef<HTMLDivElement>(null);
  const crestWrapRef = useRef<HTMLDivElement>(null);
  const toolbarWrapRef = useRef<HTMLDivElement>(null);
  const sealRowRef = useRef<HTMLDivElement>(null);
  const sealWrapRef = useRef<HTMLDivElement>(null);
  const [sealTopPx, setSealTopPx] = useState<number>(isDesktop && rightInset === 0 ? SEAL_TOP_INLINE_PX : SEAL_TOP_FALLBACK_PX);
  useCampusEffectsBridge(canvasRef);

  // Drop the approval seal below the top HUD row whenever its centered box would meet the crest or toolbar.
  // Also writes `style.top` directly on the DOM node so resize frames never briefly overlap top-row orbs.
  const updateSealTop = useCallback((): void => {
    const apply = (nextTop: number): void => {
      if (sealRowRef.current) sealRowRef.current.style.top = `${nextTop}px`;
      setSealTopPx(nextTop);
    };
    const overlay = overlayRef.current;
    const crest = crestWrapRef.current;
    const toolbar = toolbarWrapRef.current;
    const seal = sealWrapRef.current;
    if (!overlay || !crest || !toolbar) {
      apply(isDesktop && rightInset === 0 ? SEAL_TOP_INLINE_PX : SEAL_TOP_FALLBACK_PX);
      return;
    }
    const overlayRect = overlay.getBoundingClientRect();
    const crestRect = crest.getBoundingClientRect();
    const toolbarRect = toolbar.getBoundingClientRect();
    const belowRowTop = Math.max(SEAL_TOP_FALLBACK_PX, Math.ceil(Math.max(crestRect.bottom, toolbarRect.bottom) - overlayRect.top + 8));
    if (!isDesktop || rightInset > 0 || !seal) {
      apply(belowRowTop);
      return;
    }
    const sealWidth = seal.getBoundingClientRect().width;
    if (sealWidth <= 0) {
      apply(SEAL_TOP_INLINE_PX);
      return;
    }
    const centerX = overlayRect.left + overlayRect.width / 2;
    const sealLeft = centerX - sealWidth / 2;
    const sealRight = centerX + sealWidth / 2;
    const collides = sealLeft < crestRect.right + SEAL_GAP_PX || sealRight > toolbarRect.left - SEAL_GAP_PX;
    apply(collides ? belowRowTop : SEAL_TOP_INLINE_PX);
  }, [isDesktop, rightInset]);

  useLayoutEffect(() => {
    if (zenMode || workbenchFullscreen) return undefined;
    updateSealTop();
    const rafId = window.requestAnimationFrame(updateSealTop);
    window.addEventListener("resize", updateSealTop);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateSealTop) : null;
    if (observer) {
      for (const node of [overlayRef.current, crestWrapRef.current, toolbarWrapRef.current, sealWrapRef.current]) {
        if (node) observer.observe(node);
      }
    }
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", updateSealTop);
      observer?.disconnect();
    };
  }, [updateSealTop, viewportWidth, pendingCount, locale, zenMode, workbenchFullscreen]);

  if (zenMode) {
    return (
      <div ref={overlayRef} className="pointer-events-none absolute inset-0 z-30 select-none">
        <div
          data-campus-hud-obstacle="true"
          className="pointer-events-none absolute flex justify-end"
          style={{ top: EDGE_PX, right: EDGE_PX }}
        >
          <ZenRestorePill canvasRef={canvasRef} />
        </div>
      </div>
    );
  }

  return (
    <div
      ref={overlayRef}
      className="pointer-events-none absolute inset-0 z-30 transition-[right] duration-300 ease-pcr-out select-none"
      style={{ right: rightInset }}
    >
      <div
        className="pointer-events-none absolute inset-x-0 flex items-start justify-between gap-2"
        style={{ top: EDGE_PX, paddingInline: EDGE_PX }}
      >
        <div ref={crestWrapRef} data-campus-hud-obstacle="true" className="min-w-0 shrink">
          <TopLeftGuildCrest />
        </div>
        <div ref={toolbarWrapRef} data-campus-hud-obstacle="true" className="flex min-w-0 shrink justify-end">
          <TopRightOrbCluster
            activityOpen={activityOpen}
            activityUnread={activityUnread}
            onToggleActivity={onToggleActivity}
          />
        </div>
      </div>
      {workbenchFullscreen ? null : (
        <>
          <div ref={sealRowRef} className="pointer-events-none absolute inset-x-0 flex justify-center" style={{ top: sealTopPx }}>
            <div ref={sealWrapRef} data-campus-hud-obstacle="true" className="inline-flex">
              <ApprovalAlertSeal canvasRef={canvasRef} />
            </div>
          </div>
          {building || !campusReady ? null : (
            <div data-campus-hud-obstacle="true" className="absolute" style={{ right: EDGE_PX, bottom: EDGE_PX + 80 }}>
              <CampusMinimap canvasRef={canvasRef} />
            </div>
          )}
          <div className="pointer-events-none absolute inset-x-0 flex justify-center px-3" style={{ bottom: EDGE_PX }}>
            <div data-campus-hud-obstacle="true" className="inline-flex max-w-full">
              {building ? <BuildModeDock campusReady={campusReady} /> : <BottomPartyAndPromptBar canvasRef={canvasRef} />}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

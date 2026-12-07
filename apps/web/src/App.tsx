/**
 * Agent Connect: Re:Code app shell. Hydrates the unified daemon client (Tauri → Companion → local
 * sandbox) and switches layout by viewport:
 *   · phone (<640px): the Guild Pocket Companion;
 *   · tablet / desktop: the sunlit campus + edge HUD + Build dock + drawers (right slide-over on
 *     desktop, bottom sheets on tablet).
 * A live Companion stays behind the daemon-verified unlock gate until enrolled / resumed and drops back
 * to it on `401` or revocation; on the desktop app and the sandbox the manual "preview" lock overlays.
 * `?design` shows the Phase A design-system preview.
 */
import type { ReactElement, RefObject } from "react";
import { Suspense, lazy, useEffect, useMemo, useRef } from "react";

import { ModalLayer } from "./app/ModalLayer";
import type { CampusCanvasHandle } from "./campus/CampusCanvas";
import { CompanionUnlockGate } from "./features/companion";
import { useDesktopNotices } from "./features/notices";
import type { CanvasActions } from "./features/palette";
import { useCommandPaletteHotkey, useIdeShortcuts } from "./features/palette";
import { useInterfaceScale } from "./features/settings/useInterfaceScale";
import { useWindowFullscreen } from "./features/settings/windowFullscreen";
import { useAutoUpdateCheck } from "./features/updates/useAutoUpdateCheck";
import { workbenchRightInsetPx } from "./features/workbench/workbenchChrome";
import { isDesktopViewport, useViewport } from "./hooks";
import { DesignSystemPreview } from "./preview/DesignSystemPreview";
import { usePersonaSync } from "./persona";
import { INSPECTOR_MAX_WIDTH_PX, INSPECTOR_MIN_WIDTH_PX, useGuildStore, useUiStore } from "./stores";
import { GuildToastStack, RewardBurstOverlay } from "./ui";
import { clampRightDrawerWidth } from "./ui/lib/drawerBounds";

const SHOW_DESIGN_PREVIEW = new URLSearchParams(window.location.search).has("design");
const GuildPlayground = lazy(() => import("./app/GuildPlayground").then(({ GuildPlayground }) => ({ default: GuildPlayground })));
const PocketCompanionShell = lazy(() => import("./features/companion/PocketCompanionShell")
  .then(({ PocketCompanionShell }) => ({ default: PocketCompanionShell })));

function useCanvasActions(): { canvasRef: RefObject<CampusCanvasHandle | null>; canvas: CanvasActions } {
  const canvasRef = useRef<CampusCanvasHandle>(null);
  const canvas = useMemo<CanvasActions>(
    () => ({
      focusSeat: (seatId) => {
        const ui = useUiStore.getState();
        // The workbench overlays the right edge at every width the campus shows; the legacy drawer only on desktop.
        const inset = ui.workbenchHosted
          ? workbenchRightInsetPx(ui, window.innerWidth)
          : isDesktopViewport() && ui.inspectorOpen
            ? clampRightDrawerWidth(ui.inspectorWidthPx, window.innerWidth, INSPECTOR_MIN_WIDTH_PX, INSPECTOR_MAX_WIDTH_PX, false)
            : 0;
        canvasRef.current?.focusSeat(seatId, inset);
      },
      resetCamera: () => canvasRef.current?.resetCamera(),
    }),
    [],
  );
  return { canvasRef, canvas };
}

function GuildApp(): ReactElement {
  const { isPhone } = useViewport();
  const hydrate = useGuildStore((state) => state.hydrate);
  const transportMode = useGuildStore((state) => state.transportMode);
  const connectionState = useGuildStore((state) => state.connectionState);
  const unlocked = useUiStore((state) => state.companionUnlocked);
  const setCompanionUnlocked = useUiStore((state) => state.setCompanionUnlocked);
  const lockPreview = useUiStore((state) => state.companionLockPreview);
  const { canvasRef, canvas } = useCanvasActions();
  useCommandPaletteHotkey();
  useIdeShortcuts();
  usePersonaSync();
  useDesktopNotices();
  useInterfaceScale();
  useWindowFullscreen();
  useAutoUpdateCheck();

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  const sessionRejected = transportMode === "companion" && connectionState === "unauthorized";
  useEffect(() => {
    if (sessionRejected) setCompanionUnlocked(false);
  }, [sessionRejected, setCompanionUnlocked]);

  // A live Companion session stays fully hidden until the daemon accepts it; the preview lock only overlays.
  if (transportMode === "companion" && (!unlocked || sessionRejected)) return <CompanionUnlockGate />;

  // Desktop Tauri windows always keep the 3D Guildhouse campus even at 150% interface scale.
  const showPocketCompanion = isPhone && transportMode !== "tauri";

  return (
    <>
      <Suspense fallback={null}>
        {showPocketCompanion ? <PocketCompanionShell /> : <GuildPlayground canvasRef={canvasRef} />}
      </Suspense>
      <ModalLayer canvas={canvas} campus={!showPocketCompanion} />
      {lockPreview && transportMode !== "companion" ? <CompanionUnlockGate /> : null}
    </>
  );
}

export function App(): ReactElement {
  return (
    <>
      {SHOW_DESIGN_PREVIEW ? <DesignSystemPreview /> : <GuildApp />}
      <GuildToastStack />
      <RewardBurstOverlay />
    </>
  );
}

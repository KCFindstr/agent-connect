/**
 * Every modal & drawer above the campus / Pocket. The heavy modals (Whiteboard, Treasury, Settings)
 * are code-split and only fetched on first open — then kept mounted so their exit animation plays —
 * and prefetched once the browser is idle so the first open still feels instant.
 */
import type { ReactElement } from "react";
import { Suspense, lazy, useEffect, useState } from "react";

import { ProjectSetupModal, ProjectStorageDrawer } from "../features/build-mode";
import { SeatMoveConfirmModal } from "../features/drag-guard";
import type { CanvasActions } from "../features/palette";
import { AccessibleRosterDrawer, CommandPaletteModal } from "../features/palette";
import { useUiStore } from "../stores";

const loadWhiteboard = () => import("../features/whiteboard/WhiteboardModal");
const loadStats = () => import("../features/stats/StatsModal");
const loadSettings = () => import("../features/settings/SettingsModal");

const WhiteboardModal = lazy(loadWhiteboard);
const StatsModal = lazy(loadStats);
const SettingsModal = lazy(loadSettings);

const PREFETCH_DELAY_MS = 2500;

/** True from the first time `open` is true (lazy chunk requested) and forever after. */
function useOnceOpened(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  useEffect(() => {
    if (open) setOpened(true);
  }, [open]);
  return opened || open;
}

function usePrefetchModals(): void {
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void Promise.all([loadWhiteboard(), loadStats(), loadSettings()]).catch(() => undefined);
    }, PREFETCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
}

export interface ModalLayerProps {
  canvas: CanvasActions;
  /** Desktop / tablet only: Build Mode, roster, and the drag guard need the campus canvas. */
  campus: boolean;
}

export function ModalLayer({ canvas, campus }: ModalLayerProps): ReactElement {
  const whiteboardOpen = useUiStore((state) => state.whiteboardPodId !== null);
  const statsOpen = useUiStore((state) => state.statsOpen);
  const settingsOpen = useUiStore((state) => state.settingsOpen);
  const mountWhiteboard = useOnceOpened(whiteboardOpen);
  const mountStats = useOnceOpened(statsOpen);
  const mountSettings = useOnceOpened(settingsOpen);
  usePrefetchModals();

  return (
    <>
      <Suspense fallback={null}>
        {mountWhiteboard ? <WhiteboardModal /> : null}
        {mountStats ? <StatsModal /> : null}
        {mountSettings ? <SettingsModal /> : null}
      </Suspense>
      <CommandPaletteModal canvas={canvas} />
      {campus ? (
        <>
          <AccessibleRosterDrawer onFocusSeat={canvas.focusSeat} />
          <ProjectSetupModal />
          <ProjectStorageDrawer />
          <SeatMoveConfirmModal />
        </>
      ) : null}
    </>
  );
}

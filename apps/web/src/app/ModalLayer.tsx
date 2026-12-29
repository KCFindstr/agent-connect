/**
 * Every modal & drawer above the campus / Pocket. The heavy modals (Whiteboard, Treasury, Settings,
 * Project Showcase) are code-split and only fetched on first open (then kept mounted so their exit
 * animation plays) and prefetched once the browser is idle so the first open still feels instant.
 */
import type { ReactElement } from "react";
import { Suspense, lazy, useEffect, useMemo, useState } from "react";

import { loadProjectActionsModal } from "../features/actions";
import { ProjectSetupModal } from "../features/build-mode/ProjectSetupModal";
import { ProjectStorageDrawer } from "../features/build-mode/ProjectStorageDrawer";
import { goToPocketTab } from "../features/companion";
import { SeatMoveConfirmModal } from "../features/drag-guard";
import { BtwCloseDialog } from "../features/inspector/BtwCloseDialog";
import type { CanvasActions } from "../features/palette";
import { CommandPaletteModal } from "../features/palette";
import type { ProjectShowcaseNavigator } from "../features/project-showcase";
import { loadProjectShowcaseModal } from "../features/project-showcase";
import { loadSearchModal, useSearchHotkey } from "../features/search";
import { RemoteLocaleSyncModal } from "../features/shared/RemoteLocaleSyncModal";
import { TrustReviewModal } from "../features/trust";
import { probeHarnesses, useGuildStore, useUiStore } from "../stores";
import { offerFirstRunSetup, useSetupWizard } from "../stores/setupWizardStore";

const loadWhiteboard = () => import("../features/whiteboard/WhiteboardModal");
const loadStats = () => import("../features/stats/StatsModal");
const loadSettings = () => import("../features/settings/SettingsModal");
const loadSetup = () => import("../features/setup/SetupWizardModal");

const WhiteboardModal = lazy(loadWhiteboard);
const StatsModal = lazy(loadStats);
const SettingsModal = lazy(loadSettings);
const SetupWizardModal = lazy(loadSetup);
const ProjectShowcaseModal = lazy(loadProjectShowcaseModal);
const ProjectActionsModal = lazy(loadProjectActionsModal);
const SearchModal = lazy(loadSearchModal);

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
      void Promise.all([loadWhiteboard(), loadStats(), loadSettings(), loadProjectShowcaseModal()]).catch(() => undefined);
    }, PREFETCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
}

/**
 * Where Project Showcase hand-offs land: on the campus the Inspector / Project Talk drawer (with the
 * camera brought to the seat); in the Pocket Companion the matching chat thread.
 */
function useShowcaseNavigator(canvas: CanvasActions, campus: boolean): ProjectShowcaseNavigator {
  return useMemo<ProjectShowcaseNavigator>(() => {
    if (!campus) {
      return {
        canBuild: false,
        openSeat: (seatId) => goToPocketTab("chat", { kind: "seat", seatId }),
        openProjectTalk: (projectId) => goToPocketTab("chat", { kind: "pod", projectId }),
      };
    }
    const ui = useUiStore.getState;
    return {
      canBuild: true,
      openSeat: (seatId) => {
        // Open first so the camera focus already accounts for the Inspector's width.
        ui().openInspector(seatId, { childId: null });
        canvas.focusSeat(seatId);
      },
      openProjectTalk: (projectId) => ui().openProjectTalk(projectId),
    };
  }, [canvas, campus]);
}

/** Looks at the CLIs once per session and offers setup on a first run. */
function useStartupChecks(): void {
  const hydration = useGuildStore((state) => state.hydration);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const canSetup = useGuildStore((state) => state.transportMode !== "demo" && state.capabilities.setupState);
  useEffect(() => {
    if (hydration !== "ready" || !canSetup) return;
    void offerFirstRunSetup();
    void probeHarnesses(false);
  }, [hydration, sessionGen, canSetup]);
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
  const showcaseOpen = useUiStore((state) => state.projectShowcaseOpen);
  const mountWhiteboard = useOnceOpened(whiteboardOpen);
  const mountStats = useOnceOpened(statsOpen);
  const mountSettings = useOnceOpened(settingsOpen);
  const mountShowcase = useOnceOpened(showcaseOpen);
  const mountSearch = useOnceOpened(useUiStore((state) => state.searchOpen));
  const mountActions = useOnceOpened(useUiStore((state) => state.actionsPodId !== null));
  const mountSetup = useOnceOpened(useSetupWizard((state) => state.open));
  const showcaseNavigator = useShowcaseNavigator(canvas, campus);
  usePrefetchModals();
  useSearchHotkey();
  useStartupChecks();

  return (
    <>
      <Suspense fallback={null}>
        {mountWhiteboard ? <WhiteboardModal /> : null}
        {mountStats ? <StatsModal /> : null}
        {mountSettings ? <SettingsModal /> : null}
        {mountSetup ? <SetupWizardModal /> : null}
        {mountSearch ? <SearchModal navigator={showcaseNavigator} /> : null}
        {mountActions ? <ProjectActionsModal /> : null}
        {mountShowcase ? <ProjectShowcaseModal navigator={showcaseNavigator} /> : null}
      </Suspense>
      <CommandPaletteModal canvas={canvas} />
      {campus ? (
        <>
          <ProjectSetupModal />
          <ProjectStorageDrawer />
          <SeatMoveConfirmModal />
        </>
      ) : null}
      <TrustReviewModal />
      <BtwCloseDialog />
      <RemoteLocaleSyncModal />
    </>
  );
}

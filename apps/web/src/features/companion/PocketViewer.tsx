/**
 * Full-screen file viewer of the phone shell: whatever a file card, chip or path link opens. It shows the
 * same panes as a workbench tab, with Back in place of the tab strip.
 */
import { ArrowLeft } from "lucide-react";
import type { ReactElement } from "react";
import { Suspense, lazy, useRef } from "react";
import { createPortal } from "react-dom";

import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { GuildButton, PanelErrorBoundary, useOverlay } from "../../ui";
import type { WorkbenchTab } from "../workbench/workbenchTypes";

// Loaded with the first file: it brings every workbench pane along.
const WorkbenchPane = lazy(() => import("../workbench/WorkbenchPane").then((module) => ({ default: module.WorkbenchPane })));

function ViewerSheet({ tab }: { tab: WorkbenchTab }): ReactElement {
  const { t } = useI18n();
  const close = useUiStore((state) => state.closePocketViewer);
  const sheetRef = useRef<HTMLDivElement>(null);
  useOverlay({ scope: "modal", open: true, onClose: close, containerRef: sheetRef, trapFocus: true, initialFocusRef: sheetRef });
  return createPortal(
    <div
      ref={sheetRef}
      role="dialog"
      aria-modal="true"
      aria-label={tab.title}
      tabIndex={-1}
      // Back sits over the start of the pane's own header, so there is one row, and Back is there even
      // when the pane has only a message to show.
      className="pcr-sunlit fixed inset-0 z-50 flex flex-col bg-parchment pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] outline-none [&_[data-pane-header]]:min-h-12 [&_[data-pane-header]]:ps-12"
    >
      <GuildButton size="sm" variant="ghost" iconOnly aria-label={t("common.back")} onClick={close} className="absolute start-2 top-[calc(env(safe-area-inset-top)+0.375rem)] z-10">
        <ArrowLeft />
      </GuildButton>
      <PanelErrorBoundary name="pocket_viewer">
        <Suspense fallback={<p role="status" className="p-4 text-center text-[13px] text-ink-muted">{t("common.loading")}</p>}>
          <WorkbenchPane groupId="pocket" tab={tab} wide={false} />
        </Suspense>
      </PanelErrorBoundary>
    </div>,
    document.body,
  );
}

export function PocketViewer(): ReactElement | null {
  const tab = useUiStore((state) => state.pocketViewers.at(-1));
  return tab ? <ViewerSheet key={tab.id} tab={tab} /> : null;
}

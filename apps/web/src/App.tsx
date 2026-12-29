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
import type { ErrorInfo, ReactElement, ReactNode, RefObject } from "react";
import { Component, Suspense, lazy, useEffect, useMemo, useRef } from "react";

import { ModalLayer } from "./app/ModalLayer";
import type { CampusCanvasHandle } from "./campus/CampusCanvas";
import { CompanionUnlockGate } from "./features/companion";
import { useClientLogReport } from "./features/dev-log/useClientLogReport";
import { useDesktopNotices } from "./features/notices";
import type { CanvasActions } from "./features/palette";
import { useCommandPaletteHotkey, useIdeShortcuts } from "./features/palette";
import { useInterfaceScale } from "./features/settings/useInterfaceScale";
import { useWindowFullscreen } from "./features/settings/windowFullscreen";
import { RichContextMenuHost } from "./features/shared/RichContextMenu";
import { useAutoUpdateCheck } from "./features/updates/useAutoUpdateCheck";
import { workbenchRightInsetPx } from "./features/workbench/workbenchChrome";
import { isDesktopViewport, useViewport } from "./hooks";
import { usePersonaSync } from "./persona";
import { recordClientLog } from "./services/clientLog";
import { INSPECTOR_MAX_WIDTH_PX, INSPECTOR_MIN_WIDTH_PX, useGuildStore, useUiStore } from "./stores";
import { GuildToastStack, PanelErrorBoundary } from "./ui";
import { clampRightDrawerWidth } from "./ui/lib/drawerBounds";

const SHOW_DESIGN_PREVIEW =
  Boolean(import.meta.env?.DEV) && new URLSearchParams(window.location.search).has("design");
const DesignSystemPreview = lazy(() =>
  import("./preview/DesignSystemPreview").then(({ DesignSystemPreview }) => ({ default: DesignSystemPreview })),
);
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
  useClientLogReport();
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
        {showPocketCompanion ? (
          <PanelErrorBoundary name="pocket_companion">
            <PocketCompanionShell />
          </PanelErrorBoundary>
        ) : (
          <GuildPlayground canvasRef={canvasRef} />
        )}
      </Suspense>
      <PanelErrorBoundary name="modals">
        <ModalLayer canvas={canvas} campus={!showPocketCompanion} />
      </PanelErrorBoundary>
      <RichContextMenuHost />
      {lockPreview && transportMode !== "companion" ? <CompanionUnlockGate /> : null}
    </>
  );
}

function reportFrontendLog(level: "info" | "warn" | "error", source: string, message: string): void {
  recordClientLog({ level, target: `web.${source}`, message });
  const invoke = typeof window !== "undefined" ? window.__TAURI_INTERNALS__?.invoke : undefined;
  if (typeof invoke !== "function") return;
  void invoke("log_frontend_event", { level, source, message: message.slice(0, 1024) }).catch(() => undefined);
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { crashed: boolean }> {
  override state = { crashed: false };

  static getDerivedStateFromError(): { crashed: boolean } {
    return { crashed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[app] unexpected render error", error, info.componentStack);
    reportFrontendLog("error", "react_boundary", `${error.name}: ${error.message}`);
  }

  override render(): ReactNode {
    if (!this.state.crashed) return this.props.children;
    const isZh = typeof document !== "undefined" && document.documentElement.lang.toLowerCase().startsWith("zh");
    return (
      <div className="grid h-dvh w-screen place-items-center bg-parchment p-6 text-ink">
        <div className="flex max-w-md flex-col items-center gap-3 rounded-2xl border-2 border-gold/60 bg-parchment-elevated px-6 py-5 text-center shadow-lg">
          <h1 className="font-display text-[18px] font-extrabold text-ink">
            {isZh ? "公会视图需要重新加载" : "The Guildhouse view needs a reload"}
          </h1>
          <p className="text-[13px] leading-relaxed text-ink-muted">
            {isZh
              ? "窗口渲染遇到了意外错误。你的项目、聊天记录与设置都已安全保存。"
              : "The window hit an unexpected display error. Your projects, chats, and settings are safe."}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-1 cursor-pointer rounded-xl border border-gold bg-sky px-4 py-2 text-[13px] font-bold text-white shadow-xs hover:brightness-105"
          >
            {isZh ? "重新加载窗口" : "Reload window"}
          </button>
        </div>
      </div>
    );
  }
}

export function App(): ReactElement {
  useEffect(() => {
    const onError = (event: ErrorEvent): void => {
      const detail = event.error instanceof Error ? `${event.error.name}: ${event.error.message}` : event.message;
      if (detail) reportFrontendLog("error", "window_error", detail);
    };
    const onRejection = (event: PromiseRejectionEvent): void => {
      const reason = event.reason instanceof Error ? `${event.reason.name}: ${event.reason.message}` : String(event.reason ?? "");
      if (reason) reportFrontendLog("error", "unhandled_rejection", reason);
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  return (
    <AppErrorBoundary>
      {SHOW_DESIGN_PREVIEW ? (
        <Suspense fallback={null}>
          <DesignSystemPreview />
        </Suspense>
      ) : (
        <GuildApp />
      )}
      <GuildToastStack />
    </AppErrorBoundary>
  );
}

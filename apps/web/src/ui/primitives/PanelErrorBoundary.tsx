/** Granular React error boundary for non-fatal panel crashes (3D campus, workbench, modals, chat items). */
import type { ErrorInfo, ReactNode } from "react";
import { Component } from "react";

import { translateCurrent } from "../../i18n";

export interface PanelErrorBoundaryProps {
  /** Short panel identifier recorded in console/frontend logs. */
  name: string;
  /** Optional compact inline fallback for small cards (such as chat timeline entries). */
  compact?: boolean;
  /** Changing this key automatically clears the error state (e.g. active tab switch). */
  resetKey?: string | number | null;
  children: ReactNode;
}

interface PanelErrorBoundaryState {
  crashed: boolean;
  prevResetKey: string | number | null | undefined;
}

export class PanelErrorBoundary extends Component<PanelErrorBoundaryProps, PanelErrorBoundaryState> {
  override state: PanelErrorBoundaryState = {
    crashed: false,
    prevResetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(): Partial<PanelErrorBoundaryState> {
    return { crashed: true };
  }

  static getDerivedStateFromProps(
    props: PanelErrorBoundaryProps,
    state: PanelErrorBoundaryState,
  ): Partial<PanelErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return { crashed: false, prevResetKey: props.resetKey };
    }
    return null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[panel-boundary:${this.props.name}] render error`, error, info.componentStack);
    const invoke = typeof window !== "undefined" ? window.__TAURI_INTERNALS__?.invoke : undefined;
    if (typeof invoke === "function") {
      void invoke("log_frontend_event", {
        level: "error",
        source: `panel_boundary:${this.props.name}`,
        message: `${error.name}: ${error.message}`.slice(0, 1024),
      }).catch(() => undefined);
    }
  }

  private readonly retry = (): void => {
    this.setState({ crashed: false });
  };

  override render(): ReactNode {
    if (!this.state.crashed) return this.props.children;
    if (this.props.compact) {
      return (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-xl border border-rose/45 bg-rose/10 px-3 py-2 text-[12px] text-ink">
          <span>{translateCurrent("panel.errorTitle")}</span>
          <button
            type="button"
            onClick={this.retry}
            className="cursor-pointer rounded-lg border border-gold/60 bg-parchment-elevated px-2 py-0.5 text-[11.5px] font-bold text-ink hover:brightness-95"
          >
            {translateCurrent("panel.retry")}
          </button>
        </div>
      );
    }
    return (
      <div role="alert" className="grid size-full min-h-[160px] place-items-center p-4 text-ink">
        <div className="flex max-w-sm flex-col items-center gap-2 rounded-2xl border-2 border-gold/60 bg-parchment-elevated/95 px-5 py-4 text-center shadow-md">
          <p className="pcr-display text-[15px] font-extrabold text-ink">{translateCurrent("panel.errorTitle")}</p>
          <p className="text-[12.5px] leading-snug text-ink-muted">{translateCurrent("panel.errorBody")}</p>
          <button
            type="button"
            onClick={this.retry}
            className="mt-1 cursor-pointer rounded-xl border border-gold bg-sky px-3.5 py-1.5 text-[12.5px] font-bold text-white shadow-xs hover:brightness-105"
          >
            {translateCurrent("panel.retry")}
          </button>
        </div>
      </div>
    );
  }
}

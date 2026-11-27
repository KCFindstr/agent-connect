/**
 * Crisp DOM overlay synced to the Pixi camera at 60 fps.
 *
 * React renders only when the overlay *item list* changes (`useSyncExternalStore` over the
 * `OverlayChannel`). Per-frame anchors bypass React: the channel's frame sink writes
 * `transform: translate3d(x, y, 0)` (and `--arrow-angle`) straight onto element refs, skipping
 * elements whose anchor did not move.
 */
import type { ProjectId, SeatId } from "@acr/shared-types";
import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactElement } from "react";

import { cx } from "../ui";
import type { OverlayChannel, OverlayFrame } from "./OverlayChannel";
import { OverlayApprovalSeal } from "./overlay/OverlayApprovalSeal";
import { OverlayEdgeArrow } from "./overlay/OverlayEdgeArrow";
import { OverlayNameplate } from "./overlay/OverlayNameplate";
import { OverlayProjectTag } from "./overlay/OverlayProjectTag";
import { OverlaySpeechBubble } from "./overlay/OverlaySpeechBubble";
import { OverlaySubagentBadge } from "./overlay/OverlaySubagentBadge";
import type { OverlayItemKind, ProjectedOverlayItem } from "./types";

export interface DomOverlayActions {
  onSelectSeat: (seatId: SeatId) => void;
  onOpenApprovals: (seatId: SeatId) => void;
  onSelectSubagent: (parentSeatId: SeatId, childId: string) => void;
  onFocusSeat: (seatId: SeatId) => void;
  onOpenProjectShowcase: (projectId: ProjectId, clientX: number, clientY: number) => void;
  /** Pointer entered (project) or left (`null`) the floating Project Carpet tag. */
  onHoverProjectTag: (projectId: ProjectId | null) => void;
  /** Measured CSS size of the rendered floating Project Carpet tag for 2D occlusion checks. */
  onMeasureProjectTag?: (projectId: ProjectId, width: number, height: number) => void;
}

export interface DomOverlayBridgeProps extends DomOverlayActions {
  channel: OverlayChannel;
  className?: string;
}

/** Stacking: carpet tag < nameplates < badges < bubbles < seals < edge arrows. */
const Z_BY_KIND: Readonly<Record<OverlayItemKind, string>> = {
  project_tag: "z-[5]",
  nameplate: "z-10",
  subagent_badge: "z-20",
  bubble: "z-30",
  approval_seal: "z-40",
  edge_arrow: "z-50",
};

function renderItem(item: ProjectedOverlayItem, actions: DomOverlayActions): ReactElement {
  switch (item.kind) {
    case "nameplate":
      return <OverlayNameplate item={item} onSelectSeat={actions.onSelectSeat} />;
    case "bubble":
      return <OverlaySpeechBubble item={item} onSelectSeat={actions.onSelectSeat} />;
    case "approval_seal":
      return <OverlayApprovalSeal item={item} onOpenApprovals={actions.onOpenApprovals} />;
    case "edge_arrow":
      return <OverlayEdgeArrow item={item} onFocusSeat={actions.onFocusSeat} />;
    case "subagent_badge":
      return <OverlaySubagentBadge item={item} onSelectSubagent={actions.onSelectSubagent} />;
    case "project_tag":
      return (
        <OverlayProjectTag item={item} onOpenProjectShowcase={actions.onOpenProjectShowcase} onHoverChange={actions.onHoverProjectTag} />
      );
  }
}

export function DomOverlayBridge({ channel, className, ...actions }: DomOverlayBridgeProps): ReactElement {
  const items = useSyncExternalStore(channel.subscribe, channel.getItems, channel.getItems);
  const elements = useRef(new Map<string, HTMLDivElement>());
  const applied = useRef(new Map<string, string>());
  const refCallbacks = useRef(new Map<string, (el: HTMLDivElement | null) => void>());

  const refFor = useCallback((key: string) => {
    let callback = refCallbacks.current.get(key);
    if (!callback) {
      callback = (el: HTMLDivElement | null) => {
        if (el) {
          elements.current.set(key, el);
        } else {
          elements.current.delete(key);
          applied.current.delete(key);
          refCallbacks.current.delete(key);
        }
      };
      refCallbacks.current.set(key, callback);
    }
    return callback;
  }, []);

  useEffect(() => {
    const sink = (frame: OverlayFrame): void => {
      for (const [key, el] of elements.current) {
        const anchor = frame.get(key);
        const visible = anchor?.visible === true;
        const maxWidth = anchor?.maxWidth ?? 0;
        const signature =
          visible && anchor
            ? `${anchor.x}|${anchor.y}|${anchor.angleRad}|${maxWidth}|${anchor.tailOffsetX}`
            : `hidden|${maxWidth}`;
        if (applied.current.get(key) === signature) continue;
        applied.current.set(key, signature);
        if (maxWidth > 0) el.style.setProperty("--overlay-max-w", `${maxWidth}px`);
        else el.style.removeProperty("--overlay-max-w");
        if (!visible || !anchor) {
          el.style.visibility = "hidden";
          continue;
        }
        el.style.visibility = "visible";
        el.style.transform = `translate3d(${anchor.x}px, ${anchor.y}px, 0)`;
        el.style.setProperty("--arrow-angle", `${anchor.angleRad}rad`);
        if (anchor.tailOffsetX !== 0) el.style.setProperty("--bubble-tail-x", `${anchor.tailOffsetX}px`);
        else el.style.removeProperty("--bubble-tail-x");
      }
    };
    channel.setFrameSink(sink);
    return () => channel.setFrameSink(null);
  }, [channel]);

  // Position freshly mounted elements immediately and track real multi-line project card dimensions.
  const projectTagItem = items.find((item) => item.kind === "project_tag") ?? null;
  const projectTagKey = projectTagItem?.key ?? null;
  const projectTagId = projectTagItem?.projectId ?? null;
  useLayoutEffect(() => {
    channel.replayFrame();
    const onMeasure = actions.onMeasureProjectTag;
    if (!onMeasure || !projectTagKey || !projectTagId) return undefined;
    const host = elements.current.get(projectTagKey);
    const target = host?.firstElementChild;
    if (!(target instanceof HTMLElement)) return undefined;
    const report = (): void => {
      const rect = target.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) onMeasure(projectTagId, rect.width, rect.height);
    };
    report();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => report());
    observer.observe(target);
    return () => observer.disconnect();
  }, [channel, items, projectTagKey, projectTagId, actions.onMeasureProjectTag]);

  return (
    <div className={cx("pointer-events-none absolute inset-0 overflow-hidden", className)}>
      {items.map((item) => (
        <div
          key={item.key}
          ref={refFor(item.key)}
          data-overlay-kind={item.kind}
          className={cx("invisible absolute left-0 top-0 will-change-transform", Z_BY_KIND[item.kind])}
        >
          {renderItem(item, actions)}
        </div>
      ))}
    </div>
  );
}

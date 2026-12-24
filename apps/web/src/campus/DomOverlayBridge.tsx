/**
 * Crisp DOM overlay synced to the 3D campus camera at 60 fps.
 *
 * React renders only when the overlay *item list* changes (`useSyncExternalStore` over the
 * `OverlayChannel`). Per-frame anchors bypass React: the channel's frame sink writes
 * `transform: translate3d(x, y, 0)` (and `--arrow-angle`) straight onto element refs, skipping
 * elements whose anchor did not move.
 */
import type { ObjectId, ProjectId, SeatId } from "@acr/shared-types";
import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactElement } from "react";

import { cx } from "../ui";
import type { OverlayChannel, OverlayFrame } from "./OverlayChannel";
import type { ArcadeScreenHandle } from "./arcade/ArcadeScreenController";
import { OverlayApprovalSeal } from "./overlay/OverlayApprovalSeal";
import { OverlayArcadeScreen } from "./overlay/OverlayArcadeScreen";
import { OverlayArcadeTip } from "./overlay/OverlayArcadeTip";
import { OverlayBellTag } from "./overlay/OverlayBellTag";
import { OverlayFurnitureTip } from "./overlay/OverlayFurnitureTip";
import { OverlayBuildActions } from "./overlay/OverlayBuildActions";
import { OverlayCoinBubble } from "./overlay/OverlayCoinBubble";
import { OverlayMintTip } from "./overlay/OverlayMintTip";
import { OverlayEdgeArrow } from "./overlay/OverlayEdgeArrow";
import { OverlayNameplate } from "./overlay/OverlayNameplate";
import { OverlayProjectTag } from "./overlay/OverlayProjectTag";
import { OverlaySpeechBubble } from "./overlay/OverlaySpeechBubble";
import { OverlaySubagentBadge } from "./overlay/OverlaySubagentBadge";
import { OverlayUnreadBadge } from "./overlay/OverlayUnreadBadge";
import type { NameplateOverlayItem, OverlayItemKind, ProjectedOverlayItem } from "./types";

export interface DomOverlayActions {
  onSelectSeat: (seatId: SeatId) => void;
  onSeatContextMenu: (seatId: SeatId, clientX: number, clientY: number) => void;
  onOpenApprovals: (seatId: SeatId) => void;
  onSelectSubagent: (parentSeatId: SeatId, childId: string) => void;
  onFocusSeat: (seatId: SeatId) => void;
  onOpenProjectShowcase: (projectId: ProjectId, clientX: number, clientY: number) => void;
  onOpenProjectSettings?: (projectId: ProjectId) => void;
  onProjectContextMenu?: (projectId: ProjectId, clientX: number, clientY: number) => void;
  /** Pointer entered (project) or left (`null`) the floating Project Carpet tag. */
  onHoverProjectTag: (projectId: ProjectId | null) => void;
  /** Measured CSS size of the rendered floating Project Carpet tag for 2D occlusion checks. */
  onMeasureProjectTag?: (projectId: ProjectId, width: number, height: number) => void;
  /** Pointer entered (seat) or left (`null`) a character nameplate pill / stats card. */
  onHoverNameplate?: (seatId: SeatId | null) => void;
  /** Keyboard focus entered (seat) or left (`null`) a character nameplate pill / stats card. */
  onFocusNameplate?: (seatId: SeatId | null) => void;
  /** Pointer pressed on a character nameplate pill / stats card (hides hover card immediately). */
  onPointerDownNameplate?: () => void;
  /** Measured CSS size of an expanded character stats card for clean viewport clamping. */
  onMeasureNameplate?: (seatId: SeatId, width: number, height: number) => void;
  /** Build Mode quick actions over a piece of furniture. */
  /** A quarter turn or a flip; `false` when the turned piece does not fit. */
  onBuildTurn: (objectId: ObjectId, quarterTurns: 1 | 2) => boolean;
  onBuildMove: (objectId: ObjectId, clientX?: number, clientY?: number) => void;
  onBuildRemove: (objectId: ObjectId) => void;
  onHoverBuildActions: (hovered: boolean) => void;
  /** The Coin Mint's gold bubble was clicked (collect the tray). */
  onCollectMint: (objectId: ObjectId) => void;
  /** Pointer entered (`true`) or left the Coin Mint's bubble (shows the Mint tip). */
  onHoverMintBubble: (hovered: boolean) => void;
  /** An arcade screen was clicked (open the larger view). */
  onOpenArcade: (objectId: ObjectId) => void;
  /** An arcade screen's canvas mounted (`handle`) or unmounted (`null`). */
  onArcadeScreenRef: (objectId: ObjectId, handle: ArcadeScreenHandle | null) => void;
}

export interface DomOverlayBridgeProps extends DomOverlayActions {
  channel: OverlayChannel;
  /** True while the WebGL renderer is booting, failed, or recovering from context loss. */
  disabled?: boolean;
  /** True while Build Mode is active: non-build overlays pass pointer events through to furniture underneath. */
  buildMode?: boolean;
  /** Width of a docked drawer over the campus's right edge (`data-right-inset` on the root, for self-clamping cards). */
  rightInsetPx?: number;
  className?: string;
}

/**
 * Stacking: nameplates < arcade screens < badges < bubbles < the Mint's coin bubble < hovered project
 * dossier & approval seals (a red seal always draws in front of the gold coin bubble) < the Mint's
 * hover card (only while hovered, so it is never hidden under a seal) < edge arrows.
 */
const Z_BY_KIND: Readonly<Record<OverlayItemKind, string>> = {
  coin_bubble: "z-[35]",
  mint_tip: "z-[45]",
  arcade_screen: "z-[15]",
  arcade_tip: "z-10",
  project_tag: "z-40",
  bell_tag: "z-10",
  furniture_tip: "z-10",
  nameplate: "z-10",
  subagent_badge: "z-20",
  bubble: "z-30",
  unread_badge: "z-[39]",
  approval_seal: "z-40",
  edge_arrow: "z-50",
  build_actions: "z-50",
};

function renderItem(item: ProjectedOverlayItem, actions: DomOverlayActions): ReactElement {
  switch (item.kind) {
    case "nameplate":
      return (
        <OverlayNameplate
          item={item}
          onSelectSeat={actions.onSelectSeat}
          onSeatContextMenu={actions.onSeatContextMenu}
          onHoverChange={actions.onHoverNameplate}
          onFocusChange={actions.onFocusNameplate}
          onPointerDown={actions.onPointerDownNameplate}
        />
      );
    case "bubble":
      return <OverlaySpeechBubble item={item} onSelectSeat={actions.onSelectSeat} />;
    case "approval_seal":
      return <OverlayApprovalSeal item={item} onOpenApprovals={actions.onOpenApprovals} />;
    case "unread_badge":
      return <OverlayUnreadBadge item={item} onSelectSeat={actions.onSelectSeat} />;
    case "edge_arrow":
      return <OverlayEdgeArrow item={item} onFocusSeat={actions.onFocusSeat} />;
    case "subagent_badge":
      return <OverlaySubagentBadge item={item} onSelectSubagent={actions.onSelectSubagent} />;
    case "project_tag":
      return (
        <OverlayProjectTag
          item={item}
          onOpenProjectShowcase={actions.onOpenProjectShowcase}
          onOpenProjectSettings={actions.onOpenProjectSettings}
          onProjectContextMenu={actions.onProjectContextMenu}
          onHoverChange={actions.onHoverProjectTag}
        />
      );
    case "bell_tag":
      return <OverlayBellTag item={item} />;
    case "furniture_tip":
      return <OverlayFurnitureTip item={item} />;
    case "coin_bubble":
      return <OverlayCoinBubble item={item} onCollect={actions.onCollectMint} onHoverChange={actions.onHoverMintBubble} />;
    case "mint_tip":
      return <OverlayMintTip item={item} />;
    case "arcade_screen":
      return <OverlayArcadeScreen item={item} onOpen={actions.onOpenArcade} onScreenRef={actions.onArcadeScreenRef} />;
    case "arcade_tip":
      return <OverlayArcadeTip item={item} />;
    case "build_actions":
      return (
        <OverlayBuildActions
          item={item}
          onTurn={actions.onBuildTurn}
          onMove={actions.onBuildMove}
          onRemove={actions.onBuildRemove}
          onHoverChange={actions.onHoverBuildActions}
        />
      );
  }
}

export function DomOverlayBridge({ channel, disabled = false, buildMode = false, rightInsetPx = 0, className, ...actions }: DomOverlayBridgeProps): ReactElement {
  const items = useSyncExternalStore(channel.subscribe, channel.getItems, channel.getItems);
  const rootRef = useRef<HTMLDivElement>(null);
  const elements = useRef(new Map<string, HTMLDivElement>());
  const applied = useRef(new Map<string, string>());
  const refCallbacks = useRef(new Map<string, (el: HTMLDivElement | null) => void>());

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    root.inert = disabled;
    if (disabled && document.activeElement instanceof HTMLElement && root.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  }, [disabled]);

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
          el.style.pointerEvents = "none";
          el.setAttribute("aria-hidden", "true");
          el.inert = true;
          continue;
        }
        el.style.visibility = "visible";
        el.style.pointerEvents = "";
        el.removeAttribute("aria-hidden");
        el.inert = false;
        el.style.transform = `translate3d(${anchor.x}px, ${anchor.y}px, 0)`;
        el.style.setProperty("--arrow-angle", `${anchor.angleRad}rad`);
        if (anchor.tailOffsetX !== 0) el.style.setProperty("--bubble-tail-x", `${anchor.tailOffsetX}px`);
        else el.style.removeProperty("--bubble-tail-x");
      }
    };
    channel.setFrameSink(sink);
    return () => channel.setFrameSink(null);
  }, [channel]);

  // Position freshly mounted elements immediately and track real multi-line project card + hovered nameplate dimensions.
  const projectTagItem = items.find((item) => item.kind === "project_tag") ?? null;
  const projectTagKey = projectTagItem?.key ?? null;
  const projectTagId = projectTagItem?.projectId ?? null;
  const hoveredPlateItem =
    items.find((item): item is NameplateOverlayItem => item.kind === "nameplate" && item.hovered) ?? null;
  const hoveredPlateKey = hoveredPlateItem?.key ?? null;
  const hoveredPlateSeatId = hoveredPlateItem?.seatId ?? null;
  useLayoutEffect(() => {
    channel.replayFrame();
    const cleanups: Array<() => void> = [];
    const observe = (key: string | null, reportSize: ((width: number, height: number) => void) | null): void => {
      if (!key || !reportSize) return;
      const host = elements.current.get(key);
      const target = host?.firstElementChild;
      if (!(target instanceof HTMLElement)) return;
      const report = (): void => {
        const rect = target.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) reportSize(rect.width, rect.height);
      };
      report();
      if (typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(() => report());
      observer.observe(target);
      cleanups.push(() => observer.disconnect());
    };
    if (actions.onMeasureProjectTag && projectTagKey && projectTagId) {
      const onMeasure = actions.onMeasureProjectTag;
      observe(projectTagKey, (w, h) => onMeasure(projectTagId, w, h));
    }
    if (actions.onMeasureNameplate && hoveredPlateKey && hoveredPlateSeatId) {
      const onMeasure = actions.onMeasureNameplate;
      observe(hoveredPlateKey, (w, h) => onMeasure(hoveredPlateSeatId, w, h));
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [
    channel,
    items,
    projectTagKey,
    projectTagId,
    actions.onMeasureProjectTag,
    hoveredPlateKey,
    hoveredPlateSeatId,
    actions.onMeasureNameplate,
  ]);

  return (
    <div
      ref={rootRef}
      aria-hidden={disabled || undefined}
      data-right-inset={Math.max(0, Math.round(rightInsetPx))}
      className={cx("pointer-events-none absolute inset-0 overflow-hidden", className)}
    >
      {items.map((item) => (
        <div
          key={item.key}
          ref={refFor(item.key)}
          data-overlay-kind={item.kind}
          className={cx(
            "invisible absolute left-0 top-0 will-change-transform",
            item.kind === "nameplate" && item.hovered ? "z-[38]" : Z_BY_KIND[item.kind],
            buildMode && item.kind !== "build_actions" && "pointer-events-none [&_*]:!pointer-events-none",
          )}
        >
          {renderItem(item, actions)}
        </div>
      ))}
    </div>
  );
}

/**
 * React bridge and renderer-independent campus helpers. CampusCanvas loads the renderer on demand.
 */
export { CampusCanvas } from "./CampusCanvas";
export type { CampusCanvasHandle, CampusCanvasProps } from "./CampusCanvas";

export { DomOverlayBridge } from "./DomOverlayBridge";
export type { DomOverlayActions, DomOverlayBridgeProps } from "./DomOverlayBridge";
export { OverlayChannel } from "./OverlayChannel";
export type { OverlayFrame, OverlayFrameSink } from "./OverlayChannel";

export { CROSSPET_DRAG_MIME, parseExternalDragPayload, serializeExternalDragPayload } from "./dragPayload";

export {
  DEFAULT_ISO,
  boundsContainTile,
  cameraOrigin,
  cellKey,
  computeOffscreenEdgeArrow,
  createIsoProjection,
  depthKey,
  footprintCells,
  gridDeltaToScreen,
  gridDistance,
  gridToWorld,
  isPointInViewport,
  nextRot,
  normalizeRot,
  rotOffset,
  screenToWorld,
  tileCenter,
  worldToGrid,
  worldToScreen,
  worldToTile,
} from "./IsoMath";
export type { CameraTransform, EdgeArrowOptions, EdgeArrowPlacement, IsoProjection, Rotation } from "./IsoMath";

export {
  DEG,
  DragPendulum,
  FIXED_DT,
  LEG_CURVE,
  MAX_FRAME_DT,
  PY_CURVE,
  SQ_CURVE,
  SecondOrderSpring,
  TAU,
  clampFrameDt,
  evalArm,
  evalCurve,
  evalLeg,
  shouldFreezeSprings,
} from "./SpringPhysics";

export { parseFurnitureManifest, parsePackManifest, parseRigManifest } from "./manifestParsers";

export {
  itemCells,
  resolveFurnitureArt,
  resolveItemSpec,
  rotationSpecFor,
  rugBounds,
  seatPlacementFor,
  stripDepthTile,
  validatePlacement,
  workStyleFor,
} from "./furnitureGeometry";
export type { FurnitureArt, SeatPlacement, WorkStyle } from "./furnitureGeometry";

export {
  computePodLayouts,
  computeSeatHome,
  createDefaultRoomTiles,
  indexScene,
  isStationCompatible,
  resolveRigFamily,
} from "./sceneModel";
export type { PodLayout, SceneIndex, SeatHome } from "./sceneModel";

export { buildOverlayItems } from "./overlayProjection";

export { ZOOM_STEPS } from "./constants";
export * from "./types";

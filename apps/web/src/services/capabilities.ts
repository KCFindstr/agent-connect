import type { TransportCapabilities } from "./types";

/** Before a transport is selected nothing is assumed to work (fail closed). */
export const NO_TRANSPORT_CAPABILITIES: Readonly<TransportCapabilities> = Object.freeze({
  interruptTurn: false,
  seatLifecycle: false,
  podCreation: false,
  seatRelocation: false,
  whiteboardTaskTransition: false,
  companionAdmin: false,
  deviceRevocation: false,
  liveEvents: false,
  commandCompletion: false,
  buildEdit: false,
  podSettings: false,
  projectEdit: false,
  projectRepoPathEdit: false,
  workspaceTrust: false,
  artifactPreview: false,
  runtimeDetail: "summary",
});

/** HTML5 drag-and-drop contract for dragging CrossPets from the bottom dock onto the campus. */
import { isRecord } from "./jsonDecode";
import type { ExternalDragPayload } from "./types";

export const CROSSPET_DRAG_MIME = "application/x-acr-crosspet";

export function serializeExternalDragPayload(payload: ExternalDragPayload): string {
  return JSON.stringify(payload);
}

/** Strictly parse a dock payload (returns `null` for anything malformed). */
export function parseExternalDragPayload(raw: string): ExternalDragPayload | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(json)) return null;
  const { seatId, presetId, family, displayName } = json;
  if (typeof family !== "string" || typeof displayName !== "string") return null;
  return {
    seatId: typeof seatId === "string" ? seatId : null,
    presetId: typeof presetId === "string" ? presetId : null,
    family,
    displayName,
  };
}

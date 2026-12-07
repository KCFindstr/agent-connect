/** Shared validation of Project Pod metadata at the transport boundary. */
import type { UpdateProjectRequest } from "@acr/shared-types";

import { DaemonClientError } from "./errors";

/** True when the patch carries at least one field besides `projectId` / `expectedDaemonEpoch` (`null` clears count). */
export function hasProjectChanges(request: UpdateProjectRequest): boolean {
  return request.name !== undefined || request.repoPath !== undefined ||
    request.accentColor !== undefined || request.shapeGlyph !== undefined ||
    request.collaborationMode !== undefined ||
    request.agentWakes !== undefined || request.agentTurnsPerMinute !== undefined ||
    request.noWorktrees !== undefined || request.defaultModels !== undefined ||
    request.coordinatorSeatId !== undefined;
}

// ── Project names ────────────────────────────────────────────────────────────

export const PROJECT_NAME_MAX_CHARS = 120;

/** C0 / DEL / C1 controls plus U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR. */
const NAME_FORBIDDEN = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;

/** A single-line name of 1..=120 code points after trimming; raw input must contain zero control/separator chars. */
export function isValidProjectName(raw: string): boolean {
  if (NAME_FORBIDDEN.test(raw)) return false;
  const name = raw.trim();
  return name.length > 0 && Array.from(name).length <= PROJECT_NAME_MAX_CHARS;
}

const INVALID_NAME = `project name must be 1..=${PROJECT_NAME_MAX_CHARS} single-line non-control characters`;

/** Founding-time name check with the daemon's wording. */
export function assertValidProjectName(raw: string): void {
  if (!isValidProjectName(raw)) throw new DaemonClientError("INVALID_INPUT", INVALID_NAME);
}

/** Transport-side defense in depth: throw `INVALID_INPUT` before an invalid patch is serialized. */
export function isAgentTurnRate(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 120);
}

export function isWakeDebounceSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 120;
}

export function assertValidProjectPatch(request: UpdateProjectRequest): void {
  if (request.name !== undefined) assertValidProjectName(request.name);
  if (request.agentWakes !== undefined && typeof request.agentWakes !== "boolean") {
    throw new DaemonClientError("INVALID_INPUT", "agentWakes must be a boolean");
  }
  if (request.agentTurnsPerMinute !== undefined && !isAgentTurnRate(request.agentTurnsPerMinute)) {
    throw new DaemonClientError("INVALID_INPUT", "agentTurnsPerMinute must be null or an integer from 1 to 120");
  }
  if (request.noWorktrees !== undefined && typeof request.noWorktrees !== "boolean") {
    throw new DaemonClientError("INVALID_INPUT", "noWorktrees must be a boolean");
  }
  if (
    request.coordinatorSeatId !== undefined &&
    request.coordinatorSeatId !== null &&
    (typeof request.coordinatorSeatId !== "string" || request.coordinatorSeatId.trim() === "")
  ) {
    throw new DaemonClientError("INVALID_INPUT", "coordinatorSeatId must be null or a non-empty seat ID");
  }
}

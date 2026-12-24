/** Shared validation of Project Pod metadata at the transport boundary. */
import type { UpdateProjectRequest } from "@acr/shared-types";

import { DaemonClientError } from "./errors";

/** True when the patch carries at least one field besides `projectId` / `expectedDaemonEpoch` (`null` clears count). */
export function hasProjectChanges(request: UpdateProjectRequest): boolean {
  return request.name !== undefined || request.repoPath !== undefined ||
    request.accentColor !== undefined || request.shapeGlyph !== undefined ||
    request.collaborationMode !== undefined ||
    request.agentWakes !== undefined || request.agentTurnsPerMinute !== undefined ||
    request.useWorktrees !== undefined || request.defaultModels !== undefined ||
    request.coordinatorSeatId !== undefined || hasDesktopProjectChanges(request) ||
    request.defaultAutonomyMode !== undefined || request.wakeDebounceSeconds !== undefined ||
    request.maxConcurrentTurns !== undefined;
}

// ── Project names ────────────────────────────────────────────────────────────

export function hasDesktopProjectChanges(request: UpdateProjectRequest): boolean {
  return request.repoPath !== undefined || request.customInstructionsMd !== undefined ||
    request.worktreeBaseBranch !== undefined || request.worktreeBranchPrefix !== undefined ||
    request.autoCleanupWorktreesOnRetire !== undefined;
}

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

const BIDI_CONTROL = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

export function normalizeCustomInstructions(value: string | null): string | null {
  const clean = value?.replace(BIDI_CONTROL, "").trim() ?? "";
  if (clean.includes("\0") || new TextEncoder().encode(clean).length > 8192) {
    throw new DaemonClientError("INVALID_INPUT", "customInstructionsMd must be at most 8192 bytes and contain no NUL");
  }
  return clean || null;
}

function validWorktreeRef(value: string, prefix: boolean): boolean {
  const name = prefix && value.endsWith("/") ? value.slice(0, -1) : value;
  return Array.from(value).length <= (prefix ? 64 : 128) &&
    value.replace(BIDI_CONTROL, "") === value &&
    !/[\s\p{Cc}~^:?*\[\\]/u.test(name) && !name.includes("..") && !name.includes("@{") &&
    !name.startsWith("-") && !name.endsWith(".") && name !== "@" &&
    name.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

function isNullableInteger(value: number | null, min: number, max: number): boolean {
  return value === null || (Number.isInteger(value) && value >= min && value <= max);
}

export function assertValidProjectPatch(request: UpdateProjectRequest): void {
  if (request.name !== undefined) assertValidProjectName(request.name);
  if (request.customInstructionsMd !== undefined) normalizeCustomInstructions(request.customInstructionsMd);
  if ((request.worktreeBaseBranch != null && !validWorktreeRef(request.worktreeBaseBranch, false)) ||
      (request.worktreeBranchPrefix != null && !validWorktreeRef(request.worktreeBranchPrefix, true))) {
    throw new DaemonClientError("INVALID_INPUT", "Invalid worktree branch or branch prefix");
  }
  if (request.autoCleanupWorktreesOnRetire !== undefined && typeof request.autoCleanupWorktreesOnRetire !== "boolean") {
    throw new DaemonClientError("INVALID_INPUT", "autoCleanupWorktreesOnRetire must be a boolean");
  }
  if (request.defaultAutonomyMode != null && !["living", "work_focused", "silent"].includes(request.defaultAutonomyMode)) {
    throw new DaemonClientError("INVALID_INPUT", "Invalid defaultAutonomyMode");
  }
  if (request.wakeDebounceSeconds !== undefined && !isNullableInteger(request.wakeDebounceSeconds, 0, 300)) {
    throw new DaemonClientError("INVALID_INPUT", "wakeDebounceSeconds must be null or an integer from 0 to 300");
  }
  if (request.maxConcurrentTurns !== undefined && !isNullableInteger(request.maxConcurrentTurns, 1, 16)) {
    throw new DaemonClientError("INVALID_INPUT", "maxConcurrentTurns must be null or an integer from 1 to 16");
  }
  if (request.agentWakes !== undefined && typeof request.agentWakes !== "boolean") {
    throw new DaemonClientError("INVALID_INPUT", "agentWakes must be a boolean");
  }
  if (request.agentTurnsPerMinute !== undefined && !isAgentTurnRate(request.agentTurnsPerMinute)) {
    throw new DaemonClientError("INVALID_INPUT", "agentTurnsPerMinute must be null or an integer from 1 to 120");
  }
  if (request.useWorktrees !== undefined && typeof request.useWorktrees !== "boolean") {
    throw new DaemonClientError("INVALID_INPUT", "useWorktrees must be a boolean");
  }
  if (
    request.coordinatorSeatId !== undefined &&
    request.coordinatorSeatId !== null &&
    (typeof request.coordinatorSeatId !== "string" || request.coordinatorSeatId.trim() === "")
  ) {
    throw new DaemonClientError("INVALID_INPUT", "coordinatorSeatId must be null or a non-empty seat ID");
  }
}

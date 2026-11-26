/**
 * Editor drafts for the Project Showcase and the minimal `UpdateProjectRequest` patches they produce.
 * Patch semantics mirror the daemon's `Option<Option<T>>`: unchanged keys are omitted, and a nullable
 * field is sent as `null` only when it is being cleared.
 */
import type { ProjectPod, UpdateProjectRequest } from "@acr/shared-types";

import type { CapField } from "../../services";
import { CAP_FIELDS, parseCapText } from "../../services";
import { sameAccent } from "../shared/podIdentityPalette";

export type { CapField };
export { CAP_FIELDS };

export interface IdentityDraft {
  name: string;
  repoPath: string;
  accentColor: string;
  shapeGlyph: string;
}

/** Remount key: keyed ONLY on confirmed identity fields so saving caps preserves unsaved identity edits (P2 #5). */
export function identityDraftKey(pod: ProjectPod): string {
  return [pod.id, pod.name, pod.repoPath ?? "", pod.accentColor, pod.shapeGlyph].join("|");
}

export function identityDraftOf(pod: ProjectPod): IdentityDraft {
  return { name: pod.name, repoPath: pod.repoPath ?? "", accentColor: pod.accentColor, shapeGlyph: pod.shapeGlyph };
}

/** Changed identity fields only; `repoPath` only where the transport may bind it (blank clears it). */
export function identityPatch(pod: ProjectPod, draft: IdentityDraft, repoEditable: boolean): UpdateProjectRequest {
  const name = draft.name.trim();
  const repoPath = draft.repoPath.trim() || null;
  return {
    projectId: pod.id,
    ...(name !== pod.name ? { name } : {}),
    ...(repoEditable && repoPath !== pod.repoPath ? { repoPath } : {}),
    ...(sameAccent(draft.accentColor, pod.accentColor) ? {} : { accentColor: draft.accentColor }),
    ...(draft.shapeGlyph === pod.shapeGlyph ? {} : { shapeGlyph: draft.shapeGlyph }),
  };
}

export type CapDrafts = Readonly<Record<CapField, string>>;
export type CapClearSet = Readonly<Record<CapField, boolean>>;

export const NO_CLEARED_CAPS: CapClearSet = Object.freeze({
  maxTurnsPerHour: false,
  maxTokensPerHour: false,
  maxSpendUsdPerDay: false,
});

/** Remount key: keyed ONLY on confirmed cap fields so saving identity preserves unsaved cap edits (P2 #5). */
export function capDraftsKey(pod: ProjectPod): string {
  const marker = (value: number | null | undefined): string => (value === undefined ? "?" : value === null ? "null" : String(value));
  return [pod.id, ...CAP_FIELDS.map((field) => marker(pod[field]))].join("|");
}

export function capDraftsOf(pod: ProjectPod): CapDrafts {
  const text = (value: number | null | undefined): string => (value == null ? "" : String(value));
  return {
    maxTurnsPerHour: text(pod.maxTurnsPerHour),
    maxTokensPerHour: text(pod.maxTokensPerHour),
    maxSpendUsdPerDay: text(pod.maxSpendUsdPerDay),
  };
}

/** A cap draft as a value: `null` = blank/uncapped, `undefined` = not a valid cap. */
export function parseCap(field: CapField, text: string): number | null | undefined {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return parseCapText(field, trimmed);
}

/**
 * Changed caps only (explicit `null` clears one); `null` while any draft is invalid.
 * When `pod[field]` is `undefined` (unknown on an older/partial remote summary), leaving the field
 * blank is a no-op unless `cleared[field]` was explicitly staged via the "Clear cap" action.
 */
export function capsPatch(pod: ProjectPod, drafts: CapDrafts, cleared: CapClearSet = NO_CLEARED_CAPS): UpdateProjectRequest | null {
  const patch: UpdateProjectRequest = { projectId: pod.id };
  for (const field of CAP_FIELDS) {
    const saved = pod[field];
    const next = parseCap(field, drafts[field]);
    if (next === undefined) return null;
    if (saved === undefined) {
      if (next !== null) patch[field] = next;
      else if (cleared[field]) patch[field] = null;
      continue;
    }
    if (next !== saved) patch[field] = next;
  }
  return patch;
}

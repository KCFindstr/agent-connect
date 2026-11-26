/**
 * `UpdateProjectRequest` patch semantics and the wire-boundary validation shared by the guild store,
 * the Remote Companion client, the demo sandbox, and the Project Showcase / Project Setup forms. The
 * bounds mirror `acr_core::sqlite::world` (`validate_project_name`, `validate_budget_limits`) and are
 * slightly stricter where a browser could otherwise corrupt a value on its way out:
 *
 *   · project names reject every control character (Rust `char::is_control`) AND the Unicode line /
 *     paragraph separators, which would silently break the "single line" rule;
 *   · cap strings must match a strict digit pattern BEFORE `Number()` (so `9007199254740991.1` is
 *     rejected instead of rounding onto `MAX_SAFE_INTEGER`), and every cap must be finite: an
 *     `NaN` / `Infinity` never reaches `JSON.stringify`, which would turn it into a `null` (a clear).
 */
import type { UpdateProjectRequest } from "@acr/shared-types";

import { DaemonClientError } from "./errors";

/** True when the patch carries at least one field besides `projectId` / `expectedDaemonEpoch` (`null` clears count). */
export function hasProjectChanges(request: UpdateProjectRequest): boolean {
  return Object.entries(request).some(
    ([key, value]) => key !== "projectId" && key !== "expectedDaemonEpoch" && value !== undefined,
  );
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

// ── Budget caps ──────────────────────────────────────────────────────────────

export type CapField = "maxTurnsPerHour" | "maxTokensPerHour" | "maxSpendUsdPerDay";

export const CAP_FIELDS: readonly CapField[] = ["maxTurnsPerHour", "maxTokensPerHour", "maxSpendUsdPerDay"];

export interface CapRule {
  /** Whole numbers only (`u32` turns, JS-safe `i64` tokens). */
  integer: boolean;
  /** Smallest accepted value (inclusive). */
  min: number;
  /** Values must be strictly greater than `min` when true. */
  minExclusive: boolean;
  max: number;
}

/** Turns: `1..=u32::MAX`; tokens: `1..=MAX_SAFE_INTEGER`; spend: finite `0..=1_000_000` USD per day (matches Rust). */
export const CAP_RULES: Readonly<Record<CapField, CapRule>> = {
  maxTurnsPerHour: { integer: true, min: 1, minExclusive: false, max: 4_294_967_295 },
  maxTokensPerHour: { integer: true, min: 1, minExclusive: false, max: Number.MAX_SAFE_INTEGER },
  maxSpendUsdPerDay: { integer: false, min: 0, minExclusive: false, max: 1_000_000 },
};

const INTEGER_TEXT = /^\d+$/;
/** Accepts plain decimals and valid JS scientific notation (e.g. `0`, `1e-7`, `2.5`) while rejecting non-numeric junk. */
const DECIMAL_TEXT = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

export function isValidCapValue(field: CapField, value: number): boolean {
  const rule = CAP_RULES[field];
  if (!Number.isFinite(value) || value > rule.max) return false;
  if (rule.integer && !Number.isSafeInteger(value)) return false;
  return rule.minExclusive ? value > rule.min : value >= rule.min;
}

/** A typed cap as a number, or `undefined` when the text is not a valid cap for `field`. */
export function parseCapText(field: CapField, text: string): number | undefined {
  const trimmed = text.trim();
  if (!(CAP_RULES[field].integer ? INTEGER_TEXT : DECIMAL_TEXT).test(trimmed)) return undefined;
  const value = Number(trimmed);
  return isValidCapValue(field, value) ? value : undefined;
}

export type ProjectPatchProblem = "name" | CapField;

/** The first field of `request` that may not cross the wire (`null` clears are always valid), or `null`. */
export function projectPatchProblem(request: UpdateProjectRequest): ProjectPatchProblem | null {
  if (request.name !== undefined && !isValidProjectName(request.name)) return "name";
  for (const field of CAP_FIELDS) {
    const value = request[field];
    if (value !== undefined && value !== null && !isValidCapValue(field, value)) return field;
  }
  return null;
}

/** The daemon's own rejection wording for each problem (transports surface it verbatim). */
const PROBLEM_MESSAGE: Readonly<Record<ProjectPatchProblem, string>> = {
  name: `project name must be 1..=${PROJECT_NAME_MAX_CHARS} single-line non-control characters`,
  maxTurnsPerHour: `maxTurnsPerHour must be within 1..=${CAP_RULES.maxTurnsPerHour.max} or null`,
  maxTokensPerHour: "maxTokensPerHour must be within 1..=MAX_SAFE_JS_INT or null",
  maxSpendUsdPerDay: `maxSpendUsdPerDay must be a finite number in [0, ${CAP_RULES.maxSpendUsdPerDay.max}] or null`,
};

/** Founding-time name check with the daemon's wording. */
export function assertValidProjectName(raw: string): void {
  if (!isValidProjectName(raw)) throw new DaemonClientError("INVALID_INPUT", PROBLEM_MESSAGE.name);
}

/** Transport-side defense in depth: throw `INVALID_INPUT` before an invalid patch is serialized. */
export function assertValidProjectPatch(request: UpdateProjectRequest): void {
  const problem = projectPatchProblem(request);
  if (problem) throw new DaemonClientError("INVALID_INPUT", PROBLEM_MESSAGE[problem]);
}

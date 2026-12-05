import type { FileDiff, RewindPoint, RewindResult, RewindSupport, TurnChangeSet, TurnFileChange, WorkingTreeChanges, WorkingTreeFile } from "@acr/shared-types";

import { isValidRfc3339Timestamp } from "./wireGuards";

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const string = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;
const bool = (value: unknown): value is boolean => typeof value === "boolean";
const id = (value: unknown): value is string => string(value, 512) && value.length > 0 && !/[\u0000-\u001f\u007f]/u.test(value);
const relative = (value: unknown): value is string => string(value, 4096) &&
  !/[\u0000-\u001f\u007f:\\]/u.test(value) && value.split("/").every((part) => part && part !== "." && part !== "..");
const dateOrNull = (value: unknown): boolean => value === null || isValidRfc3339Timestamp(value);
const list = <T>(value: unknown, max: number, item: (entry: unknown) => entry is T): value is T[] =>
  Array.isArray(value) && value.length <= max && value.every(item);

export const isRewindSupport = (value: unknown): value is RewindSupport =>
  record(value) && bool(value.conversation) && bool(value.files) && bool(value.together) &&
  (!value.together || value.conversation && value.files);

const isRewindPoint = (value: unknown): value is RewindPoint => record(value) &&
  id(value.turnId) && isValidRfc3339Timestamp(value.startedAt) && typeof value.prompt === "string" &&
  [...value.prompt].length <= 200 && bool(value.conversation) && bool(value.files);

export const isRewindPoints = (value: unknown): value is RewindPoint[] => list(value, 50, isRewindPoint);

export const isRewindResult = (value: unknown): value is RewindResult => record(value) &&
  (value.outcome === "rewound" || value.outcome === "partial" || value.outcome === "unsupported" ||
    value.outcome === "busy" || value.outcome === "stale") &&
  (value.restoredPrompt === null || string(value.restoredPrompt, 256 * 1024)) &&
  (value.filesRestored === null || count(value.filesRestored)) &&
  list(value.skipped, 256, (entry): entry is string => string(entry, 4096));

const fields = (value: Record<string, unknown>): boolean => relative(value.path) &&
  (value.oldPath === null || relative(value.oldPath)) && count(value.additions) && count(value.deletions) && bool(value.binary);
const kind = (value: unknown): value is TurnFileChange["kind"] =>
  value === "added" || value === "modified" || value === "deleted" || value === "renamed";
const isTurnFile = (value: unknown): value is TurnFileChange => record(value) &&
  fields(value) && kind(value.kind) && bool(value.truncated) && bool(value.pruned);
const isWorkingFile = (value: unknown): value is WorkingTreeFile => record(value) &&
  fields(value) && (kind(value.status) || value.status === "untracked" || value.status === "conflicted");

const isTurnChangeSet = (value: unknown): value is TurnChangeSet => record(value) &&
  id(value.turnId) && isValidRfc3339Timestamp(value.startedAt) && dateOrNull(value.endedAt) &&
  dateOrNull(value.rewoundAt) && list(value.files, 500, isTurnFile);

export const isTurnChangeSets = (value: unknown): value is TurnChangeSet[] => list(value, 50, isTurnChangeSet);

export const isWorkingTreeChanges = (value: unknown): value is WorkingTreeChanges => record(value) &&
  bool(value.git) && (value.branch === null || string(value.branch, 4096)) &&
  list(value.files, 500, isWorkingFile) && bool(value.truncated) &&
  (value.git || value.files.length === 0 && value.branch === null);

export const isFileDiff = (value: unknown): value is FileDiff => record(value) &&
  string(value.diff, 256 * 1024) && new TextEncoder().encode(value.diff).byteLength <= 256 * 1024 &&
  bool(value.truncated) && bool(value.pruned) && (!value.pruned || value.diff === "");

export const isWorkingTreeFileDiff = (value: unknown): value is FileDiff =>
  isFileDiff(value) && !value.pruned;

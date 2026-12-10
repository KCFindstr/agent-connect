/** Defense-in-depth validation and normalization for in-app GitHub Release update checks. */
import type { UpdateCheckResult, UpdateCheckStatus, UpdateUnavailableReason } from "@acr/shared-types";

import { isRecord } from "./wireGuards";

const TRUSTED_REPO_OWNER = "KCFindstr";
const TRUSTED_REPO_NAME = "agent-connect";
const MAX_URL_LENGTH = 2048;

function hasForbiddenUrlChars(raw: string): boolean {
  if (raw.includes("\\")) return true;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Accepts only credential-free HTTPS GitHub Release URLs under
 * `https://github.com/KCFindstr/agent-connect/releases/{tag,download}/...`.
 */
export function normalizeTrustedReleaseUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > MAX_URL_LENGTH || hasForbiddenUrlChars(raw)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "github.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }

  const segments = parsed.pathname.split("/").slice(1);
  if (segments.length < 5 || segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return null;
  }

  if (
    segments[0] !== TRUSTED_REPO_OWNER ||
    segments[1] !== TRUSTED_REPO_NAME ||
    segments[2] !== "releases"
  ) {
    return null;
  }

  const kind = segments[3];
  const validSubpath = (kind === "tag" && segments.length === 5) || (kind === "download" && segments.length === 6);
  if (!validSubpath) return null;

  return parsed.href;
}

export function isTrustedReleaseUrl(raw: unknown): raw is string {
  return normalizeTrustedReleaseUrl(raw) !== null;
}

function isUpdateStatus(value: unknown): value is UpdateCheckStatus {
  return value === "update_available" || value === "up_to_date" || value === "unavailable";
}

function isUnavailableReason(value: unknown): value is UpdateUnavailableReason {
  return (
    value === "not_published" ||
    value === "rate_limited" ||
    value === "network" ||
    value === "invalid_response" ||
    value === "unsupported_transport"
  );
}

function optionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function makeUnavailableUpdateResult(
  currentVersion: string,
  reason: UpdateUnavailableReason,
  checkedAt = new Date().toISOString(),
): UpdateCheckResult {
  return {
    status: "unavailable",
    currentVersion,
    unavailableReason: reason,
    checkedAt,
  };
}

/** Validates an untrusted update payload at runtime and strips any non-repo URLs. */
export function sanitizeUpdateCheckResult(raw: unknown, fallbackVersion: string): UpdateCheckResult {
  const fallbackCheckedAt = new Date().toISOString();
  if (!isRecord(raw) || !isUpdateStatus(raw.status)) {
    return makeUnavailableUpdateResult(fallbackVersion, "invalid_response", fallbackCheckedAt);
  }

  const currentVersion = optionalNonEmptyString(raw.currentVersion) ?? fallbackVersion;
  const checkedAt = optionalNonEmptyString(raw.checkedAt) ?? fallbackCheckedAt;
  const latestVersion = optionalNonEmptyString(raw.latestVersion);
  const releaseName = optionalNonEmptyString(raw.releaseName);
  const releaseUrl = normalizeTrustedReleaseUrl(raw.releaseUrl) ?? undefined;
  const downloadUrl = normalizeTrustedReleaseUrl(raw.downloadUrl) ?? undefined;
  const downloadAssetName = downloadUrl ? optionalNonEmptyString(raw.downloadAssetName) : undefined;
  const releaseNotes = optionalNonEmptyString(raw.releaseNotes);
  const publishedAt = optionalNonEmptyString(raw.publishedAt);
  const canAutoInstall = typeof raw.canAutoInstall === "boolean" ? raw.canAutoInstall : undefined;

  if (raw.status === "update_available") {
    if (!latestVersion || !releaseUrl) {
      return makeUnavailableUpdateResult(currentVersion, "invalid_response", checkedAt);
    }
    return {
      status: "update_available",
      currentVersion,
      latestVersion,
      ...(releaseName ? { releaseName } : {}),
      releaseUrl,
      ...(downloadUrl ? { downloadUrl } : {}),
      ...(downloadAssetName ? { downloadAssetName } : {}),
      ...(releaseNotes ? { releaseNotes } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(canAutoInstall !== undefined ? { canAutoInstall } : {}),
      checkedAt,
    };
  }

  if (raw.status === "up_to_date") {
    return {
      status: "up_to_date",
      currentVersion,
      ...(latestVersion ? { latestVersion } : {}),
      ...(releaseUrl ? { releaseUrl } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(canAutoInstall !== undefined ? { canAutoInstall } : {}),
      checkedAt,
    };
  }

  const unavailableReason = isUnavailableReason(raw.unavailableReason) ? raw.unavailableReason : "network";
  return {
    ...makeUnavailableUpdateResult(currentVersion, unavailableReason, checkedAt),
    ...(raw.cachedUpdateInvalidated === true ? { cachedUpdateInvalidated: true } : {}),
  };
}

/** Preferred validated download URL for the primary update button (direct installer or release page). */
export function resolveUpdateActionUrl(result: UpdateCheckResult | null): string | null {
  if (!result || result.status !== "update_available") return null;
  return normalizeTrustedReleaseUrl(result.downloadUrl) ?? normalizeTrustedReleaseUrl(result.releaseUrl);
}

/** Validated GitHub Release page URL for viewing release notes and all platform installers. */
export function resolveReleasePageUrl(result: UpdateCheckResult | null): string | null {
  if (!result) return null;
  return normalizeTrustedReleaseUrl(result.releaseUrl);
}

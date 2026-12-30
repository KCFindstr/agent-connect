/** File size limits from the settings, counted the way the daemon counts them. */
import type { GuildSettings } from "@acr/shared-types";

const MIB = 1024 * 1024;

function limit(settings: GuildSettings | null, key: string, fallback: number): number {
  const value = settings?.options?.[key];
  return typeof value === "number" ? value : fallback;
}

/** The largest picture, video or sound shown in the app. */
export const previewLimitBytes = (settings: GuildSettings | null): number => limit(settings, "limits.previewMb", 8) * MIB;

/** The largest file that can be pinned or attached to a quest. */
export const artifactLimitBytes = (settings: GuildSettings | null): number => limit(settings, "limits.artifactMb", 10) * MIB;

export interface AttachmentLimits {
  /** Files in one message. */
  count: number;
  fileBytes: number;
  /** All files of one message together. */
  totalBytes: number;
}

/** What may go with a message. `remote`: from a device without full desktop access. */
export function attachmentLimits(settings: GuildSettings | null, remote: boolean): AttachmentLimits {
  const here = limit(settings, "limits.attachmentLocalMb", 25);
  const away = limit(settings, "limits.attachmentRemoteMb", 10);
  return {
    count: limit(settings, "limits.attachmentsPerMessage", 20),
    fileBytes: (remote ? away : here) * MIB,
    totalBytes: Math.max(100, 2 * Math.max(here, away)) * MIB,
  };
}

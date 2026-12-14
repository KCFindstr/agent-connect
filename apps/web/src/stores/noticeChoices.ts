/** Which events may show a desktop notification. Kept on this device. */
import type { DesktopNotificationKind } from "@acr/shared-types";

export const NOTICE_KINDS = ["approval", "question", "turn_finished", "turn_failed", "cli_limit", "long_chain", "mention"] as const satisfies readonly DesktopNotificationKind[];
export type NoticeKind = (typeof NOTICE_KINDS)[number];

const STORAGE_KEY = "acr.notices.off";
const DEFAULT_OFF: readonly NoticeKind[] = ["mention"];

/** Unknown names are dropped, the rest is kept. */
export function parseNoticesOff(raw: string | null): readonly NoticeKind[] {
  if (raw === null) return DEFAULT_OFF;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? NOTICE_KINDS.filter((kind) => parsed.includes(kind)) : DEFAULT_OFF;
  } catch {
    return DEFAULT_OFF;
  }
}

function load(): readonly NoticeKind[] {
  try {
    return parseNoticesOff(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_OFF;
  }
}

let off: readonly NoticeKind[] = typeof window === "undefined" ? DEFAULT_OFF : load();

export function noticesOff(): readonly NoticeKind[] {
  return off;
}

export function isNoticeOn(kind: NoticeKind): boolean {
  return !off.includes(kind);
}

export function setNoticeOn(kind: NoticeKind, on: boolean): readonly NoticeKind[] {
  off = NOTICE_KINDS.filter((known) => (known === kind ? !on : off.includes(known)));
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(off));
  } catch {
    // Storage may be unavailable; the choice then lasts until the window closes.
  }
  return off;
}

const REPLY_ALERTS_KEY = "acr.notices.replyAlerts";

/** Stored "off" turns reply alerts off; anything else (including nothing stored) keeps them on. */
export function parseReplyAlertsOn(raw: string | null): boolean {
  return raw !== "off";
}

let replyAlertsOn: boolean = (() => {
  if (typeof window === "undefined") return true;
  try {
    return parseReplyAlertsOn(window.localStorage.getItem(REPLY_ALERTS_KEY));
  } catch {
    return true;
  }
})();

/** Whether a finished turn with unread replies raises a toast, a sound, and a background notice. */
export function isReplyAlertOn(): boolean {
  return replyAlertsOn;
}

export function setReplyAlertOn(on: boolean): boolean {
  replyAlertsOn = on;
  try {
    window.localStorage.setItem(REPLY_ALERTS_KEY, on ? "on" : "off");
  } catch {
    // Storage may be unavailable; the choice then lasts until the window closes.
  }
  return replyAlertsOn;
}

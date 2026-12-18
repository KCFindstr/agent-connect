/**
 * Cross-transport notification click routing and browser Notification API delivery
 * (used by Remote Companion across desktop browsers and mobile Pocket Companion).
 */
import type {
  DesktopNoticeClickedPayload,
  DesktopNotificationRequest,
  DesktopNotificationResult,
} from "@acr/shared-types";

import { DaemonClientError } from "./errors";

export const DESKTOP_NOTICE_CLICKED_EVENT = "acr://desktop-notice-clicked";

export type DesktopNoticeClickListener = (payload: DesktopNoticeClickedPayload) => void;

const clickListeners = new Set<DesktopNoticeClickListener>();

export function onDesktopNoticeClicked(listener: DesktopNoticeClickListener): () => void {
  clickListeners.add(listener);
  return () => {
    clickListeners.delete(listener);
  };
}

export function emitDesktopNoticeClicked(payload: DesktopNoticeClickedPayload): void {
  for (const listener of [...clickListeners]) {
    try {
      listener(payload);
    } catch (error) {
      console.warn("[notices] desktop notice click listener threw", error);
    }
  }
}

/** Strip ASCII control chars and Unicode bidi overrides, bounded by Unicode scalar count. */
export function sanitizeNotificationText(value: string, max: number): string {
  const cleaned = value.replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e-\u200f\u2028-\u202e\u2066-\u206f]/g,
    "",
  );
  const chars = Array.from(cleaned);
  return chars.length > max ? chars.slice(0, max).join("") : cleaned;
}

export type BrowserNotificationAvailability = "available" | "insecure_context" | "unsupported";

export interface BrowserNotificationInstanceLike {
  onclick: ((this: unknown, ev?: unknown) => unknown) | null;
  close?: () => void;
}

export interface BrowserNotificationConstructorLike {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  new (title: string, options?: NotificationOptions): BrowserNotificationInstanceLike;
}

export interface BrowserNotificationEnv {
  isSecureContext?: boolean;
  Notification?: BrowserNotificationConstructorLike;
  document?: { hidden?: boolean; hasFocus?: () => boolean };
  focusWindow?: () => void;
  serviceWorker?: {
    getRegistration?: () => Promise<{
      showNotification?: (title: string, options?: NotificationOptions) => Promise<void>;
    } | undefined>;
  };
}

function defaultEnv(): BrowserNotificationEnv {
  return {
    isSecureContext: typeof window !== "undefined" ? Boolean(window.isSecureContext) : false,
    Notification:
      typeof window !== "undefined" && typeof Notification !== "undefined"
        ? (Notification as unknown as BrowserNotificationConstructorLike)
        : undefined,
    document: typeof document !== "undefined" ? document : undefined,
    focusWindow: () => {
      if (typeof window !== "undefined" && typeof window.focus === "function") {
        window.focus();
      }
    },
    serviceWorker:
      typeof navigator !== "undefined" && "serviceWorker" in navigator
        ? navigator.serviceWorker
        : undefined,
  };
}

export function getBrowserNotificationAvailability(
  env: Pick<BrowserNotificationEnv, "isSecureContext" | "Notification"> = defaultEnv(),
): BrowserNotificationAvailability {
  if (!env.Notification) return "unsupported";
  if (!env.isSecureContext) return "insecure_context";
  return "available";
}

export function buildClickPayload(request: DesktopNotificationRequest): DesktopNoticeClickedPayload {
  return {
    kind: request.kind,
    ...(request.seatId ? { seatId: request.seatId } : {}),
    ...(request.approvalId ? { approvalId: request.approvalId } : {}),
    ...(request.threadKey ? { threadKey: request.threadKey } : {}),
  };
}

/**
 * Deliver a browser notification on Remote Companion (both Remote PC and Pocket Companion).
 * - Never silently drops notifications via an artificial 6/min rate limit.
 * - Falls back to `ServiceWorkerRegistration.showNotification` when `new Notification(...)` throws
 *   (e.g. Android Chrome / mobile PWAs).
 * - Wires click handling to focus the window and jump to the triggering seat / approval / thread.
 */
export async function deliverBrowserNotification(
  request: DesktopNotificationRequest,
  overrides?: BrowserNotificationEnv,
): Promise<DesktopNotificationResult> {
  const env = overrides ?? defaultEnv();
  const availability = getBrowserNotificationAvailability(env);
  if (availability === "unsupported") {
    throw new DaemonClientError("SERVICE_UNAVAILABLE", "This browser does not support notifications");
  }
  if (availability === "insecure_context") {
    throw new DaemonClientError(
      "POLICY_DENIED",
      "Browser notifications require a secure context (HTTPS or localhost)",
    );
  }

  const NotificationCtor = env.Notification!;
  const focused =
    env.document !== undefined &&
    env.document.hidden !== true &&
    (typeof env.document.hasFocus !== "function" || env.document.hasFocus());

  if (!request.force && focused) {
    return { shown: false, reason: "focused" };
  }

  if (NotificationCtor.permission === "denied") {
    throw new DaemonClientError("POLICY_DENIED", "Browser notifications are blocked for this site");
  }

  if (NotificationCtor.permission === "default") {
    if (!request.force) {
      return { shown: false, reason: "permission_default" };
    }
    const granted = await NotificationCtor.requestPermission();
    if (granted !== "granted") {
      throw new DaemonClientError("POLICY_DENIED", "Browser notification permission was not granted");
    }
  }

  const cleanTitle = sanitizeNotificationText(request.title, 80);
  const cleanBody = sanitizeNotificationText(request.body, 200);
  const clickPayload = buildClickPayload(request);

  try {
    const notification = new NotificationCtor(cleanTitle, {
      body: cleanBody,
      data: clickPayload,
    });
    notification.onclick = () => {
      env.focusWindow?.();
      emitDesktopNoticeClicked(clickPayload);
      notification.close?.();
    };
    return { shown: true };
  } catch (constructError) {
    // Mobile Chrome / Android WebViews throw on `new Notification(...)` and require a Service Worker registration.
    if (typeof env.serviceWorker?.getRegistration === "function") {
      try {
        const registration = await env.serviceWorker.getRegistration();
        if (registration && typeof registration.showNotification === "function") {
          await registration.showNotification(cleanTitle, {
            body: cleanBody,
            data: clickPayload,
          });
          return { shown: true };
        }
      } catch (swError) {
        const detail = swError instanceof Error ? swError.message : String(swError);
        throw new DaemonClientError("SERVICE_UNAVAILABLE", `Browser notification failed: ${detail}`);
      }
    }
    const detail = constructError instanceof Error ? constructError.message : String(constructError);
    throw new DaemonClientError("SERVICE_UNAVAILABLE", `Browser notification failed: ${detail}`);
  }
}

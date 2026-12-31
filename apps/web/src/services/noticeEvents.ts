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
export const NOTICE_SW_URL = "/sw-notices.js";
const NOTICE_ICON_URL = "/app-icon-192.png";
export const NOTICE_SW_CLICK_MESSAGE_TYPE = "acr-notice-clicked";
export const NOTICE_SW_READY_MESSAGE_TYPE = "acr-notice-ready";
export const NOTICE_HASH_PREFIX = "#acr-notice=";

const SW_ACTIVATION_TIMEOUT_MS = 5_000;

export type DesktopNoticeClickListener = (payload: DesktopNoticeClickedPayload) => void;

const clickListeners = new Set<DesktopNoticeClickListener>();
const listenedServiceWorkers = new WeakSet<BrowserServiceWorkerContainerLike>();
const readyNotifiedServiceWorkers = new WeakSet<BrowserServiceWorkerContainerLike>();
const registeredServiceWorkers = new WeakMap<
  BrowserServiceWorkerContainerLike,
  Promise<BrowserServiceWorkerRegistrationLike | null>
>();

const VALID_NOTICE_KINDS: ReadonlySet<string> = new Set([
  "approval",
  "question",
  "turn_finished",
  "turn_failed",
  "cli_limit",
  "long_chain",
  "mention",
]);

function isDesktopNoticeClickedPayload(value: unknown): value is DesktopNoticeClickedPayload {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.kind !== "string" || !VALID_NOTICE_KINDS.has(candidate.kind)) return false;
  if (candidate.seatId !== undefined && typeof candidate.seatId !== "string") return false;
  if (candidate.approvalId !== undefined && typeof candidate.approvalId !== "string") return false;
  if (candidate.threadKey !== undefined && typeof candidate.threadKey !== "string") return false;
  return true;
}

export function onDesktopNoticeClicked(listener: DesktopNoticeClickListener): () => void {
  clickListeners.add(listener);
  attachNotificationServiceWorkerListener();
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

/** `needs_install`: an iPhone or iPad browser tab. iOS offers notifications only to a web app opened from the Home Screen. */
export type BrowserNotificationAvailability = "available" | "insecure_context" | "needs_install" | "unsupported";

export interface BrowserNotificationInstanceLike {
  onclick: ((this: unknown, ev?: unknown) => unknown) | null;
  close?: () => void;
}

export interface BrowserNotificationConstructorLike {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  new (title: string, options?: NotificationOptions): BrowserNotificationInstanceLike;
}

export interface BrowserServiceWorkerLike {
  state?: string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  postMessage?: (message: unknown) => void;
}

export interface BrowserServiceWorkerRegistrationLike {
  active?: BrowserServiceWorkerLike | null;
  installing?: BrowserServiceWorkerLike | null;
  waiting?: BrowserServiceWorkerLike | null;
  showNotification?: (title: string, options?: NotificationOptions) => Promise<void>;
}

export interface BrowserServiceWorkerContainerLike {
  controller?: BrowserServiceWorkerLike | null;
  register?: (
    scriptURL: string,
    options?: { scope?: string },
  ) => Promise<BrowserServiceWorkerRegistrationLike>;
  getRegistration?: (scope?: string) => Promise<BrowserServiceWorkerRegistrationLike | undefined>;
  ready?: Promise<BrowserServiceWorkerRegistrationLike>;
  addEventListener?: (type: string, listener: (event: MessageEvent) => void) => void;
  removeEventListener?: (type: string, listener: (event: MessageEvent) => void) => void;
}

export interface BrowserNotificationEnv {
  isSecureContext?: boolean;
  isTauri?: boolean;
  /** `navigator.standalone`, which only iOS and iPadOS define: false in a browser tab. */
  standalone?: boolean;
  Notification?: BrowserNotificationConstructorLike;
  document?: { hidden?: boolean; hasFocus?: () => boolean };
  focusWindow?: () => void;
  serviceWorker?: BrowserServiceWorkerContainerLike;
  locationHash?: string;
  clearLocationHash?: () => void;
  swActivationTimeoutMs?: number;
}

function defaultEnv(): BrowserNotificationEnv {
  return {
    isSecureContext: typeof window !== "undefined" ? Boolean(window.isSecureContext) : false,
    isTauri:
      typeof window !== "undefined" &&
      ("__TAURI_INTERNALS__" in window || "__TAURI__" in window),
    standalone:
      typeof navigator !== "undefined" ? (navigator as Navigator & { standalone?: boolean }).standalone : undefined,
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
        ? (navigator.serviceWorker as unknown as BrowserServiceWorkerContainerLike)
        : undefined,
    locationHash: typeof window !== "undefined" ? window.location?.hash : undefined,
    clearLocationHash: () => {
      if (
        typeof window !== "undefined" &&
        window.location?.hash?.startsWith(NOTICE_HASH_PREFIX) &&
        typeof window.history?.replaceState === "function"
      ) {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      }
    },
  };
}

/**
 * Reads and clears a cold-start `#acr-notice=<json>` hash set by `/sw-notices.js` when a
 * notification tap opened a brand-new window.
 */
export function consumeColdStartNoticeHash(
  env: Pick<BrowserNotificationEnv, "locationHash" | "clearLocationHash"> = defaultEnv(),
): DesktopNoticeClickedPayload | null {
  const hash = env.locationHash;
  if (!hash || !hash.startsWith(NOTICE_HASH_PREFIX)) return null;
  const encoded = hash.slice(NOTICE_HASH_PREFIX.length);
  env.clearLocationHash?.();
  if (!encoded || encoded.length > 2048) return null;
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(encoded));
    return isDesktopNoticeClickedPayload(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function notifyServiceWorkerClientReady(
  sw: BrowserServiceWorkerContainerLike,
  clearOnly: boolean,
): void {
  const message = clearOnly
    ? { type: NOTICE_SW_READY_MESSAGE_TYPE, clearOnly: true }
    : { type: NOTICE_SW_READY_MESSAGE_TYPE };
  if (typeof sw.controller?.postMessage === "function") {
    try {
      sw.controller.postMessage(message);
      return;
    } catch {
      // Fall through to active registration lookup.
    }
  }
  if (typeof sw.getRegistration === "function") {
    void sw
      .getRegistration(NOTICE_SW_URL)
      .then((reg) => reg ?? sw.getRegistration?.())
      .then((reg) => {
        if (typeof reg?.active?.postMessage === "function") {
          reg.active.postMessage(message);
        }
      })
      .catch(() => undefined);
  }
}

/**
 * Attaches a single `"message"` listener on `navigator.serviceWorker` to route
 * `{ type: "acr-notice-clicked", payload }` messages from `/sw-notices.js` into
 * `emitDesktopNoticeClicked`. When click listeners are registered, also consumes any cold-start
 * URL hash and sends `{ type: "acr-notice-ready" }` so cold-start clicks are delivered after mount.
 */
export function attachNotificationServiceWorkerListener(
  env: Pick<
    BrowserNotificationEnv,
    "isSecureContext" | "isTauri" | "serviceWorker" | "focusWindow" | "locationHash" | "clearLocationHash"
  > = defaultEnv(),
): void {
  if (!env.isSecureContext || env.isTauri) return;

  if (env.serviceWorker && typeof env.serviceWorker.addEventListener === "function") {
    if (!listenedServiceWorkers.has(env.serviceWorker)) {
      listenedServiceWorkers.add(env.serviceWorker);
      env.serviceWorker.addEventListener("message", (event: MessageEvent) => {
        const data = event?.data as { type?: unknown; payload?: unknown } | null | undefined;
        if (!data || data.type !== NOTICE_SW_CLICK_MESSAGE_TYPE) return;
        if (!isDesktopNoticeClickedPayload(data.payload)) return;
        env.focusWindow?.();
        emitDesktopNoticeClicked(data.payload);
      });
    }
  }

  if (clickListeners.size === 0) return;

  const coldStartFromHash = consumeColdStartNoticeHash(env);
  if (coldStartFromHash) {
    emitDesktopNoticeClicked(coldStartFromHash);
  }

  if (env.serviceWorker && !readyNotifiedServiceWorkers.has(env.serviceWorker)) {
    readyNotifiedServiceWorkers.add(env.serviceWorker);
    notifyServiceWorkerClientReady(env.serviceWorker, coldStartFromHash !== null);
  }
}

function isRegistrationActive(
  reg: BrowserServiceWorkerRegistrationLike | undefined | null,
): boolean {
  if (!reg || typeof reg.showNotification !== "function") return false;
  if (reg.active !== undefined) return reg.active !== null;
  if (reg.installing || reg.waiting) return false;
  return true;
}

async function waitForActiveRegistration(
  sw: BrowserServiceWorkerContainerLike,
  reg: BrowserServiceWorkerRegistrationLike | undefined | null,
  timeoutMs: number,
): Promise<BrowserServiceWorkerRegistrationLike | null> {
  if (reg && isRegistrationActive(reg)) return reg;

  const pendingWorker = reg?.installing ?? reg?.waiting ?? null;
  const hasReady = sw.ready !== undefined && typeof sw.ready.then === "function";
  if (!pendingWorker && !hasReady) return null;

  return new Promise<BrowserServiceWorkerRegistrationLike | null>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onStateChange: (() => void) | null = null;

    const finish = (value: BrowserServiceWorkerRegistrationLike | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (pendingWorker && onStateChange && typeof pendingWorker.removeEventListener === "function") {
        pendingWorker.removeEventListener("statechange", onStateChange);
      }
      resolve(value);
    };

    timer = setTimeout(() => finish(null), timeoutMs);

    if (hasReady) {
      sw.ready!.then(
        (readyReg) => {
          if (readyReg && isRegistrationActive(readyReg)) {
            finish(readyReg);
          } else if (!pendingWorker) {
            finish(null);
          }
        },
        () => {
          if (!pendingWorker) finish(null);
        },
      );
    }

    if (pendingWorker && reg) {
      const checkWorkerState = (): void => {
        if (pendingWorker.state === "activated") {
          if (typeof reg.showNotification === "function" && (reg.active === undefined || reg.active !== null)) {
            finish(reg);
          } else if (!hasReady) {
            finish(null);
          }
        } else if (pendingWorker.state === "redundant") {
          if (!hasReady) finish(null);
        }
      };

      if (pendingWorker.state === "activated" || pendingWorker.state === "redundant") {
        checkWorkerState();
        return;
      }
      if (typeof pendingWorker.addEventListener === "function") {
        onStateChange = checkWorkerState;
        pendingWorker.addEventListener("statechange", onStateChange);
      } else if (!hasReady) {
        finish(null);
      }
    }
  });
}

/**
 * Lazily ensures `/sw-notices.js` is registered and active in a browser secure context (non-Tauri).
 * Waits for activation (`reg.active` / `sw.ready` / `statechange` -> `"activated"`) before
 * returning a registration so `showNotification` never fails on a freshly installing worker.
 * Non-fatal: returns `null` if Service Workers are unavailable or registration/activation fails.
 */
export async function ensureNotificationServiceWorker(
  env: Pick<
    BrowserNotificationEnv,
    "isSecureContext" | "isTauri" | "serviceWorker" | "focusWindow" | "locationHash" | "clearLocationHash" | "swActivationTimeoutMs"
  > = defaultEnv(),
): Promise<BrowserServiceWorkerRegistrationLike | null> {
  if (!env.isSecureContext || env.isTauri || !env.serviceWorker) return null;
  const sw = env.serviceWorker;
  attachNotificationServiceWorkerListener(env);

  const existingPromise = registeredServiceWorkers.get(sw);
  if (existingPromise) return existingPromise;

  const timeoutMs = env.swActivationTimeoutMs ?? SW_ACTIVATION_TIMEOUT_MS;
  const pending = (async (): Promise<BrowserServiceWorkerRegistrationLike | null> => {
    try {
      let registration: BrowserServiceWorkerRegistrationLike | undefined;
      if (typeof sw.getRegistration === "function") {
        registration = (await sw.getRegistration(NOTICE_SW_URL)) ?? (await sw.getRegistration());
        if (registration && isRegistrationActive(registration)) {
          return registration;
        }
      }
      if (!registration && typeof sw.register === "function") {
        registration = await sw.register(NOTICE_SW_URL, { scope: "/" });
      }
      const active = await waitForActiveRegistration(sw, registration, timeoutMs);
      if (active) return active;
    } catch {
      // Non-fatal: SW registration can fail in restricted browser modes or demo sandboxes.
    }
    registeredServiceWorkers.delete(sw);
    return null;
  })();

  registeredServiceWorkers.set(sw, pending);
  return pending;
}

export function getBrowserNotificationAvailability(
  env: Pick<BrowserNotificationEnv, "isSecureContext" | "Notification" | "standalone"> = defaultEnv(),
): BrowserNotificationAvailability {
  if (!env.Notification) return env.isSecureContext && env.standalone === false ? "needs_install" : "unsupported";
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
 * - Shows it through `/sw-notices.js`, the only way that works on phones: `new Notification(...)` throws on
 *   Android and is not supported on iOS, where it does not throw. Without a Service Worker, uses the constructor.
 * - Wires click handling (direct `onclick` and SW `acr-notice-clicked` messages) to focus the
 *   window and jump to the triggering seat / approval / thread.
 */
export async function deliverBrowserNotification(
  request: DesktopNotificationRequest,
  overrides?: BrowserNotificationEnv,
): Promise<DesktopNotificationResult> {
  const env = overrides ?? defaultEnv();
  const availability = getBrowserNotificationAvailability(env);
  if (availability === "unsupported" || availability === "needs_install") {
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
  const options: NotificationOptions = { body: cleanBody, icon: NOTICE_ICON_URL, data: clickPayload };

  const registration = await ensureNotificationServiceWorker(env);
  if (registration && typeof registration.showNotification === "function") {
    try {
      await registration.showNotification(cleanTitle, options);
      return { shown: true };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new DaemonClientError("SERVICE_UNAVAILABLE", `Browser notification failed: ${detail}`);
    }
  }

  try {
    const notification = new NotificationCtor(cleanTitle, options);
    notification.onclick = () => {
      env.focusWindow?.();
      emitDesktopNoticeClicked(clickPayload);
      notification.close?.();
    };
    return { shown: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new DaemonClientError("SERVICE_UNAVAILABLE", `Browser notification failed: ${detail}`);
  }
}

/** Unit tests for Remote Companion browser notifications, SW fallback, error handling, and click routing. */
import type { DesktopNoticeClickedPayload } from "@acr/shared-types";

import { DaemonClientError } from "./errors";
import {
  deliverBrowserNotification,
  getBrowserNotificationAvailability,
  onDesktopNoticeClicked,
  sanitizeNotificationText,
  type BrowserNotificationConstructorLike,
  type BrowserNotificationInstanceLike,
} from "./noticeEvents";

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`noticeEvents.test: ${message}`);
}

export async function runNoticeEventsTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Availability detection & sanitization.
  {
    assert(getBrowserNotificationAvailability({ isSecureContext: true, Notification: undefined }) === "unsupported", "detects missing Notification API");
    assert(
      getBrowserNotificationAvailability({
        isSecureContext: false,
        Notification: {} as BrowserNotificationConstructorLike,
      }) === "insecure_context",
      "detects insecure HTTP context",
    );
    assert(
      getBrowserNotificationAvailability({
        isSecureContext: true,
        Notification: {} as BrowserNotificationConstructorLike,
      }) === "available",
      "detects available secure context",
    );
    assert(sanitizeNotificationText("\u202e\nHello\u0007World", 5) === "Hello", "strips control/bidi chars and clamps length");
    passed += 1;
  }

  // 2. Focus suppression, permission checks, and honest error reporting.
  {
    const counters = { requestCalls: 0, constructed: 0 };
    let currentPerm: NotificationPermission = "default";
    class FakeNotification implements BrowserNotificationInstanceLike {
      static get permission(): NotificationPermission {
        return currentPerm;
      }
      static async requestPermission(): Promise<NotificationPermission> {
        counters.requestCalls += 1;
        return currentPerm;
      }
      onclick: ((this: unknown, ev?: unknown) => unknown) | null = null;
      constructor(public title: string, public options?: NotificationOptions) {
        counters.constructed += 1;
      }
      close(): void {}
    }

    // Insecure context rejects with POLICY_DENIED.
    let insecureErr: unknown = null;
    try {
      await deliverBrowserNotification(
        { kind: "turn_finished", title: "Test", body: "Body", force: true },
        { isSecureContext: false, Notification: FakeNotification },
      );
    } catch (error) {
      insecureErr = error;
    }
    assert(insecureErr instanceof DaemonClientError && insecureErr.code === "POLICY_DENIED", "insecure HTTP context reports POLICY_DENIED");

    // Focused non-forced notice suppresses without prompting.
    const focusedRes = await deliverBrowserNotification(
      { kind: "turn_finished", title: "Done", body: "All set" },
      { isSecureContext: true, Notification: FakeNotification, document: { hidden: false, hasFocus: () => true } },
    );
    assert(!focusedRes.shown && focusedRes.reason === "focused" && counters.requestCalls === 0, "focused window suppresses non-forced notification");

    // Background non-forced notice with default permission returns permission_default without prompting.
    const permRes = await deliverBrowserNotification(
      { kind: "turn_finished", title: "Done", body: "All set" },
      { isSecureContext: true, Notification: FakeNotification, document: { hidden: true, hasFocus: () => false } },
    );
    assert(!permRes.shown && permRes.reason === "permission_default" && counters.requestCalls === 0, "default permission returns permission_default");

    // Forced Test button requests permission and rejects cleanly if denied.
    currentPerm = "default";
    let deniedErr: unknown = null;
    try {
      await deliverBrowserNotification(
        { kind: "turn_finished", title: "Test", body: "Body", force: true },
        { isSecureContext: true, Notification: FakeNotification, document: { hidden: false, hasFocus: () => true } },
      );
    } catch (error) {
      deniedErr = error;
    }
    assert(counters.requestCalls === 1 && deniedErr instanceof DaemonClientError && deniedErr.code === "POLICY_DENIED", "forced test prompts permission and reports denial");
    assert(counters.constructed === 0, "no notification constructed when permission denied");
    passed += 1;
  }

  // 3. No 6/min drop, click-to-focus & click payload dispatch.
  {
    const created: FakeNotice[] = [];
    class FakeNotice implements BrowserNotificationInstanceLike {
      static permission: NotificationPermission = "granted";
      static async requestPermission(): Promise<NotificationPermission> {
        return "granted";
      }
      onclick: ((this: unknown, ev?: unknown) => unknown) | null = null;
      closed = false;
      constructor(public title: string, public options?: NotificationOptions) {
        created.push(this);
      }
      close(): void {
        this.closed = true;
      }
    }

    let focusedCount = 0;
    const clicks: DesktopNoticeClickedPayload[] = [];
    const unsub = onDesktopNoticeClicked((payload) => clicks.push(payload));
    try {
      for (let i = 0; i < 10; i += 1) {
        const res = await deliverBrowserNotification(
          {
            kind: "approval",
            title: `Approval ${i}`,
            body: "Run command",
            seatId: "seat-1",
            approvalId: `apr-${i}`,
            threadKey: "seat-1",
          },
          {
            isSecureContext: true,
            Notification: FakeNotice,
            document: { hidden: true, hasFocus: () => false },
            focusWindow: () => {
              focusedCount += 1;
            },
          },
        );
        assert(res.shown, `notification #${i} should not be rate-limited`);
      }
      assert(created.length === 10, "all 10 notifications delivered without 6/min cap");
      created[9]?.onclick?.call(created[9]);
      assert(focusedCount === 1, "clicking browser notification focuses the window");
      assert(created[9]?.closed === true, "clicking browser notification closes it");
      assert(
        clicks.length === 1 &&
          clicks[0]?.kind === "approval" &&
          clicks[0]?.seatId === "seat-1" &&
          clicks[0]?.approvalId === "apr-9",
        "clicking browser notification emits routing payload",
      );
    } finally {
      unsub();
    }
    passed += 1;
  }

  // 4. Mobile browser fallback to ServiceWorkerRegistration.showNotification when `new Notification` throws.
  {
    class ThrowingMobileNotification implements BrowserNotificationInstanceLike {
      static permission: NotificationPermission = "granted";
      static async requestPermission(): Promise<NotificationPermission> {
        return "granted";
      }
      onclick: ((this: unknown, ev?: unknown) => unknown) | null = null;
      constructor() {
        throw new TypeError("Illegal constructor. Use ServiceWorkerRegistration.showNotification()");
      }
    }

    const swCalls: Array<{ title: string; options?: NotificationOptions }> = [];
    const res = await deliverBrowserNotification(
      { kind: "question", title: "Need input", body: "Pick a branch", seatId: "seat-2", approvalId: "q-1" },
      {
        isSecureContext: true,
        Notification: ThrowingMobileNotification,
        document: { hidden: true, hasFocus: () => false },
        serviceWorker: {
          getRegistration: async () => ({
            showNotification: async (title, options) => {
              swCalls.push({ title, options });
            },
          }),
        },
      },
    );
    assert(res.shown && swCalls.length === 1 && swCalls[0]?.title === "Need input", "falls back to ServiceWorkerRegistration.showNotification on mobile");

    // If no SW is registered, surfaces honest SERVICE_UNAVAILABLE error.
    let noSwErr: unknown = null;
    try {
      await deliverBrowserNotification(
        { kind: "question", title: "Need input", body: "Pick a branch", force: true },
        {
          isSecureContext: true,
          Notification: ThrowingMobileNotification,
          serviceWorker: { getRegistration: async () => undefined },
        },
      );
    } catch (error) {
      noSwErr = error;
    }
    assert(noSwErr instanceof DaemonClientError && noSwErr.code === "SERVICE_UNAVAILABLE", "surfaces honest error when both constructor and SW fallback fail");
    passed += 1;
  }

  return { passed };
}

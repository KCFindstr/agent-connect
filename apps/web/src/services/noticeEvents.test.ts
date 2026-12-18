/** Unit tests for Remote Companion browser notifications, SW fallback, error handling, and click routing. */
import type { DesktopNoticeClickedPayload } from "@acr/shared-types";

import { DaemonClientError } from "./errors";
import {
  NOTICE_HASH_PREFIX,
  NOTICE_SW_CLICK_MESSAGE_TYPE,
  NOTICE_SW_READY_MESSAGE_TYPE,
  NOTICE_SW_URL,
  attachNotificationServiceWorkerListener,
  deliverBrowserNotification,
  ensureNotificationServiceWorker,
  getBrowserNotificationAvailability,
  onDesktopNoticeClicked,
  sanitizeNotificationText,
  type BrowserNotificationConstructorLike,
  type BrowserNotificationInstanceLike,
  type BrowserServiceWorkerContainerLike,
  type BrowserServiceWorkerRegistrationLike,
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

  // 5. Lazy `/sw-notices.js` registration, click message forwarding, and non-fatal Tauri/error handling.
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

    const registeredCalls: Array<{ scriptURL: string; scope?: string }> = [];
    const shownCalls: Array<{ title: string; options?: NotificationOptions }> = [];
    const messageListeners: Array<(event: MessageEvent) => void> = [];
    let focusedCount = 0;

    const mockSw: BrowserServiceWorkerContainerLike = {
      getRegistration: async () => undefined,
      register: async (scriptURL, options) => {
        registeredCalls.push({ scriptURL, scope: options?.scope });
        return {
          showNotification: async (title, opts) => {
            shownCalls.push({ title, options: opts });
          },
        };
      },
      addEventListener: (type, listener) => {
        if (type === "message") messageListeners.push(listener);
      },
    };

    const clicks: DesktopNoticeClickedPayload[] = [];
    const unsub = onDesktopNoticeClicked((payload) => clicks.push(payload));
    try {
      const first = await deliverBrowserNotification(
        {
          kind: "turn_finished",
          title: "Ready",
          body: "Done",
          seatId: "seat-9",
          threadKey: "seat-9:child:c-1",
        },
        {
          isSecureContext: true,
          Notification: ThrowingMobileNotification,
          document: { hidden: true, hasFocus: () => false },
          focusWindow: () => {
            focusedCount += 1;
          },
          serviceWorker: mockSw,
        },
      );
      const second = await deliverBrowserNotification(
        { kind: "approval", title: "Approve", body: "Run", seatId: "seat-9", approvalId: "apr-1" },
        {
          isSecureContext: true,
          Notification: ThrowingMobileNotification,
          document: { hidden: true, hasFocus: () => false },
          focusWindow: () => {
            focusedCount += 1;
          },
          serviceWorker: mockSw,
        },
      );
      assert(first.shown && second.shown, "both mobile notifications delivered via lazily registered SW");
      assert(
        registeredCalls.length === 1 &&
          registeredCalls[0]?.scriptURL === NOTICE_SW_URL &&
          registeredCalls[0]?.scope === "/",
        "lazily registers /sw-notices.js once per ServiceWorkerContainer",
      );
      assert(shownCalls.length === 2, "both notifications forwarded to registration.showNotification");
      assert(messageListeners.length === 1, "attaches exactly one SW message listener");

      // Valid SW click message forwards to desktop notice click listeners and focuses window.
      messageListeners[0]?.({
        data: {
          type: NOTICE_SW_CLICK_MESSAGE_TYPE,
          payload: shownCalls[0]?.options?.data,
        },
      } as MessageEvent);
      // Unrelated or malformed SW messages are safely ignored.
      messageListeners[0]?.({ data: { type: "other", payload: { kind: "approval" } } } as MessageEvent);
      messageListeners[0]?.({ data: { type: NOTICE_SW_CLICK_MESSAGE_TYPE, payload: { kind: "bogus" } } } as MessageEvent);

      assert(focusedCount === 1, "SW click message focuses the window");
      assert(
        clicks.length === 1 &&
          clicks[0]?.kind === "turn_finished" &&
          clicks[0]?.seatId === "seat-9" &&
          clicks[0]?.threadKey === "seat-9:child:c-1",
        "SW click message emits validated click payload",
      );
    } finally {
      unsub();
    }

    // Tauri mode never registers a Service Worker.
    let tauriRegistered = 0;
    const tauriReg = await ensureNotificationServiceWorker({
      isSecureContext: true,
      isTauri: true,
      serviceWorker: {
        register: async () => {
          tauriRegistered += 1;
          return { showNotification: async () => {} };
        },
      },
    });
    assert(tauriReg === null && tauriRegistered === 0, "Tauri mode skips Service Worker registration");

    // Failed registration is non-fatal (returns null from helper and SERVICE_UNAVAILABLE from delivery).
    const failedReg = await ensureNotificationServiceWorker({
      isSecureContext: true,
      serviceWorker: {
        getRegistration: async () => undefined,
        register: async () => {
          throw new Error("SW blocked");
        },
      },
    });
    assert(failedReg === null, "failed SW registration returns null non-fatally");
    passed += 1;
  }

  // 6. Waits for SW activation (`active !== null` / `sw.ready`) before calling `showNotification`.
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

    const events: string[] = [];
    let resolveReady!: (reg: BrowserServiceWorkerRegistrationLike) => void;
    const readyPromise = new Promise<BrowserServiceWorkerRegistrationLike>((resolve) => {
      resolveReady = resolve;
    });

    const installingReg: BrowserServiceWorkerRegistrationLike = {
      active: null,
      installing: {
        state: "installing",
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      showNotification: async () => {
        events.push("installing-showNotification-BAD");
      },
    };

    const activeReg: BrowserServiceWorkerRegistrationLike = {
      active: { state: "activated" },
      installing: null,
      showNotification: async (title) => {
        events.push(`active-showNotification:${title}`);
      },
    };

    const deliveryPromise = deliverBrowserNotification(
      { kind: "turn_finished", title: "Ready after activate", body: "Done" },
      {
        isSecureContext: true,
        Notification: ThrowingMobileNotification,
        document: { hidden: true, hasFocus: () => false },
        serviceWorker: {
          getRegistration: async () => undefined,
          register: async () => {
            events.push("registered-installing");
            return installingReg;
          },
          ready: readyPromise,
        },
      },
    );

    // Flush microtasks: `showNotification` must NOT have been called while `active === null`.
    await Promise.resolve();
    await Promise.resolve();
    assert(
      events.length === 1 && events[0] === "registered-installing",
      "does not call showNotification while registration.active is null",
    );

    // Once SW activates and `sw.ready` resolves with `active !== null`, `showNotification` fires.
    resolveReady(activeReg);
    const res = await deliveryPromise;
    assert(
      res.shown && events.join(",") === "registered-installing,active-showNotification:Ready after activate",
      "waits for active registration via sw.ready before calling showNotification",
    );

    // Also verifies `statechange` -> `"activated"` path when `sw.ready` is absent.
    const stateListeners: Array<() => void> = [];
    const worker = {
      state: "installing",
      addEventListener: (type: string, cb: () => void) => {
        if (type === "statechange") stateListeners.push(cb);
      },
      removeEventListener: () => {},
    };
    const stateReg: BrowserServiceWorkerRegistrationLike = {
      active: null,
      installing: worker,
      showNotification: async () => {},
    };
    const statePromise = ensureNotificationServiceWorker({
      isSecureContext: true,
      swActivationTimeoutMs: 500,
      serviceWorker: {
        getRegistration: async () => undefined,
        register: async () => stateReg,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    worker.state = "activated";
    stateReg.active = worker;
    for (const cb of stateListeners) cb();
    const resolvedStateReg = await statePromise;
    assert(resolvedStateReg === stateReg, "resolves once installing worker transitions to activated");
    passed += 1;
  }

  // 7. Cold-start click preservation: `acr-notice-ready` handshake and `#acr-notice=` URL hash fallback.
  {
    const clicks: DesktopNoticeClickedPayload[] = [];
    const unsub = onDesktopNoticeClicked((payload) => clicks.push(payload));
    try {
      // 7a. SW `acr-notice-ready` handshake replays pending cold-start click.
      const postedToController: unknown[] = [];
      const swListeners: Array<(event: MessageEvent) => void> = [];
      const coldPayload: DesktopNoticeClickedPayload = {
        kind: "approval",
        seatId: "seat-cold",
        approvalId: "apr-cold",
        threadKey: "seat-cold",
      };
      const coldSw: BrowserServiceWorkerContainerLike = {
        controller: {
          postMessage: (msg) => {
            postedToController.push(msg);
            if ((msg as { type?: string })?.type === NOTICE_SW_READY_MESSAGE_TYPE) {
              for (const fn of swListeners) {
                fn({ data: { type: NOTICE_SW_CLICK_MESSAGE_TYPE, payload: coldPayload } } as MessageEvent);
              }
            }
          },
        },
        addEventListener: (type, listener) => {
          if (type === "message") swListeners.push(listener);
        },
      };

      attachNotificationServiceWorkerListener({
        isSecureContext: true,
        serviceWorker: coldSw,
      });
      assert(
        postedToController.length === 1 &&
          (postedToController[0] as { type?: string }).type === NOTICE_SW_READY_MESSAGE_TYPE,
        "posts acr-notice-ready to SW controller on attach",
      );
      assert(
        clicks.length === 1 && clicks[0]?.approvalId === "apr-cold" && clicks[0]?.seatId === "seat-cold",
        "receives pending cold-start click target via acr-notice-ready handshake",
      );

      // 7b. Cold-start URL hash fallback (`#acr-notice=...`) delivers payload and clears the hash.
      let hashCleared = false;
      const hashPayload: DesktopNoticeClickedPayload = {
        kind: "turn_finished",
        threadKey: "pod:pod-core",
      };
      const hashSwPosted: unknown[] = [];
      attachNotificationServiceWorkerListener({
        isSecureContext: true,
        locationHash: `${NOTICE_HASH_PREFIX}${encodeURIComponent(JSON.stringify(hashPayload))}`,
        clearLocationHash: () => {
          hashCleared = true;
        },
        serviceWorker: {
          controller: {
            postMessage: (msg) => hashSwPosted.push(msg),
          },
          addEventListener: () => {},
        },
      });
      assert(hashCleared, "clears cold-start #acr-notice hash after consuming it");
      assert(
        clicks.length === 2 && clicks[1]?.threadKey === "pod:pod-core",
        "cold-start URL hash fallback delivers click target",
      );
      assert(
        hashSwPosted.length === 1 &&
          (hashSwPosted[0] as { clearOnly?: boolean }).clearOnly === true,
        "signals SW to clear pending click without duplicating hash delivery",
      );
    } finally {
      unsub();
    }
    passed += 1;
  }

  return { passed };
}

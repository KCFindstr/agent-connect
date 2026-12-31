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

const BG_DOC = { hidden: true, hasFocus: () => false };
const FG_DOC = { hidden: false, hasFocus: () => true };

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`noticeEvents.test: ${message}`);
}

async function expectDaemonError(fn: () => Promise<unknown>, code: string, message: string): Promise<void> {
  try {
    await fn();
  } catch (error) {
    assert(error instanceof DaemonClientError && error.code === code, message);
    return;
  }
  throw new Error(`noticeEvents.test: expected ${code} (${message})`);
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function makeNotificationMock(opts: {
  permission: NotificationPermission;
  throwsOnConstruct?: boolean;
}) {
  const created: Array<{ onclick: ((this: unknown, ev?: unknown) => unknown) | null; closed: boolean }> = [];
  let requestCalls = 0;
  class MockNotification implements BrowserNotificationInstanceLike {
    static permission: NotificationPermission = opts.permission;
    static async requestPermission(): Promise<NotificationPermission> {
      requestCalls += 1;
      return opts.permission;
    }
    onclick: ((this: unknown, ev?: unknown) => unknown) | null = null;
    closed = false;
    constructor() {
      if (opts.throwsOnConstruct) {
        throw new TypeError("Illegal constructor. Use ServiceWorkerRegistration.showNotification()");
      }
      created.push(this);
    }
    close(): void {
      this.closed = true;
    }
  }
  return {
    Notification: MockNotification as BrowserNotificationConstructorLike,
    created,
    get requestCalls() {
      return requestCalls;
    },
  };
}

export async function runNoticeEventsTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Availability detection & text sanitization.
  {
    const stub = {} as BrowserNotificationConstructorLike;
    assert(getBrowserNotificationAvailability({ isSecureContext: true, Notification: undefined }) === "unsupported", "missing API");
    assert(getBrowserNotificationAvailability({ isSecureContext: true, Notification: undefined, standalone: false }) === "needs_install", "iOS browser tab");
    assert(getBrowserNotificationAvailability({ isSecureContext: true, Notification: stub, standalone: true }) === "available", "iOS Home Screen web app");
    assert(getBrowserNotificationAvailability({ isSecureContext: false, Notification: stub }) === "insecure_context", "insecure HTTP");
    assert(getBrowserNotificationAvailability({ isSecureContext: true, Notification: stub }) === "available", "available secure context");
    assert(sanitizeNotificationText("\u202e\nHello\u0007World", 5) === "Hello", "strips control/bidi chars and clamps length");
    passed += 1;
  }

  // 2. Focus suppression, permission checks, and honest POLICY_DENIED errors.
  {
    const mock = makeNotificationMock({ permission: "default" });
    await expectDaemonError(
      () => deliverBrowserNotification({ kind: "turn_finished", title: "Test", body: "Body", force: true }, { isSecureContext: false, Notification: mock.Notification }),
      "POLICY_DENIED",
      "insecure HTTP context reports POLICY_DENIED",
    );

    const focusedRes = await deliverBrowserNotification(
      { kind: "turn_finished", title: "Done", body: "All set" },
      { isSecureContext: true, Notification: mock.Notification, document: FG_DOC },
    );
    assert(!focusedRes.shown && focusedRes.reason === "focused" && mock.requestCalls === 0, "focused window suppresses non-forced notice");

    const permRes = await deliverBrowserNotification(
      { kind: "turn_finished", title: "Done", body: "All set" },
      { isSecureContext: true, Notification: mock.Notification, document: BG_DOC },
    );
    assert(!permRes.shown && permRes.reason === "permission_default" && mock.requestCalls === 0, "default permission returns permission_default");

    await expectDaemonError(
      () => deliverBrowserNotification({ kind: "turn_finished", title: "Test", body: "Body", force: true }, { isSecureContext: true, Notification: mock.Notification, document: FG_DOC }),
      "POLICY_DENIED",
      "forced test prompts permission and reports denial",
    );
    assert(mock.requestCalls === 1 && mock.created.length === 0, "prompts once and constructs nothing when denied");
    passed += 1;
  }

  // 3. Direct `new Notification`, no artificial 6/min cap, and click-to-focus routing.
  {
    const mock = makeNotificationMock({ permission: "granted" });
    let focused = 0;
    const clicks: DesktopNoticeClickedPayload[] = [];
    const unsub = onDesktopNoticeClicked((payload) => clicks.push(payload));
    try {
      for (let i = 0; i < 10; i += 1) {
        const res = await deliverBrowserNotification(
          { kind: "approval", title: `Approval ${i}`, body: "Run", seatId: "seat-1", approvalId: `apr-${i}`, threadKey: "seat-1" },
          { isSecureContext: true, Notification: mock.Notification, document: BG_DOC, focusWindow: () => { focused += 1; } },
        );
        assert(res.shown, `notification #${i} should not be rate-limited`);
      }
      assert(mock.created.length === 10, "all 10 notifications delivered without 6/min cap");
      mock.created[9]?.onclick?.call(mock.created[9]);
      assert(focused === 1 && mock.created[9]?.closed === true, "click focuses window and closes notification");
      assert(clicks.length === 1 && clicks[0]?.kind === "approval" && clicks[0]?.seatId === "seat-1" && clicks[0]?.approvalId === "apr-9", "click emits routing payload");
    } finally {
      unsub();
    }
    passed += 1;
  }

  // 4. Goes through the SW first: iOS ignores `new Notification` without throwing. Honest SERVICE_UNAVAILABLE errors.
  {
    const mock = makeNotificationMock({ permission: "granted" });
    const swCalls: string[] = [];
    const send = (showNotification: (title: string) => Promise<void>) => deliverBrowserNotification(
      { kind: "question", title: "Need input", body: "Pick a branch" },
      { isSecureContext: true, Notification: mock.Notification, document: BG_DOC, serviceWorker: { getRegistration: async () => ({ showNotification }) } },
    );
    const res = await send(async (title) => { swCalls.push(title); });
    assert(res.shown && swCalls.join() === "Need input" && mock.created.length === 0, "uses the SW even when the constructor works");
    await expectDaemonError(() => send(async () => { throw new TypeError("refused"); }), "SERVICE_UNAVAILABLE", "reports the SW's own error");
    assert(mock.created.length === 0, "does not hide a refused SW notification behind the constructor");
    passed += 1;
  }
  {
    const { Notification } = makeNotificationMock({ permission: "granted", throwsOnConstruct: true });
    const swCalls: Array<{ title: string; options?: NotificationOptions }> = [];
    const res = await deliverBrowserNotification(
      { kind: "question", title: "Need input", body: "Pick a branch", seatId: "seat-2", approvalId: "q-1" },
      {
        isSecureContext: true,
        Notification,
        document: BG_DOC,
        serviceWorker: { getRegistration: async () => ({ showNotification: async (title, options) => { swCalls.push({ title, options }); } }) },
      },
    );
    assert(res.shown && swCalls.length === 1 && swCalls[0]?.title === "Need input", "shows through the SW where the constructor throws");

    await expectDaemonError(
      () => deliverBrowserNotification(
        { kind: "question", title: "Need input", body: "Pick a branch", force: true },
        { isSecureContext: true, Notification, serviceWorker: { getRegistration: async () => undefined } },
      ),
      "SERVICE_UNAVAILABLE",
      "reports SERVICE_UNAVAILABLE when constructor and SW both fail",
    );
    passed += 1;
  }

  // 5. Lazy `/sw-notices.js` registration, click message forwarding, Tauri skip, and non-fatal failure.
  {
    const { Notification } = makeNotificationMock({ permission: "granted", throwsOnConstruct: true });
    const registered: Array<{ scriptURL: string; scope?: string }> = [];
    const shown: Array<{ title: string; options?: NotificationOptions }> = [];
    const listeners: Array<(event: MessageEvent) => void> = [];
    let focused = 0;
    const mockSw: BrowserServiceWorkerContainerLike = {
      getRegistration: async () => undefined,
      register: async (scriptURL, options) => {
        registered.push({ scriptURL, scope: options?.scope });
        return { showNotification: async (title, opts) => { shown.push({ title, options: opts }); } };
      },
      addEventListener: (type, listener) => { if (type === "message") listeners.push(listener); },
    };

    const clicks: DesktopNoticeClickedPayload[] = [];
    const unsub = onDesktopNoticeClicked((payload) => clicks.push(payload));
    try {
      const env = { isSecureContext: true, Notification, document: BG_DOC, focusWindow: () => { focused += 1; }, serviceWorker: mockSw };
      const first = await deliverBrowserNotification({ kind: "turn_finished", title: "Ready", body: "Done", seatId: "seat-9", threadKey: "seat-9:child:c-1" }, env);
      const second = await deliverBrowserNotification({ kind: "approval", title: "Approve", body: "Run", seatId: "seat-9", approvalId: "apr-1" }, env);
      assert(first.shown && second.shown && shown.length === 2, "delivers both notifications via lazy SW");
      assert(registered.length === 1 && registered[0]?.scriptURL === NOTICE_SW_URL && registered[0]?.scope === "/", "registers /sw-notices.js once");
      assert(listeners.length === 1, "attaches one SW message listener");

      listeners[0]?.({ data: { type: NOTICE_SW_CLICK_MESSAGE_TYPE, payload: shown[0]?.options?.data } } as MessageEvent);
      listeners[0]?.({ data: { type: "other", payload: { kind: "approval" } } } as MessageEvent);
      listeners[0]?.({ data: { type: NOTICE_SW_CLICK_MESSAGE_TYPE, payload: { kind: "bogus" } } } as MessageEvent);
      assert(focused === 1 && clicks.length === 1 && clicks[0]?.seatId === "seat-9" && clicks[0]?.threadKey === "seat-9:child:c-1", "forwards valid SW click and ignores malformed ones");
    } finally {
      unsub();
    }

    let tauriRegistered = 0;
    assert(
      (await ensureNotificationServiceWorker({
        isSecureContext: true,
        isTauri: true,
        serviceWorker: { register: async () => { tauriRegistered += 1; return { showNotification: async () => {} }; } },
      })) === null && tauriRegistered === 0,
      "Tauri skips SW registration",
    );
    assert(
      (await ensureNotificationServiceWorker({
        isSecureContext: true,
        serviceWorker: { getRegistration: async () => undefined, register: async () => { throw new Error("SW blocked"); } },
      })) === null,
      "failed SW registration returns null non-fatally",
    );
    passed += 1;
  }

  // 6. Waits for SW activation (`sw.ready` and `statechange` fallback) before `showNotification`.
  {
    const { Notification } = makeNotificationMock({ permission: "granted", throwsOnConstruct: true });
    const events: string[] = [];
    let resolveReady!: (reg: BrowserServiceWorkerRegistrationLike) => void;
    const readyPromise = new Promise<BrowserServiceWorkerRegistrationLike>((resolve) => { resolveReady = resolve; });
    const installingReg: BrowserServiceWorkerRegistrationLike = {
      active: null,
      installing: { state: "installing", addEventListener: () => {}, removeEventListener: () => {} },
      showNotification: async () => { events.push("installing-BAD"); },
    };
    const activeReg: BrowserServiceWorkerRegistrationLike = {
      active: { state: "activated" },
      installing: null,
      showNotification: async (title) => { events.push(`active:${title}`); },
    };

    const delivery = deliverBrowserNotification(
      { kind: "turn_finished", title: "Ready after activate", body: "Done" },
      {
        isSecureContext: true,
        Notification,
        document: BG_DOC,
        serviceWorker: { getRegistration: async () => undefined, register: async () => { events.push("registered"); return installingReg; }, ready: readyPromise },
      },
    );
    await flushMicrotasks();
    assert(events.join(",") === "registered", "waits while registration.active is null");
    resolveReady(activeReg);
    assert((await delivery).shown && events.join(",") === "registered,active:Ready after activate", "shows notification once sw.ready activates");

    const stateListeners: Array<() => void> = [];
    const worker = { state: "installing", addEventListener: (t: string, cb: () => void) => { if (t === "statechange") stateListeners.push(cb); }, removeEventListener: () => {} };
    const stateReg: BrowserServiceWorkerRegistrationLike = { active: null, installing: worker, showNotification: async () => {} };
    const statePromise = ensureNotificationServiceWorker({
      isSecureContext: true,
      swActivationTimeoutMs: 500,
      serviceWorker: { getRegistration: async () => undefined, register: async () => stateReg },
    });
    await flushMicrotasks();
    worker.state = "activated";
    stateReg.active = worker;
    for (const cb of stateListeners) cb();
    assert((await statePromise) === stateReg, "resolves once installing worker transitions to activated");
    passed += 1;
  }

  // 7. Cold-start click preservation: `acr-notice-ready` handshake & `#acr-notice=` URL hash fallback.
  {
    const clicks: DesktopNoticeClickedPayload[] = [];
    const unsub = onDesktopNoticeClicked((payload) => clicks.push(payload));
    try {
      const posted: unknown[] = [];
      const swListeners: Array<(event: MessageEvent) => void> = [];
      const coldPayload: DesktopNoticeClickedPayload = { kind: "approval", seatId: "seat-cold", approvalId: "apr-cold", threadKey: "seat-cold" };
      attachNotificationServiceWorkerListener({
        isSecureContext: true,
        serviceWorker: {
          controller: {
            postMessage: (msg) => {
              posted.push(msg);
              if ((msg as { type?: string })?.type === NOTICE_SW_READY_MESSAGE_TYPE) {
                for (const fn of swListeners) fn({ data: { type: NOTICE_SW_CLICK_MESSAGE_TYPE, payload: coldPayload } } as MessageEvent);
              }
            },
          },
          addEventListener: (type, listener) => { if (type === "message") swListeners.push(listener); },
        },
      });
      assert(posted.length === 1 && (posted[0] as { type?: string }).type === NOTICE_SW_READY_MESSAGE_TYPE, "posts acr-notice-ready on attach");
      assert(clicks.length === 1 && clicks[0]?.approvalId === "apr-cold" && clicks[0]?.seatId === "seat-cold", "replays cold-start click via handshake");

      let hashCleared = false;
      const hashPosted: unknown[] = [];
      const hashPayload: DesktopNoticeClickedPayload = { kind: "turn_finished", threadKey: "pod:pod-core" };
      attachNotificationServiceWorkerListener({
        isSecureContext: true,
        locationHash: `${NOTICE_HASH_PREFIX}${encodeURIComponent(JSON.stringify(hashPayload))}`,
        clearLocationHash: () => { hashCleared = true; },
        serviceWorker: { controller: { postMessage: (msg) => hashPosted.push(msg) }, addEventListener: () => {} },
      });
      assert(hashCleared && clicks.length === 2 && clicks[1]?.threadKey === "pod:pod-core", "delivers and clears #acr-notice= URL hash");
      assert(hashPosted.length === 1 && (hashPosted[0] as { clearOnly?: boolean }).clearOnly === true, "clears SW pending click without duplicating hash delivery");
    } finally {
      unsub();
    }
    passed += 1;
  }

  return { passed };
}

/* Minimal Service Worker for Remote Companion mobile browser notifications and click routing. */
const NOTICE_CLICK_TYPE = "acr-notice-clicked";
const NOTICE_READY_TYPE = "acr-notice-ready";
const PENDING_CLICK_TTL_MS = 60_000;

let pendingClick = null;

function takePendingClick() {
  if (!pendingClick) return null;
  const { payload, at } = pendingClick;
  pendingClick = null;
  if (Date.now() - at > PENDING_CLICK_TTL_MS) return null;
  return payload;
}

function buildColdStartUrl(payload) {
  if (!payload) return "/";
  try {
    const encoded = encodeURIComponent(JSON.stringify(payload));
    if (encoded.length <= 2048) {
      return `/#acr-notice=${encoded}`;
    }
  } catch {
    // Fall back to plain root URL if payload cannot be serialized.
  }
  return "/";
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== NOTICE_READY_TYPE) return;
  const payload = takePendingClick();
  if (!payload || data.clearOnly) return;

  if (event.source && typeof event.source.postMessage === "function") {
    event.source.postMessage({ type: NOTICE_CLICK_TYPE, payload });
    return;
  }

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      const origin = self.location.origin;
      const target =
        windowClients.find((client) => client.focused && client.url.startsWith(origin)) ??
        windowClients.find((client) => client.url.startsWith(origin)) ??
        windowClients[0] ??
        null;
      if (target && typeof target.postMessage === "function") {
        target.postMessage({ type: NOTICE_CLICK_TYPE, payload });
      }
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const payload = event.notification.data ?? null;

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const origin = self.location.origin;
      const matching =
        windowClients.find((client) => client.focused && client.url.startsWith(origin)) ??
        windowClients.find((client) => client.url.startsWith(origin)) ??
        windowClients[0] ??
        null;

      if (matching) {
        let target = matching;
        if (typeof target.focus === "function") {
          try {
            target = (await target.focus()) ?? target;
          } catch {
            // Focus may fail on some mobile browsers; still forward the click payload.
          }
        }
        if (target && payload && typeof target.postMessage === "function") {
          target.postMessage({ type: NOTICE_CLICK_TYPE, payload });
        }
        return;
      }

      // Cold start: retain the target in memory for `acr-notice-ready` AND pass a URL hash fallback
      // in case the Service Worker terminates before the freshly opened window finishes mounting.
      if (payload) {
        pendingClick = { payload, at: Date.now() };
      }
      if (typeof self.clients.openWindow === "function") {
        try {
          await self.clients.openWindow(buildColdStartUrl(payload));
        } catch {
          // Non-fatal if browser refuses openWindow.
        }
      }
    })(),
  );
});

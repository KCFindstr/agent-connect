/* Minimal Service Worker for Remote Companion mobile browser notifications and click routing. */

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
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

      let target = matching;
      if (target) {
        if (typeof target.focus === "function") {
          try {
            target = (await target.focus()) ?? target;
          } catch {
            // Focus may fail on some mobile browsers; still forward the click payload.
          }
        }
      } else if (typeof self.clients.openWindow === "function") {
        try {
          target = await self.clients.openWindow("/");
        } catch {
          target = null;
        }
      }

      if (target && payload && typeof target.postMessage === "function") {
        target.postMessage({ type: "acr-notice-clicked", payload });
      }
    })(),
  );
});

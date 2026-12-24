/**
 * Campus presence lease (docs/design/guild-coin-economy.md, Outings): agents only go on outings while a
 * guildhouse window is open. A mounted, visible campus renews a 75 s daemon lease every 30 s.
 */
import { useEffect } from "react";

import { useGuildStore } from "./guildStore";
import { getClient } from "./guild/support";

export const CAMPUS_PRESENCE_RENEW_MS = 30_000;

function sendPresence(visible: boolean): void {
  try {
    void getClient().setCampusPresence(visible).catch(() => undefined);
  } catch {
    // Not connected yet: the next renewal (or reconnect) sends it.
  }
}

/** Mount once per campus view. Renews while the document is visible and drops the lease when hidden or unmounted. */
export function useCampusPresenceHeartbeat(enabled = true): void {
  const epoch = useGuildStore((state) => state.confirmedEpoch);
  useEffect(() => {
    if (!enabled || epoch === null || typeof document === "undefined") return;
    let timer: ReturnType<typeof setInterval> | null = null;
    let leased = false;
    const sync = (): void => {
      if (document.visibilityState === "visible") {
        sendPresence(true);
        leased = true;
        timer ??= setInterval(() => sendPresence(true), CAMPUS_PRESENCE_RENEW_MS);
        return;
      }
      if (timer !== null) clearInterval(timer);
      timer = null;
      if (leased) sendPresence(false);
      leased = false;
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      if (timer !== null) clearInterval(timer);
      if (leased) sendPresence(false);
    };
  }, [enabled, epoch]);
}

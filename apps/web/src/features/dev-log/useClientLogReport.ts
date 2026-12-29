/** Sends what this page noted to the developer log. An entry from a lost connection waits for the next one. */
import { MAX_CLIENT_LOG_ENTRIES } from "@acr/shared-types";
import { useEffect } from "react";

import { dropClientLog, pendingClientLog, subscribeClientLog } from "../../services/clientLog";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { guildSwitch } from "../../stores/settingSpecsStore";

/** Errors tend to come in groups. */
const REPORT_DELAY_MS = 1_500;

export function useDevModeOn(): boolean {
  return useGuildStore((state) => guildSwitch(state.settings, "dev.enabled", false));
}

export function useClientLogReport(): void {
  const on = useDevModeOn();
  const connected = useGuildStore((state) => state.confirmedEpoch !== null);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  useEffect(() => {
    if (!on || !connected) return undefined;
    let timer: number | null = null;
    let sending = false;
    const send = async (): Promise<void> => {
      timer = null;
      const batch = pendingClientLog().slice(0, MAX_CLIENT_LOG_ENTRIES);
      if (batch.length === 0 || sending) return;
      sending = true;
      try {
        await getClient().reportClientLog([...batch]);
        dropClientLog(batch);
      } catch {
        // Kept for the next connection.
      } finally {
        sending = false;
      }
    };
    const schedule = (): void => {
      timer ??= window.setTimeout(() => void send(), REPORT_DELAY_MS);
    };
    schedule();
    const unsubscribe = subscribeClientLog(schedule);
    return () => {
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [on, connected, sessionGen]);
}

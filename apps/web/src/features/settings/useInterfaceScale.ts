/** Hands the chosen size to the window on every connection and change. */
import { useEffect } from "react";

import { useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";

export function useInterfaceScale(): void {
  const supported = useGuildStore((state) => state.capabilities.interfaceScale);
  const percent = useUiStore((state) => state.interfaceScale);
  useEffect(() => {
    if (!supported) return;
    void getClient()
      .setInterfaceScale(percent)
      .catch(() => undefined);
  }, [supported, percent]);
}

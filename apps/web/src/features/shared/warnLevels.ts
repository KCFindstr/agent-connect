/** When gauges turn amber, then red. Both pairs are preferences of this device. */
import { useMemo } from "react";

import { useDevicePref } from "../../stores/devicePrefs";
import type { GaugeThresholds } from "../../ui";

const shares = ([warn = 0, danger = 0]: readonly number[]): GaugeThresholds => ({ warn: warn / 100, danger: danger / 100 });

/** For what is left of a limit: a low share is the bad one. */
export function useQuotaWarnLevels(): GaugeThresholds {
  const percents = useDevicePref("quota.warnPercents");
  return useMemo(() => shares(percents), [percents]);
}

/** For how full a context window is. */
export function useContextWarnLevels(): GaugeThresholds {
  const percents = useDevicePref("context.warnPercents");
  return useMemo(() => shares(percents), [percents]);
}

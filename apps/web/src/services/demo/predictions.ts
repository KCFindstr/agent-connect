/** Sample next-prompt suggestions, with the same defaults as the desktop drivers. */
import type { GuildSettings, HarnessKind, PromptPredictionCapability } from "@acr/shared-types";

const DEFAULTS: readonly { harness: HarnessKind; defaultEnabled: boolean; confirmUsage: boolean }[] = [
  { harness: "claude_code", defaultEnabled: true, confirmUsage: false },
  { harness: "codex", defaultEnabled: true, confirmUsage: false },
  { harness: "grok", defaultEnabled: true, confirmUsage: false },
  { harness: "acp", defaultEnabled: false, confirmUsage: true },
];

/** About as long as the fastest CLI takes after a turn. */
export const DEMO_PREDICTION_MS = 700;

export function demoPredictionCapabilities(settings: Pick<GuildSettings, "promptPredictions">): PromptPredictionCapability[] {
  return DEFAULTS.map((item) => ({ ...item, enabled: settings.promptPredictions?.[item.harness] ?? item.defaultEnabled }));
}

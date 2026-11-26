import type { SubagentInteractionTier } from "@acr/shared-types";

import type { JewelTone } from "../../ui";

/** Jewel tone per 3-tier subagent interaction capability (label keys: `inspector.tier.*`). */
export const TIER_TONE: Readonly<Record<SubagentInteractionTier, JewelTone>> = {
  direct_native_thread: "mint",
  steer_via_lead: "lavender",
  approval_and_cancel: "gold",
};

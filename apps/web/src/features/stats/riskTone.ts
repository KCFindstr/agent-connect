/** How risky an approval was, as a tone. */
import type { ApprovalRiskClass } from "@acr/shared-types";

import type { JewelTone } from "../../ui";

export const RISK_TONE: Readonly<Record<ApprovalRiskClass, JewelTone>> = { low: "mint", medium: "gold", high: "rose" };

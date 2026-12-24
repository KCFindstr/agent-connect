import type { TreatKind } from "@acr/shared-types";
import { treatPrice } from "@acr/shared-types";

import type { TranslationKey } from "../../i18n";
import type { AssetIconName } from "./assets";
import type { JewelTone } from "./tones";

export interface TreatVisual {
  icon: AssetIconName;
  tone: JewelTone;
  labelKey: TranslationKey;
  whenKey: TranslationKey;
}

/** The four treats, cheapest first. The treat is the tier. */
export const TREAT_VISUALS: Readonly<Record<TreatKind, TreatVisual>> = {
  headpat: { icon: "headpat", tone: "rose", labelKey: "treat.kind.headpat", whenKey: "treat.when.headpat" },
  honey_scone: { icon: "scone", tone: "gold", labelKey: "treat.kind.honey_scone", whenKey: "treat.when.honey_scone" },
  mana_parfait: { icon: "snack", tone: "lavender", labelKey: "treat.kind.mana_parfait", whenKey: "treat.when.mana_parfait" },
  mvp_trophy: { icon: "trophy", tone: "sky", labelKey: "treat.kind.mvp_trophy", whenKey: "treat.when.mvp_trophy" },
};

/** Coins missing before `treat` can be sent from `balance` (a headpat is free, so never short). */
export function treatShortfall(treat: TreatKind, balance: number): number {
  return Math.max(0, treatPrice(treat) - Math.max(0, balance));
}

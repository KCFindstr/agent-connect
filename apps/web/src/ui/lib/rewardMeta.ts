import type { SnackType } from "@acr/shared-types";

import type { TranslationKey } from "../../i18n";
import type { AssetIconName } from "./assets";
import type { JewelTone } from "./tones";

export interface RewardSnackVisual {
  icon: AssetIconName;
  tone: JewelTone;
  labelKey: TranslationKey;
}

export const REWARD_SNACK_VISUALS: Readonly<Record<SnackType, RewardSnackVisual>> = {
  guild_coin: { icon: "coin", tone: "gold", labelKey: "reward.snack.guild_coin" },
  mana_parfait: { icon: "snack", tone: "lavender", labelKey: "reward.snack.mana_parfait" },
  honey_scone: { icon: "scone", tone: "gold", labelKey: "reward.snack.honey_scone" },
  mvp_crown: { icon: "crown", tone: "rose", labelKey: "reward.snack.mvp_crown" },
};

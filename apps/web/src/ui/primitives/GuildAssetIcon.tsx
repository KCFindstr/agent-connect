import type { LucideIcon } from "lucide-react";
import { Coins, Cookie, Croissant, Crown, Hammer, HandHeart, ScrollText, Shield, Trophy } from "lucide-react";
import type { ReactElement } from "react";

import { useUiStore } from "../../stores/uiStore";
import type { AssetIconName } from "../lib/assets";
import { iconSrc } from "../lib/assets";
import { cx } from "../lib/cx";
import { useImageFallback } from "../lib/useImageFallback";

const FALLBACK_ICONS: Readonly<Record<AssetIconName, LucideIcon>> = {
  coin: Coins,
  snack: Cookie,
  scone: Croissant,
  trophy: Trophy,
  headpat: HandHeart,
  quest: ScrollText,
  shield: Shield,
  crown: Crown,
  build: Hammer,
};

export interface GuildAssetIconProps {
  name: AssetIconName;
  size?: number;
  /** Accessible label; omit for decorative icons. */
  alt?: string;
  className?: string;
}

/** Art-pack icon (`icon_<name>.webp`) with theme-aware Guild Crest and Lucide fallback. */
export function GuildAssetIcon({
  name,
  size = 24,
  alt,
  className,
}: GuildAssetIconProps): ReactElement {
  const guildTheme = useUiStore((state) => state.guildTheme);
  const src = name === "shield" ? iconSrc(name, guildTheme) : iconSrc(name);
  const { failed, onError } = useImageFallback(src);

  if (failed) {
    const Fallback = FALLBACK_ICONS[name];
    return (
      <Fallback
        size={size}
        strokeWidth={2.2}
        className={cx("flex-none text-gold-deep", className)}
        role={alt ? "img" : undefined}
        aria-label={alt}
        aria-hidden={alt ? undefined : true}
      />
    );
  }

  return (
    <img
      key={src}
      src={src}
      alt={alt ?? ""}
      width={size}
      height={size}
      draggable={false}
      decoding="async"
      onError={onError}
      className={cx("inline-block flex-none select-none object-contain", className)}
    />
  );
}

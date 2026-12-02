import type { LucideIcon } from "lucide-react";
import { Coins, Cookie, Croissant, Crown, Hammer, ScrollText, Shield } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useState } from "react";

import { useUiStore } from "../../stores/uiStore";
import type { AssetIconName } from "../lib/assets";
import { iconSrc } from "../lib/assets";
import { cx } from "../lib/cx";
import { useImageFallback } from "../lib/useImageFallback";

const FALLBACK_ICONS: Readonly<Record<AssetIconName, LucideIcon>> = {
  coin: Coins,
  snack: Cookie,
  scone: Croissant,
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

/** Art-pack icon (`icon_<name>.webp`) with theme-aware Guild Crest + pack-default and Lucide fallbacks. */
export function GuildAssetIcon({
  name,
  size = 24,
  alt,
  className,
}: GuildAssetIconProps): ReactElement {
  const guildTheme = useUiStore((state) => state.guildTheme);
  const primarySrc = name === "shield" ? iconSrc(name, guildTheme) : iconSrc(name);
  const defaultSrc = iconSrc(name);

  const [fallbackForPrimary, setFallbackForPrimary] = useState<string | null>(null);
  useEffect(() => {
    setFallbackForPrimary(null);
  }, [primarySrc]);

  const useDefaultFallback = primarySrc !== defaultSrc && fallbackForPrimary === primarySrc;
  const activeSrc = useDefaultFallback ? defaultSrc : primarySrc;
  const { failed, onError: onActiveError } = useImageFallback(activeSrc);

  const handleError = useCallback(() => {
    if (!useDefaultFallback && primarySrc !== defaultSrc) {
      setFallbackForPrimary(primarySrc);
      return;
    }
    onActiveError();
  }, [useDefaultFallback, primarySrc, defaultSrc, onActiveError]);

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
      key={activeSrc}
      src={activeSrc}
      alt={alt ?? ""}
      width={size}
      height={size}
      draggable={false}
      decoding="async"
      onError={handleError}
      className={cx("inline-block flex-none select-none object-contain", className)}
    />
  );
}

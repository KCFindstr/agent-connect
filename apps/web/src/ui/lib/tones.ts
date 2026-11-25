/** Anime cel jewel accents shared by ribbons, gauges, tabs, toggles, and bursts. */
export type JewelTone = "gold" | "sky" | "rose" | "mint" | "lavender";

/** Jewel tones plus the oak-wood and parchment-neutral scopes. */
export type ToneName = JewelTone | "wood" | "neutral";

/** CSS scope class defined in `styles/tones.css`. */
export function toneClass(tone: ToneName): `pcr-tone-${ToneName}` {
  return `pcr-tone-${tone}`;
}

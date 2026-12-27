import type { DerivedAnimationState, HarnessKind, SeatRole } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { familyAccentColor, portraitSrc, resolvePortraitFamily } from "../lib/assets";
import { cssVars } from "../lib/cssVars";
import { cx } from "../lib/cx";
import { monogramOf } from "../lib/monogram";
import { toneClass } from "../lib/tones";
import { useImageFallback } from "../lib/useImageFallback";
import { CliLogo } from "./CliLogo";
import { GuildAssetIcon } from "./GuildAssetIcon";

export type PortraitShape = "circle" | "hex";
export type PortraitSize = "xs" | "sm" | "md" | "lg" | "xl";

const SIZE_PX: Readonly<Record<PortraitSize, number>> = {
  xs: 40,
  sm: 56,
  md: 80,
  lg: 112,
  xl: 152,
};

export interface CharacterPortraitFrameProps {
  as?: "div" | "span";
  /** `canonicalModelFamily` or model slug, resolved onto the art-pack portrait. */
  family: string;
  /** Seat display name (accessible label + fallback monogram). */
  name: string;
  seatRole?: SeatRole;
  /** Shows the logo of the CLI this agent runs on (no badge for BYOK). */
  harness?: HarnessKind | null;
  animationState?: DerivedAnimationState | null;
  shape?: PortraitShape;
  size?: PortraitSize | number;
  /** Render the ornate multi-layer PCR medallion frame (default true). Set false for compact inline/list avatars. */
  framed?: boolean;
  /** Tiny crown on lead seats (default on). */
  showCrown?: boolean;
  /** Live remaining quota ratio (1 = 100% remaining, 0 = exhausted) for a circular frame. A null ratio shows the dim track. */
  utilization?: { ratio: number | null; label: string };
  /** Unread message count for this seat/subagent; takes priority over the sleep bubble when > 0. */
  unreadCount?: number;
  className?: string;
}

/**
 * PCR portrait medallion: gold filigree ring for leads, silver-sky ring for workers,
 * live state halo, CLI logo badge, and a stylized fallback if the art fails.
 */
export function CharacterPortraitFrame({
  as: Element = "div",
  family,
  name,
  seatRole = "worker",
  harness,
  animationState,
  shape = "circle",
  size = "md",
  framed = true,
  showCrown = true,
  utilization,
  unreadCount = 0,
  className,
}: CharacterPortraitFrameProps): ReactElement {
  const { t } = useI18n();
  const portraitFamily = resolvePortraitFamily(family);
  const src = portraitFamily ? portraitSrc(portraitFamily) : null;
  const { failed, onError } = useImageFallback(src);
  const px = typeof size === "number" ? size : SIZE_PX[size];
  const isLead = seatRole === "lead";
  const label = animationState
    ? t("seat.portraitLabel", { name, state: t(`campus.state.${animationState}`) })
    : name;
  const usage = framed && shape === "circle" ? utilization : undefined;
  const reported = usage?.ratio;
  const hasRatio = reported != null && Number.isFinite(reported);
  const ratio = hasRatio ? Math.max(0, Math.min(1, reported)) : 0;

  return (
    <Element
      role="img"
      aria-label={usage ? label + " · " + usage.label : label}
      data-state={animationState ?? undefined}
      data-portrait-family={portraitFamily ?? undefined}
      className={cx(
        "pcr-portrait",
        `pcr-portrait--${shape}`,
        !isLead && "pcr-portrait--worker",
        !framed && "pcr-portrait--plain",
        className,
      )}
      style={cssVars({
        "--pf-size": `${px}px`,
        "--pf-ring": `${Math.max(3, Math.round(px * 0.06))}px`,
        "--pf-accent": familyAccentColor(portraitFamily),
        ...(usage ? { "--pf-usage-fill": String(ratio * 100) + "%" } : {}),
      })}
    >
      {framed || animationState ? <span className="pcr-portrait-halo" /> : null}
      {framed ? (
        <>
          <span className="pcr-portrait-layer pcr-portrait-edge" />
          <span
            className="pcr-portrait-layer pcr-portrait-ring"
            data-usage={usage ? (!hasRatio ? "cool" : ratio <= 0.1 ? "alert" : ratio <= 0.3 ? "warm" : "cool") : undefined}
          />
          <span className="pcr-portrait-layer pcr-portrait-bevel" />
        </>
      ) : null}
      <span className="pcr-portrait-layer pcr-portrait-well">
        {src && !failed ? (
          <img
            src={src}
            alt=""
            draggable={false}
            decoding="async"
            onError={onError}
            className="pcr-portrait-img"
          />
        ) : (
          <span className="pcr-portrait-fallback">{monogramOf(name)}</span>
        )}
      </span>
      {isLead && showCrown ? (
        <GuildAssetIcon name="crown" size={Math.round(px * 0.36)} className="pcr-portrait-crown" />
      ) : null}
      {harness && harness !== "byok" ? (
        <span className={cx("pcr-portrait-cli", toneClass(isLead ? "gold" : "sky"))}>
          <CliLogo harness={harness} />
        </span>
      ) : null}
      {animationState === "awaiting_approval" ? (
        <span className="pcr-portrait-bubble pcr-portrait-bubble--alert">!</span>
      ) : unreadCount > 0 ? (
        <span className="pcr-portrait-bubble pcr-portrait-bubble--unread" aria-hidden="true">
          {unreadCount > 9 ? "9+" : unreadCount}
        </span>
      ) : animationState === "idle_sleeping" ? (
        <span className="pcr-portrait-bubble pcr-portrait-bubble--sleep">z</span>
      ) : null}
    </Element>
  );
}

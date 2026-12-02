import type { ApprovalMode, CollaborationMode, ProjectPod } from "@acr/shared-types";
import type { HTMLAttributes, ReactElement, ReactNode } from "react";

import { useI18n } from "../../i18n";
import { cx } from "../lib/cx";
import type { ModeVisual } from "../lib/modeMeta";
import { APPROVAL_MODE_VISUALS, COLLABORATION_MODE_VISUALS } from "../lib/modeMeta";
import { monogramOf } from "../lib/monogram";
import type { ShapeKind } from "../lib/shapes";
import { parseShapeGlyph } from "../lib/shapes";
import type { ToneName } from "../lib/tones";
import { toneClass } from "../lib/tones";
import { CountBubble } from "./CountBubble";
import { ShapeGlyph } from "./ShapeGlyph";

export type BadgeVariant = "soft" | "solid" | "outline";
export type BadgeSize = "sm" | "md" | "lg";

const GLYPH_SIZE: Readonly<Record<BadgeSize, number>> = { sm: 11, md: 13, lg: 16 };

export interface GuildBadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: ToneName;
  variant?: BadgeVariant;
  size?: BadgeSize;
  /** Leading geometric glyph so meaning never relies on colour alone. */
  shape?: ShapeKind;
  icon?: ReactNode;
  count?: number | null;
}

/** Crisp game tag / pill. */
export function GuildBadge({
  tone = "gold",
  variant = "soft",
  size = "md",
  shape,
  icon,
  count,
  className,
  children,
  ...rest
}: GuildBadgeProps): ReactElement {
  return (
    <span
      className={cx(
        "pcr-badge",
        `pcr-badge--${variant}`,
        size !== "md" && `pcr-badge--${size}`,
        toneClass(tone),
        variant === "solid" && tone !== "gold" && "pcr-text-outline",
        className,
      )}
      {...rest}
    >
      {shape ? <ShapeGlyph shape={shape} size={GLYPH_SIZE[size]} /> : null}
      {icon ? (
        <span className="inline-flex items-center justify-center" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      {children != null && children !== false ? <span className="pcr-badge-label">{children}</span> : null}
      {count != null && count > 0 ? <CountBubble count={count} /> : null}
    </span>
  );
}

/** Amber shield crest with a rose "!", the unmistakable `full_control` warning mark. */
function WarningCrest({ size }: { size: number }): ReactElement {
  return (
    <svg
      className="pcr-crest"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M12 1.5L21 4.8V11.4C21 16.7 17.1 20.4 12 22.6C6.9 20.4 3 16.7 3 11.4V4.8Z"
        strokeWidth="1.8"
        strokeLinejoin="round"
        style={{ fill: "var(--color-amber-hi)", stroke: "var(--color-rose-deep)" }}
      />
      <path
        d="M12 6.5V13.2"
        strokeWidth="3"
        strokeLinecap="round"
        style={{ stroke: "var(--color-rose-deep)" }}
      />
      <circle cx="12" cy="17" r="1.7" style={{ fill: "var(--color-rose-deep)" }} />
    </svg>
  );
}

interface ModeChipProps {
  size?: BadgeSize;
  className?: string;
}

function ModeChip({
  visual,
  size = "md",
  className,
  children,
}: ModeChipProps & { visual: ModeVisual; children?: ReactNode }): ReactElement {
  const { t } = useI18n();
  return (
    <GuildBadge
      tone={visual.tone}
      size={size}
      shape={visual.shape}
      title={t(visual.descriptionKey)}
      className={className}
    >
      {children}
      {t(visual.labelKey)}
    </GuildBadge>
  );
}

export interface ApprovalModeChipProps extends ModeChipProps {
  mode: ApprovalMode;
}

/** Approval mode chip: distinct colour + shape + label; `full_control` carries a hazard crest. */
export function ApprovalModeChip({ mode, size = "md", className }: ApprovalModeChipProps): ReactElement {
  const { t } = useI18n();
  const isFullControl = mode === "full_control";
  return (
    <ModeChip
      visual={APPROVAL_MODE_VISUALS[mode]}
      size={size}
      className={cx(isFullControl && "pcr-chip-hazard", className)}
    >
      {isFullControl ? (
        <>
          <WarningCrest size={GLYPH_SIZE[size] + 3} />
          <span className="sr-only">{t("approvalMode.full_control.warning")}</span>
        </>
      ) : null}
    </ModeChip>
  );
}

export interface CollaborationModeChipProps extends ModeChipProps {
  mode: CollaborationMode;
}

export function CollaborationModeChip({
  mode,
  size = "md",
  className,
}: CollaborationModeChipProps): ReactElement {
  return <ModeChip visual={COLLABORATION_MODE_VISUALS[mode]} size={size} className={className} />;
}

export interface PodShapeGlyphProps {
  pod: Pick<ProjectPod, "name" | "accentColor" | "shapeGlyph">;
  size?: number;
  /** Render the pod name beside the glyph (otherwise it becomes the accessible label). */
  showName?: boolean;
  className?: string;
}

/** Project Pod identity: accent-filled shape + monogram, accessible without colour. */
export function PodShapeGlyph({
  pod,
  size = 22,
  showName = false,
  className,
}: PodShapeGlyphProps): ReactElement {
  return (
    <span className={cx("inline-flex max-w-full min-w-0 items-center gap-1.5", className)}>
      <ShapeGlyph
        shape={parseShapeGlyph(pod.shapeGlyph) ?? "circle"}
        size={size}
        fill={pod.accentColor}
        monogram={monogramOf(pod.name)}
        title={showName ? undefined : pod.name}
      />
      {showName ? <span className="pcr-pod-name pcr-display truncate text-[13px] leading-[1.2]">{pod.name}</span> : null}
    </span>
  );
}

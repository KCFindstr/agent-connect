import type { ReactElement, ReactNode } from "react";
import { useId } from "react";

import { cx } from "../lib/cx";
import type { JewelTone } from "../lib/tones";
import { toneClass } from "../lib/tones";

const NON_SCALING = "non-scaling-stroke";

function RibbonTail({ side }: { side: "start" | "end" }): ReactElement {
  return (
    <svg
      className={`pcr-ribbon-tail pcr-ribbon-tail--${side}`}
      viewBox="0 0 32 40"
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M0 0H32V40H0L10 20Z"
        strokeWidth="1.5"
        strokeLinejoin="round"
        vectorEffect={NON_SCALING}
        style={{ fill: "var(--tone-deep)", stroke: "var(--tone-outline)" }}
      />
      <rect x="21" y="0" width="11" height="40" style={{ fill: "rgb(74 53 40 / 0.25)" }} />
    </svg>
  );
}

export interface GuildRibbonHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  /** Icon rendered inside a gold medallion on the left of the banner. */
  emblem?: ReactNode;
  tone?: JewelTone;
  /** Right-aligned action slot (buttons, close). */
  actions?: ReactNode;
  titleId?: string;
  headingLevel?: 1 | 2 | 3 | 4;
  align?: "start" | "center";
  className?: string;
}

/** Curved anime banner ribbon with swallowtail ends. */
export function GuildRibbonHeader({
  title,
  subtitle,
  emblem,
  tone = "gold",
  actions,
  titleId,
  headingLevel = 2,
  align = "start",
  className,
}: GuildRibbonHeaderProps): ReactElement {
  const gradientId = `pcr-ribbon-${useId().replace(/[^\w-]/g, "")}`;
  const Heading = `h${headingLevel}` as const;

  return (
    <div
      className={cx(
        "pcr-ribbon",
        toneClass(tone),
        align === "center" && "pcr-ribbon--center",
        className,
      )}
    >
      <RibbonTail side="start" />
      <RibbonTail side="end" />
      <svg
        className="pcr-ribbon-band"
        viewBox="0 0 100 40"
        preserveAspectRatio="none"
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" style={{ stopColor: "var(--tone-hi)" }} />
            <stop offset="0.55" style={{ stopColor: "var(--tone)" }} />
            <stop offset="1" style={{ stopColor: "var(--tone-deep)" }} />
          </linearGradient>
        </defs>
        <path
          d="M0 5Q50 -1 100 5V35Q50 29 0 35Z"
          fill={`url(#${gradientId})`}
          strokeWidth="1.5"
          strokeLinejoin="round"
          vectorEffect={NON_SCALING}
          style={{ stroke: "var(--tone-outline)" }}
        />
        <path
          d="M1.5 8.6Q50 2.6 98.5 8.6"
          fill="none"
          strokeWidth="1.5"
          vectorEffect={NON_SCALING}
          style={{ stroke: "rgb(255 255 255 / 0.6)" }}
        />
      </svg>

      {emblem ? (
        <span className="pcr-ribbon-emblem" aria-hidden="true">
          {emblem}
        </span>
      ) : null}
      <div className="min-w-0 flex-1">
        <Heading id={titleId} className="pcr-ribbon-title pcr-text-outline truncate">
          {title}
        </Heading>
        {subtitle ? <p className="pcr-ribbon-subtitle truncate">{subtitle}</p> : null}
      </div>
      {actions ? <div className="pcr-ribbon-actions">{actions}</div> : null}
    </div>
  );
}

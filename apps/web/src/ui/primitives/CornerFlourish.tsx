import type { ReactElement } from "react";

export type FlourishCorner = "tl" | "tr" | "bl" | "br";

const ALL_CORNERS: readonly FlourishCorner[] = ["tl", "tr", "bl", "br"];

/** One gold filigree corner: a jewel diamond on the corner with scrolls along both edges. */
function CornerFlourish({ corner }: { corner: FlourishCorner }): ReactElement {
  return (
    <svg
      className={`pcr-corner pcr-corner--${corner}`}
      viewBox="0 0 40 40"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M12 6.5C19 6.5 22 3.5 29 5.2C33.5 6.3 34.6 10.6 31 11.6C28.2 12.4 27 9.6 29.2 8.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
      <path
        d="M6.5 12C6.5 19 3.5 22 5.2 29C6.3 33.5 10.6 34.6 11.6 31C12.4 28.2 9.6 27 8.6 29.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
      <path
        d="M7 0.8L13.2 7L7 13.2L0.8 7Z"
        stroke="currentColor"
        strokeWidth="1.3"
        style={{ fill: "var(--color-gold-hi)" }}
      />
      <circle cx="7" cy="7" r="1.7" style={{ fill: "var(--color-parchment-elevated)" }} />
    </svg>
  );
}

export interface CornerFlourishesProps {
  corners?: readonly FlourishCorner[];
}

/** Ornate corner set for panels, modals, and drawers (parent must be positioned). */
export function CornerFlourishes({ corners = ALL_CORNERS }: CornerFlourishesProps): ReactElement {
  return (
    <>
      {corners.map((corner) => (
        <CornerFlourish key={corner} corner={corner} />
      ))}
    </>
  );
}

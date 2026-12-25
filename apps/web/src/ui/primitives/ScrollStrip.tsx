import type { ComponentPropsWithoutRef, MouseEvent, ReactElement } from "react";
import { useRef } from "react";

import { cx } from "../lib/cx";
import { useWheelScrollX } from "../lib/useWheelScrollX";

export type ScrollStripProps = ComponentPropsWithoutRef<"div">;

/**
 * One row of controls that scrolls sideways instead of wrapping: by touch, with the mouse wheel, or by
 * moving the focus. Pressing a half-hidden control brings it, and the edge of the next one, into view.
 * It has no padding of its own, so leave some for focus rings: the row cuts off what sticks out.
 */
export function ScrollStrip({ className, onClick, ...rest }: ScrollStripProps): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  useWheelScrollX(ref);
  const handleClick = (event: MouseEvent<HTMLDivElement>): void => {
    [...event.currentTarget.children].find((item) => item.contains(event.target as Node))?.scrollIntoView({ block: "nearest", inline: "nearest" });
    onClick?.(event);
  };
  return (
    <div
      ref={ref}
      onClick={handleClick}
      className={cx("pcr-no-scrollbar flex min-w-0 scroll-px-6 overflow-x-auto overflow-y-hidden overscroll-x-contain", className)}
      {...rest}
    />
  );
}

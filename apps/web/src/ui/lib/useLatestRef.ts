import type { RefObject } from "react";
import { useLayoutEffect, useRef } from "react";

/** Ref that always holds the latest value — lets stable listeners call fresh callbacks. */
export function useLatestRef<T>(value: T): Readonly<RefObject<T>> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}

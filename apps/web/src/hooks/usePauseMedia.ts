import { type RefObject, useLayoutEffect } from "react";

/** A portal has its own DOM root, so both viewers and modal hosts pause their own players. */
export function usePauseMedia(ref: RefObject<HTMLElement | null>, mounted = true): void {
  useLayoutEffect(() => {
    if (!mounted) return;
    const root = ref.current;
    return () => root?.querySelectorAll<HTMLMediaElement>("audio,video").forEach((player) => {
      if (!player.paused) player.pause();
    });
  }, [mounted, ref]);
}

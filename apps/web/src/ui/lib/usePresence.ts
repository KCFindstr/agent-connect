import { useEffect, useState } from "react";

export interface PresenceState {
  /** Render the element (open, or still playing its exit animation). */
  mounted: boolean;
  /** Value for a `data-state` attribute driving enter/exit keyframes. */
  state: "open" | "closing";
}

/** Keeps an overlay mounted for `exitMs` after `open` flips false so its exit animation can play. */
export function usePresence(open: boolean, exitMs: number): PresenceState {
  const [lingering, setLingering] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);

  if (wasOpen !== open) {
    setWasOpen(open);
    setLingering(!open && exitMs > 0);
  }

  useEffect(() => {
    if (!lingering) return undefined;
    const timer = window.setTimeout(() => setLingering(false), exitMs);
    return () => window.clearTimeout(timer);
  }, [lingering, exitMs]);

  return { mounted: open || lingering, state: open ? "open" : "closing" };
}

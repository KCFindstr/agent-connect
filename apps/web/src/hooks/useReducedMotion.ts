import { useSyncExternalStore } from "react";

const MEDIA_QUERY = "(prefers-reduced-motion: reduce)";

/**
 * Mirrors the CSS guard in `styles/motion.css`:
 * `<html data-reduce-motion="true|false">` wins; otherwise the OS preference applies.
 */
export function prefersReducedMotion(): boolean {
  const override = document.documentElement.dataset.reduceMotion;
  if (override === "true") return true;
  if (override === "false") return false;
  return window.matchMedia(MEDIA_QUERY).matches;
}

function subscribe(listener: () => void): () => void {
  const media = window.matchMedia(MEDIA_QUERY);
  media.addEventListener("change", listener);
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-reduce-motion"],
  });
  return () => {
    media.removeEventListener("change", listener);
    observer.disconnect();
  };
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, prefersReducedMotion, () => true);
}

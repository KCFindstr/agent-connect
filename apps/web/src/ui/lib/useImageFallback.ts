import { useCallback, useState } from "react";

export interface ImageFallbackState {
  /** True when there is no source or the current source failed to load. */
  failed: boolean;
  onError: () => void;
}

/** Tracks load failure per `src`; a new `src` automatically gets a fresh attempt. */
export function useImageFallback(src: string | null): ImageFallbackState {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const onError = useCallback(() => setFailedSrc(src), [src]);
  return { failed: src === null || failedSrc === src, onError };
}

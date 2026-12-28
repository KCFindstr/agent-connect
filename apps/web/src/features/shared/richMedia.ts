/**
 * Small shared helpers for rich chat output: viewport gating (`useInView`), base64 decoding for
 * workspace file payloads, and short stable content keys for inline HTML snippets.
 */
import type { RefCallback } from "react";
import { useCallback, useEffect, useState } from "react";

import { useViewResource } from "../../ui/lib/RetainedView";
/** Margin around the viewport inside which embeds and images start loading. */
export const RICH_VIEWPORT_MARGIN = "200px";

export interface InViewOptions {
  /** Observe only while enabled; disabling reports `false` at once. */
  enabled?: boolean;
  rootMargin?: string;
}

/**
 * Tracks whether the attached element is within `rootMargin` of the viewport. Environments without
 * `IntersectionObserver` report visible so content still renders.
 */
export function useInView<T extends Element>({ enabled = true, rootMargin = RICH_VIEWPORT_MARGIN }: InViewOptions = {}): [RefCallback<T>, boolean] {
  const [node, setNode] = useState<T | null>(null);
  const [inView, setInView] = useState(false);
  const ref = useCallback<RefCallback<T>>((next) => setNode(next), []);

  useEffect(() => {
    if (!enabled || !node) {
      setInView(false);
      return undefined;
    }
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (last) setInView(last.isIntersecting);
      },
      { rootMargin },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, node, rootMargin]);

  return [ref, enabled && inView];
}

/** Decodes standard base64 into bytes, or `null` when the payload is malformed. */
export function base64ToBytes(base64: string): Uint8Array | null {
  try {
    const binary = atob(base64.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/**
 * `blob:` URL for a base64 payload, created only while `base64` is set and revoked whenever the
 * payload changes or the caller unmounts.
 */
export function useBase64ObjectUrl(base64: string | null, mimeType: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useViewResource(() => {
    if (base64 === null) {
      setUrl(null);
      return undefined;
    }
    const bytes = base64ToBytes(base64);
    if (!bytes) {
      setUrl(null);
      return undefined;
    }
    const next = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mimeType }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [base64, mimeType]);
  return url;
}

/**
 * `blob:` URL for text content such as an SVG document, created only while `text` is set and
 * revoked whenever it changes or the caller unmounts. An SVG shown through `<img>` never runs scripts.
 */
export function useTextObjectUrl(text: string | null, mimeType: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useViewResource(() => {
    if (text === null) {
      setUrl(null);
      return undefined;
    }
    const next = URL.createObjectURL(new Blob([text], { type: mimeType }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [text, mimeType]);
  return url;
}

/** True for MIME types an `<img>` element can show. */
export function isImageMime(mimeType: string): boolean {
  return (mimeType.split(";")[0]?.trim().toLowerCase() ?? "").startsWith("image/");
}

/** 32-bit FNV-1a content key (hex), for de-duplicating pins of the same inline snippet. */
export function contentKey(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(16).padStart(8, "0")}${text.length.toString(16)}`;
}

/** Lower-cased extension of a relative path (`src/a.test.ts` -> `ts`), or `""`. */
export function pathExtension(relPath: string): string {
  const base = relPath.slice(relPath.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Final path segment (`docs/a.md` -> `a.md`). */
export function pathBasename(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf("/") + 1) || relPath;
}

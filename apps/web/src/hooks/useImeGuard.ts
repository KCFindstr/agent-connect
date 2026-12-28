import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef } from "react";

export type KeyboardLikeEvent = KeyboardEvent | ReactKeyboardEvent<Element>;

/** `keyCode` reported by Chromium/WebKit while an IME is processing a keystroke. */
const IME_PROCESS_KEY_CODE = 229;

/**
 * After `compositionend`, keystrokes stay "composing" for this long. WebKit and some Windows IMEs
 * (Microsoft Pinyin, Sogou) deliver the commit Enter keydown, and the implicit form submission it
 * triggers, after `compositionend`, sometimes in a later task than a zero-delay timer covers.
 */
export const IME_COMMIT_WINDOW_MS = 50;

/**
 * True when a keystroke belongs to an in-flight CJK IME composition and must not
 * trigger submit / hotkeys (e.g. Enter confirming a Pinyin candidate).
 *
 * Checks, in order: the standard `isComposing` flag, the legacy 229 keyCode
 * (Safari, Microsoft Pinyin, Sogou), and an optional explicit composition ref.
 */
export function isImeComposing(
  event: KeyboardLikeEvent,
  composingRef?: Readonly<RefObject<boolean>>,
): boolean {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  return (
    native.isComposing ||
    native.keyCode === IME_PROCESS_KEY_CODE ||
    composingRef?.current === true
  );
}

export interface CompositionHandlers {
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
}

export interface ImeGuard {
  /** Explicit composition flag, spread `compositionHandlers` onto the input (or its `<form>`). */
  composingRef: Readonly<RefObject<boolean>>;
  compositionHandlers: CompositionHandlers;
  isComposing: (event: KeyboardLikeEvent) => boolean;
  /**
   * Wrap a `<form onSubmit>`: always prevents the native navigation and drops submissions that land
   * during a composition or its commit window (native Enter-submit bypasses keydown guards).
   * Spread `compositionHandlers` onto the `<form>` so composition events from any field bubble in.
   */
  guardSubmit: (submit: () => void) => (event: FormEvent<HTMLFormElement>) => void;
}

/**
 * Reusable IME composition guard for composers, search fields, and forms.
 *
 * WebKit fires `compositionend` *before* the keydown that commits the candidate, so the explicit
 * flag is held through the same macrotask AND a brief `IME_COMMIT_WINDOW_MS` commit window.
 */
export function useImeGuard(): ImeGuard {
  const composingRef = useRef(false);
  const releaseTimerRef = useRef<number | null>(null);

  const clearReleaseTimer = useCallback((): void => {
    if (releaseTimerRef.current !== null) {
      window.clearTimeout(releaseTimerRef.current);
      releaseTimerRef.current = null;
    }
  }, []);

  // Hiding a retained tab also ends the composition: its timer is gone and no `compositionend` may follow.
  useEffect(
    () => () => {
      clearReleaseTimer();
      composingRef.current = false;
    },
    [clearReleaseTimer],
  );

  const onCompositionStart = useCallback((): void => {
    clearReleaseTimer();
    composingRef.current = true;
  }, [clearReleaseTimer]);

  const onCompositionEnd = useCallback((): void => {
    clearReleaseTimer();
    releaseTimerRef.current = window.setTimeout(() => {
      composingRef.current = false;
      releaseTimerRef.current = null;
    }, IME_COMMIT_WINDOW_MS);
  }, [clearReleaseTimer]);

  const isComposing = useCallback(
    (event: KeyboardLikeEvent): boolean => isImeComposing(event, composingRef),
    [],
  );

  const guardSubmit = useCallback(
    (submit: () => void) =>
      (event: FormEvent<HTMLFormElement>): void => {
        event.preventDefault();
        if (composingRef.current) return;
        submit();
      },
    [],
  );

  return useMemo(
    () => ({
      composingRef,
      compositionHandlers: { onCompositionStart, onCompositionEnd },
      isComposing,
      guardSubmit,
    }),
    [onCompositionStart, onCompositionEnd, isComposing, guardSubmit],
  );
}

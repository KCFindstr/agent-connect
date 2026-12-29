import { useCallback, useEffect, useRef, useState } from "react";

import { useLatestRef } from "../../ui";

/** What is typed in a field, until the stored value changes. */
export function useDraft(stored: string): [string, (next: string) => void] {
  const [draft, setDraft] = useState(stored);
  useEffect(() => setDraft(stored), [stored]);
  return [draft, setDraft];
}

const QUIET_MS = 350;

/** Shows every step at once and saves the last one after a short pause, or when the control goes away. */
export function useSettled<T>(stored: T, save: (value: T) => void): [T, (next: T) => void] {
  const [draft, setDraft] = useState<{ value: T } | null>(null);
  const waiting = useRef<{ value: T } | null>(null);
  const saveRef = useLatestRef(save);
  const settle = useCallback((): void => {
    const last = waiting.current;
    waiting.current = null;
    if (last) saveRef.current(last.value);
  }, [saveRef]);
  useEffect(() => {
    if (draft === null) return undefined;
    const timer = window.setTimeout(() => {
      settle();
      setDraft(null);
    }, QUIET_MS);
    return () => window.clearTimeout(timer);
  }, [draft, settle]);
  useEffect(() => settle, [settle]);
  const change = useCallback((value: T): void => {
    waiting.current = { value };
    setDraft({ value });
  }, []);
  return [draft === null ? stored : draft.value, change];
}

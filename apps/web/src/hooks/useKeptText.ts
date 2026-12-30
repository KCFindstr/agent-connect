import { useCallback, useSyncExternalStore } from "react";

const texts = new Map<string, string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readKeptText(key: string): string | undefined {
  return texts.get(key);
}

/** Forgets the text once it equals `stored`, so nothing is left behind after it is sent or given up. */
export function keepText(key: string, text: string, stored = ""): void {
  if (text === stored ? !texts.delete(key) : texts.get(key) === text) return;
  if (text !== stored) texts.set(key, text);
  for (const listener of listeners) listener();
}

/** What is typed in a field that can leave the screen before it is sent. Kept in memory until the app closes. */
export function useKeptText(key: string, stored = ""): [string, (text: string) => void] {
  const read = (): string => readKeptText(key) ?? stored;
  const text = useSyncExternalStore(subscribe, read, read);
  const change = useCallback((next: string) => keepText(key, next, stored), [key, stored]);
  return [text, change];
}

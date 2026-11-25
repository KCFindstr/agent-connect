import { useEffect, useId } from "react";
import { create } from "zustand";

import { isImeComposing } from "./useImeGuard";

/**
 * Keyboard ownership scopes. `canvas` is the implicit base scope; any other
 * scope on top of the stack owns the keyboard, so Build Mode / camera / global
 * hotkeys stay silent while a composer, modal, drawer, or terminal is active.
 */
export type FocusScope = "canvas" | "composer" | "modal" | "drawer" | "terminal";

export interface FocusScopeEntry {
  readonly id: string;
  readonly scope: FocusScope;
}

interface FocusScopeStoreState {
  stack: readonly FocusScopeEntry[];
  pushScope: (entry: FocusScopeEntry) => void;
  removeScope: (id: string) => void;
}

export const useFocusScopeStore = create<FocusScopeStoreState>()((set) => ({
  stack: [],
  pushScope: (entry) =>
    set((state) => ({
      stack: [...state.stack.filter((existing) => existing.id !== entry.id), entry],
    })),
  removeScope: (id) =>
    set((state) => ({ stack: state.stack.filter((existing) => existing.id !== id) })),
}));

function topEntry(stack: readonly FocusScopeEntry[]): FocusScopeEntry | undefined {
  return stack.at(-1);
}

/** The scope that currently owns the keyboard (`canvas` when nothing is registered). */
export function getActiveFocusScope(): FocusScope {
  return topEntry(useFocusScopeStore.getState().stack)?.scope ?? "canvas";
}

export function useActiveFocusScope(): FocusScope {
  return useFocusScopeStore((state) => topEntry(state.stack)?.scope ?? "canvas");
}

/** True when `scopeId` is the topmost registered scope (e.g. only the top overlay handles Escape). */
export function isFocusScopeTopmost(scopeId: string): boolean {
  return topEntry(useFocusScopeStore.getState().stack)?.id === scopeId;
}

/**
 * True when `scopeId` is the topmost entry *among the given scope kinds*. Inner scopes of other kinds
 * (a focused composer or terminal inside a modal) do not displace the containing modal (P1-05).
 */
export function isTopmostScopeOfKind(scopeId: string, kinds: readonly FocusScope[]): boolean {
  const { stack } = useFocusScopeStore.getState();
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const entry = stack[index];
    if (entry && kinds.includes(entry.scope)) return entry.id === scopeId;
  }
  return false;
}

export interface RegisteredFocusScope {
  scopeId: string;
  isTopmost: boolean;
}

/**
 * Push `scope` onto the focus stack while `active` is true; pops automatically
 * on deactivate/unmount. Nested scopes stack in activation order.
 */
export function useRegisterFocusScope(scope: FocusScope, active: boolean): RegisteredFocusScope {
  const scopeId = useId();
  const { pushScope, removeScope } = useFocusScopeStore.getState();

  useEffect(() => {
    if (!active) return undefined;
    pushScope({ id: scopeId, scope });
    return () => removeScope(scopeId);
  }, [active, scope, scopeId, pushScope, removeScope]);

  const isTopmost = useFocusScopeStore((state) => topEntry(state.stack)?.id === scopeId);
  return { scopeId, isTopmost };
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/** True for elements that consume typed characters (text inputs, textareas, contenteditable). */
export function isEditableElement(element: Element | null): boolean {
  if (!element) return false;
  if (element instanceof HTMLInputElement) return !NON_TEXT_INPUT_TYPES.has(element.type);
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  return element.getAttribute("role") === "textbox";
}

/**
 * Gate for canvas-level hotkeys (Build Mode, camera, global shortcuts).
 * Blocks when a non-canvas scope is active, when focus sits in an editable
 * element, or while an IME composition is in progress.
 */
export function isCanvasHotkeyAllowed(event?: KeyboardEvent | null): boolean {
  if (getActiveFocusScope() !== "canvas") return false;
  if (event && isImeComposing(event)) return false;
  const target = event?.target instanceof Element ? event.target : document.activeElement;
  return !isEditableElement(target);
}

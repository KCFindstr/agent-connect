import type { SeatRole } from "@acr/shared-types";
import { create } from "zustand";

import { durationFactor, getDevicePref } from "../../stores/devicePrefs";

export type ToastTone = "info" | "success" | "warning" | "danger";

export interface ToastAvatar {
  family: string;
  name: string;
  seatRole?: SeatRole;
}

export interface ToastInput {
  tone?: ToastTone;
  /** Defaults to a localized tone title ("Notice", "Success!", …). */
  title?: string;
  message?: string;
  /** Auto-dismiss delay; `null` keeps the toast until dismissed. */
  durationMs?: number | null;
  /** Coalesce into an existing visible toast with the same key instead of stacking duplicates. */
  replaceKey?: string;
  /** Optional click handler invoked when the user clicks the toast body (also dismisses the toast). */
  onClick?: () => void;
  /** Short hint shown alongside clickable toasts (e.g. "Open chat"). */
  actionLabel?: string;
  /** Optional character portrait rendered in place of the generic tone icon. */
  avatar?: ToastAvatar | null;
}

export interface ToastItem {
  id: string;
  tone: ToastTone;
  title: string | null;
  message: string | null;
  durationMs: number | null;
  replaceKey: string | null;
  onClick: (() => void) | null;
  actionLabel: string | null;
  avatar: ToastAvatar | null;
}

const DEFAULT_DURATION_MS: Readonly<Record<ToastTone, number>> = {
  info: 4500,
  success: 4000,
  warning: 6500,
  danger: 9000,
};

const MAX_VISIBLE_TOASTS = 5;

/** Shown time after the settings: stretched or shortened, and errors can wait to be closed. */
export function toastDurationMs(tone: ToastTone, requested: number | null | undefined): number | null {
  if (tone === "danger" && getDevicePref("toast.keepErrors")) return null;
  const base = requested === undefined ? DEFAULT_DURATION_MS[tone] : requested;
  return base === null ? null : Math.round(base * durationFactor(getDevicePref("toast.duration")));
}

interface ToastStoreState {
  toasts: readonly ToastItem[];
  pushToast: (input: ToastInput) => string;
  dismissToast: (id: string) => void;
  dismissToastByKey: (replaceKey: string) => void;
  clearToasts: () => void;
}

let toastSequence = 0;

export const useToastStore = create<ToastStoreState>()((set) => ({
  toasts: [],
  pushToast: (input) => {
    toastSequence += 1;
    const tone = input.tone ?? "info";
    const toast: ToastItem = {
      id: `toast-${toastSequence}`,
      tone,
      title: input.title ?? null,
      message: input.message ?? null,
      durationMs: toastDurationMs(tone, input.durationMs),
      replaceKey: input.replaceKey ?? null,
      onClick: input.onClick ?? null,
      actionLabel: input.actionLabel ?? null,
      avatar: input.avatar ?? null,
    };
    set((state) => {
      const base =
        toast.replaceKey === null
          ? state.toasts
          : state.toasts.filter((existing) => existing.replaceKey !== toast.replaceKey);
      return { toasts: [...base, toast].slice(-MAX_VISIBLE_TOASTS) };
    });
    return toast.id;
  },
  dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),
  dismissToastByKey: (replaceKey) =>
    set((state) => {
      if (!state.toasts.some((toast) => toast.replaceKey === replaceKey)) return state;
      return { toasts: state.toasts.filter((toast) => toast.replaceKey !== replaceKey) };
    }),
  clearToasts: () => set({ toasts: [] }),
}));

/** Fire-and-forget toast from anywhere (stores, IPC handlers, components). */
export function pushToast(input: ToastInput): string {
  return useToastStore.getState().pushToast(input);
}

/** Dismiss any visible toast matching `replaceKey` (e.g. once the user opens that chat thread). */
export function dismissToastByKey(replaceKey: string): void {
  useToastStore.getState().dismissToastByKey(replaceKey);
}

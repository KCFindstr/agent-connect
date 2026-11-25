import { create } from "zustand";

export type ToastTone = "info" | "success" | "warning" | "danger";

export interface ToastInput {
  tone?: ToastTone;
  /** Defaults to a localized tone title ("Notice", "Success!", …). */
  title?: string;
  message?: string;
  /** Auto-dismiss delay; `null` keeps the toast until dismissed. */
  durationMs?: number | null;
}

export interface ToastItem {
  id: string;
  tone: ToastTone;
  title: string | null;
  message: string | null;
  durationMs: number | null;
}

const DEFAULT_DURATION_MS: Readonly<Record<ToastTone, number>> = {
  info: 4500,
  success: 4000,
  warning: 6500,
  danger: 9000,
};

const MAX_VISIBLE_TOASTS = 5;

interface ToastStoreState {
  toasts: readonly ToastItem[];
  pushToast: (input: ToastInput) => string;
  dismissToast: (id: string) => void;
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
      durationMs: input.durationMs === undefined ? DEFAULT_DURATION_MS[tone] : input.durationMs,
    };
    set((state) => ({ toasts: [...state.toasts, toast].slice(-MAX_VISIBLE_TOASTS) }));
    return toast.id;
  },
  dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),
  clearToasts: () => set({ toasts: [] }),
}));

/** Fire-and-forget toast from anywhere (stores, IPC handlers, components). */
export function pushToast(input: ToastInput): string {
  return useToastStore.getState().pushToast(input);
}

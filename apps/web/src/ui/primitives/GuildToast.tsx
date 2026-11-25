import type { LucideIcon } from "lucide-react";
import { CircleCheck, Info, OctagonAlert, TriangleAlert } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { cx } from "../lib/cx";
import type { JewelTone } from "../lib/tones";
import { toneClass } from "../lib/tones";
import { GuildCloseButton } from "./GuildCloseButton";
import type { ToastItem, ToastTone } from "./toastStore";
import { useToastStore } from "./toastStore";

const TOAST_TONE: Readonly<Record<ToastTone, JewelTone>> = {
  info: "sky",
  success: "mint",
  warning: "gold",
  danger: "rose",
};

const TOAST_ICON: Readonly<Record<ToastTone, LucideIcon>> = {
  info: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  danger: OctagonAlert,
};

export interface GuildToastCardProps {
  toast: ToastItem;
}

/** One PCR ribbon toast card; its timer bar pauses on hover/focus and dismisses on completion. */
export function GuildToastCard({ toast }: GuildToastCardProps): ReactElement {
  const { t } = useI18n();
  const dismissToast = useToastStore((state) => state.dismissToast);
  const Icon = TOAST_ICON[toast.tone];
  const dismiss = (): void => dismissToast(toast.id);

  return (
    <div
      role={toast.tone === "danger" ? "alert" : undefined}
      className={cx("pcr-toast", toneClass(TOAST_TONE[toast.tone]))}
    >
      <span className="pcr-toast-jewel" aria-hidden="true">
        <Icon size={18} strokeWidth={2.6} />
      </span>
      <div className="min-w-0 flex-1 pt-0.5">
        <p className="pcr-display text-[14px] leading-tight text-ink">
          {toast.title ?? t(`toast.${toast.tone}`)}
        </p>
        {toast.message ? (
          <p className="mt-0.5 text-[13px] leading-snug text-ink-soft">{toast.message}</p>
        ) : null}
      </div>
      <GuildCloseButton size="xs" label={t("common.dismiss")} onClick={dismiss} />
      {toast.durationMs !== null ? (
        <span
          className="pcr-toast-timer pcr-motion-essential"
          style={{ animationDuration: `${toast.durationMs}ms` }}
          onAnimationEnd={dismiss}
          aria-hidden="true"
        />
      ) : null}
    </div>
  );
}

/** Fixed toast stack (top-right on desktop, top-centre on phones). Mount once near the app root. */
export function GuildToastStack(): ReactElement {
  const { t } = useI18n();
  const toasts = useToastStore((state) => state.toasts);
  return (
    <section
      aria-label={t("toast.region")}
      aria-live="polite"
      className="pointer-events-none fixed top-3 left-1/2 z-[60] flex w-[min(380px,calc(100vw_-_1.5rem))] -translate-x-1/2 flex-col gap-2 sm:right-4 sm:left-auto sm:translate-x-0"
    >
      {toasts.map((toast) => (
        <GuildToastCard key={toast.id} toast={toast} />
      ))}
    </section>
  );
}

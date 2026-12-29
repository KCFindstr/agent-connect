/** One setting: a line with its name and control, or a tile for something that is only on or off. */
import type { LucideIcon } from "lucide-react";
import { RotateCcw } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

import { useI18n } from "../../i18n";
import { GuildButton, GuildToggle, cx } from "../../ui";

export interface SettingRowProps {
  /** The control's id, so a click on the name reaches it. */
  htmlFor?: string;
  label: ReactNode;
  hint?: ReactNode;
  /** Quiet text before the control, shown while the row is in use, such as the allowed range. */
  aside?: ReactNode;
  /** When a change takes effect, if not at once. */
  note?: string | null;
  /** The control goes below the name and takes the whole width. */
  wide?: boolean;
  disabled?: boolean;
  /** Why it cannot be changed here. */
  disabledReason?: string;
  resetLabel?: string;
  /** Offered while the setting differs from its default. */
  onReset?: (() => void) | null;
  children: ReactNode;
}

function Note({ children }: { children: ReactNode }): ReactElement {
  return <span className="pcr-setting-note">{children}</span>;
}

export function SettingRow({ htmlFor, label, hint, aside, note, wide = false, disabled = false, disabledReason, resetLabel, onReset, children }: SettingRowProps): ReactElement {
  const { t } = useI18n();
  const reset =
    onReset && !disabled ? (
      <GuildButton size="xs" variant="ghost" iconOnly aria-label={resetLabel ?? t("setting.reset")} title={resetLabel ?? t("setting.reset")} onClick={onReset}>
        <RotateCcw />
      </GuildButton>
    ) : null;
  const name = "text-[13px] font-bold leading-snug text-ink";
  return (
    <div
      title={disabled ? disabledReason : undefined}
      className={cx("group/row flex min-h-11 min-w-0 gap-x-3 gap-y-1.5 border-t border-gold/20 py-1.5 first:border-t-0 [.pcr-tiles+&]:border-t-0", wide ? "flex-col justify-center pb-2.5" : "flex-wrap items-center")}
    >
      <div className={cx("flex min-w-0 items-center gap-2", !wide && "flex-1 basis-44")}>
        <div className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            {htmlFor === undefined ? <span className={name}>{label}</span> : <label htmlFor={htmlFor} className={name}>{label}</label>}
            {note ? <Note>{note}</Note> : null}
          </span>
          {hint ? <div className="text-[12px] leading-snug text-ink-muted">{hint}</div> : null}
        </div>
        {wide ? reset : null}
      </div>
      {aside ? (
        <span className="hidden max-w-[45%] flex-none text-end text-[11.5px] leading-snug text-ink-muted opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 sm:block">{aside}</span>
      ) : null}
      <div className={cx("flex min-w-0 max-w-full items-center gap-1.5", wide ? "w-full" : "flex-none justify-end")}>
        {wide ? <div className="min-w-0 flex-1">{children}</div> : <>{reset}{children}</>}
      </div>
    </div>
  );
}

export interface SwitchTileProps {
  id: string;
  icon?: LucideIcon;
  label: ReactNode;
  hint?: ReactNode;
  note?: string | null;
  checked: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onChange: (on: boolean) => void;
}

/** Lit while it is on. A click anywhere on it counts. */
export function SwitchTile({ id, icon: Icon, label, hint, note, checked, disabled = false, disabledReason, onChange }: SwitchTileProps): ReactElement {
  return (
    <div className="pcr-tile" data-on={checked || undefined} data-disabled={disabled || undefined} title={disabled ? disabledReason : undefined}>
      {Icon === undefined ? null : (
        <span aria-hidden="true" className="pcr-tile-icon">
          <Icon size={16} strokeWidth={2.2} />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <label htmlFor={id} className="pcr-tile-name">{label}</label>
        {hint ? <span className="block text-[11.5px] leading-snug text-ink-muted">{hint}</span> : null}
        {note ? <Note>{note}</Note> : null}
      </span>
      <GuildToggle id={id} size="sm" tone="sky" checked={checked} disabled={disabled} onChange={onChange} />
    </div>
  );
}

/** Vellum settings card: heading, optional description + header actions, and the section body. */
import type { ReactElement, ReactNode } from "react";

import { GuildPanel, cx } from "../../ui";

export interface SettingsSectionProps {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  /** The body is a list of `SettingRow`s, which bring their own spacing and lines. */
  rows?: boolean;
  /** Only the heading shows. */
  folded?: boolean;
}

export function SettingsSection({ title, description, icon, actions, children, className, rows = false, folded = false }: SettingsSectionProps): ReactElement {
  return (
    <GuildPanel
      variant="vellum"
      padding={folded ? "none" : "sm"}
      flourishes={false}
      title={title}
      headerIcon={icon}
      headerActions={actions}
      headingLevel={3}
      className={cx(folded && "pcr-panel--folded", className)}
      bodyClassName={cx("flex flex-col", folded ? "hidden" : rows ? "!py-1" : "gap-3")}
    >
      {description ? <p className="text-[12.5px] leading-snug text-ink-soft">{description}</p> : null}
      {children}
    </GuildPanel>
  );
}

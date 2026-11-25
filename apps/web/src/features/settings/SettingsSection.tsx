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
}

export function SettingsSection({ title, description, icon, actions, children, className }: SettingsSectionProps): ReactElement {
  return (
    <GuildPanel
      variant="vellum"
      padding="sm"
      flourishes={false}
      title={title}
      headerIcon={icon}
      headerActions={actions}
      headingLevel={3}
      className={className}
      bodyClassName={cx("flex flex-col gap-3")}
    >
      {description ? <p className="text-[12.5px] leading-snug text-ink-soft">{description}</p> : null}
      {children}
    </GuildPanel>
  );
}

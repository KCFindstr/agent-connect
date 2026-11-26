/** One Project Showcase card: a sunlit oak header over a single crisp vellum frame (no inner filigree). */
import type { ReactElement, ReactNode } from "react";

import { GuildPanel } from "../../ui";

export interface ShowcaseSectionProps {
  title: ReactNode;
  icon: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}

export function ShowcaseSection({ title, icon, description, actions, children }: ShowcaseSectionProps): ReactElement {
  return (
    <GuildPanel
      variant="vellum"
      padding="sm"
      flourishes={false}
      innerBorder={false}
      title={title}
      headerIcon={icon}
      headerActions={actions}
      headingLevel={3}
      bodyClassName="flex flex-col gap-3"
    >
      {description !== undefined ? <p className="text-[12px] leading-snug text-ink-muted">{description}</p> : null}
      {children}
    </GuildPanel>
  );
}

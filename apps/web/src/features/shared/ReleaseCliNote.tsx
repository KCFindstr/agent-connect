/** Says that an action first closes the CLIs these agents keep open, or that it has to wait for the ones at work. */
import type { SeatInstance } from "@acr/shared-types";
import { Unplug } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";

export function ReleaseCliNote({ idle, busy }: { idle: readonly SeatInstance[]; busy: readonly SeatInstance[] }): ReactElement | null {
  const { t, locale } = useI18n();
  const seats = busy.length > 0 ? busy : idle;
  if (seats.length === 0) return null;
  const names = new Intl.ListFormat(locale).format(seats.map(({ displayName }) => displayName));
  return (
    <p role="note" className="flex min-w-0 items-start gap-1.5 text-[12px] leading-snug text-ink-soft">
      <Unplug size={13} aria-hidden="true" className="mt-0.5 flex-none text-amber-deep" />
      <span className="min-w-0">{t(busy.length > 0 ? "cli.release.wait" : "cli.release.first", { names })}</span>
    </p>
  );
}

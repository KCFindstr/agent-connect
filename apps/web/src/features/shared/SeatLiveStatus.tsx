/** One line saying what a seat's running turn is doing now ("Reading 3 files, running 2 commands"). */
import type { ProjectId, SeatId } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { podThreadKey, seatThreadKey } from "../../services/threadKeys";
import { useChatThread } from "../../stores";
import { cx } from "../../ui";
import { LiveElapsed, LiveLabel } from "./WorkViews";
import { liveStatus, liveStatusText } from "./workSummary";

export function SeatLiveStatus({ seatId, projectId, className }: { seatId: SeatId; projectId: ProjectId; className?: string }): ReactElement | null {
  const { t } = useI18n();
  const own = useChatThread(seatThreadKey(seatId));
  const pod = useChatThread(podThreadKey(projectId));
  // Project Talk turns stream into the pod thread; take this seat's entries from there too.
  const status = useMemo(
    () => liveStatus(own) ?? liveStatus(pod.filter((entry) => !("seatId" in entry) || entry.seatId === seatId)),
    [own, pod, seatId],
  );
  if (!status) return null;
  return (
    <p role="status" className={cx("flex min-w-0 items-center gap-1.5 text-[12px] leading-snug font-bold text-ink-soft", className)}>
      <span aria-hidden="true" className="size-1.5 flex-none animate-pulse rounded-full bg-mint-deep" />
      <LiveLabel live>{liveStatusText(status, t)}</LiveLabel>
      <LiveElapsed since={status.since} />
    </p>
  );
}

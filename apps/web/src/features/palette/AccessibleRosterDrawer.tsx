/**
 * Keyboard- and screen-reader-first roster: every Project Pod (shape glyph + collaboration mode),
 * its seats with live state text, and nested subagents. ↑/↓ jump between rows' primary actions.
 */
import type { ProjectPod, SeatId } from "@agc/shared-types";
import { ListTree } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { findRuntime, liveSeats, useGuildStore, useUiStore } from "../../stores";
import { CollaborationModeChip, GuildBadge, GuildButton, GuildDrawer, PodShapeGlyph } from "../../ui";
import { RosterSeatRow } from "./RosterSeatRow";

export interface AccessibleRosterDrawerProps {
  onFocusSeat: (seatId: SeatId) => void;
}

function moveRowFocus(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const targets = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-roster-focus]"));
  if (targets.length === 0) return;
  event.preventDefault();
  const current = targets.findIndex((target) => target.contains(document.activeElement));
  const step = event.key === "ArrowDown" ? 1 : -1;
  const next = current < 0 ? (step > 0 ? 0 : targets.length - 1) : (current + step + targets.length) % targets.length;
  targets[next]?.focus();
}

export function AccessibleRosterDrawer({ onFocusSeat }: AccessibleRosterDrawerProps): ReactElement {
  const { t } = useI18n();
  const open = useUiStore((state) => state.rosterOpen);
  const setRosterOpen = useUiStore((state) => state.setRosterOpen);
  const openProjectTalk = useUiStore((state) => state.openProjectTalk);
  const focusSeat = (seatId: SeatId): void => {
    setRosterOpen(false);
    onFocusSeat(seatId);
  };
  const snapshot = useGuildStore((state) => state.snapshot);
  const seats = useMemo(() => liveSeats(snapshot), [snapshot]);
  const pods = useMemo<ProjectPod[]>(
    () => [...(snapshot?.projects ?? [])].sort((a, b) => Number(a.orphanedAt !== null) - Number(b.orphanedAt !== null) || a.name.localeCompare(b.name)),
    [snapshot],
  );

  return (
    <GuildDrawer
      open={open}
      onClose={() => setRosterOpen(false)}
      title={t("hud.roster")}
      subtitle={t("roster.subtitle", { pods: pods.length, seats: seats.length })}
      icon={<ListTree size={20} />}
      defaultWidth={460}
      bodyClassName="flex flex-col gap-4"
    >
      <div onKeyDown={moveRowFocus} className="flex flex-col gap-4">
        <p className="text-[12px] text-ink-muted">{t("roster.hint")}</p>
        {pods.length === 0 ? <p className="text-[13px] text-ink-muted">{t("campus.noPods")}</p> : null}
        {pods.map((pod) => {
          const podSeats = seats.filter((seat) => seat.projectId === pod.id).sort((a, b) => Number(b.seatRole === "lead") - Number(a.seatRole === "lead"));
          const headingId = `roster-pod-${pod.id}`;
          return (
            <section key={pod.id} aria-labelledby={headingId} className="flex flex-col gap-2">
              <header className="flex flex-wrap items-center gap-2">
                <h3 id={headingId} className="min-w-0 flex-1">
                  <PodShapeGlyph pod={pod} size={22} showName />
                </h3>
                <CollaborationModeChip mode={pod.collaborationMode} size="sm" />
                {pod.orphanedAt ? <GuildBadge size="sm" tone="neutral">{t("cmdk.pod.stored")}</GuildBadge> : null}
                {pod.orphanedAt ? null : (
                  <GuildButton
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setRosterOpen(false);
                      openProjectTalk(pod.id);
                    }}
                  >
                    {t("roster.projectTalk")}
                  </GuildButton>
                )}
              </header>
              {podSeats.length === 0 ? (
                <p className="ps-1 text-[12px] text-ink-muted">{t("campus.emptyPod")}</p>
              ) : (
                <ul aria-label={t("roster.seatsOf", { name: pod.name })} className="flex flex-col gap-2">
                  {podSeats.map((seat) => (
                    <RosterSeatRow key={seat.seatId} seat={seat} runtime={findRuntime(snapshot, seat.seatId)} onFocusSeat={focusSeat} />
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    </GuildDrawer>
  );
}

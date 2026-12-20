import type { ProjectPod, SeatId, SeatInstance } from "@acr/shared-types";
import { MAX_ACTIVE_AGENTS_PER_PROJECT } from "@acr/shared-types";
import { RotateCcw } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { seatThreadKey } from "../../services";
import { useGuildStore } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, GuildButton, seatVisualFamily } from "../../ui";
import { IsolatedLabel } from "../shared/bidiSafe";
import { useSeatModelLabel } from "./SeatModelButton";

interface RetiredCardProps {
  seat: SeatInstance;
  blocked: string | null;
  busy: boolean;
  disabled: boolean;
  onRestore: () => void;
}

function RetiredCard({ seat, blocked, busy, disabled, onRestore }: RetiredCardProps): ReactElement {
  const { t } = useI18n();
  const modelLabel = useSeatModelLabel(seat);
  const snippet = useGuildStore((state) => {
    const entries = state.chatByThread[seatThreadKey(seat.seatId)];
    if (!entries) return null;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry?.kind === "message" && !entry.rewoundAt && entry.author !== "system" && entry.text.trim()) {
        return entry.text.trim().slice(0, 120);
      }
    }
    return null;
  });
  return (
    <li className="flex min-w-0 items-center gap-2.5 rounded-2xl border-2 border-dashed border-gold/50 bg-vellum/40 px-2.5 py-1.5">
      <CharacterPortraitFrame family={seatVisualFamily(seat)} name={seat.displayName} seatRole={seat.seatRole} roleMonogram={seat.roleMonogram} size={36} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="pcr-display truncate text-[13.5px] text-ink">
          <IsolatedLabel text={seat.displayName} />
        </span>
        <span className="truncate text-[11.5px] text-ink-soft">{t(`seat.role.${seat.seatRole}`)} · {modelLabel}</span>
        {snippet ? <bdi className="truncate text-xs text-ink-muted" title={snippet}>{snippet}</bdi> : null}
      </span>
      {blocked !== null ? (
        <GuildBadge size="sm" tone="rose" title={blocked}>{t("agents.add.full")}</GuildBadge>
      ) : (
        <GuildButton
          size="xs"
          variant="sky"
          leadingIcon={<RotateCcw />}
          loading={busy}
          disabled={disabled}
          aria-label={t("agents.restore.submitFor", { name: seat.displayName })}
          onClick={onRestore}
        >
          {t("agents.restore.submit")}
        </GuildButton>
      )}
    </li>
  );
}

export interface RestoreRetiredPanelProps {
  pod: ProjectPod;
  retired: readonly SeatInstance[];
  projectFull: boolean;
  restoringSeatId: SeatId | null;
  disabled: boolean;
  onRestore: (seat: SeatInstance) => void;
}

export function RestoreRetiredPanel({
  pod,
  retired,
  projectFull,
  restoringSeatId,
  disabled,
  onRestore,
}: RestoreRetiredPanelProps): ReactElement {
  const { t } = useI18n();
  const fullLabel = t("agents.add.fullProject", { pod: pod.name, count: MAX_ACTIVE_AGENTS_PER_PROJECT });
  return (
    <>
      {projectFull ? (
        <p role="note" className="rounded-xl border-2 border-dashed border-rose/60 bg-rose/8 px-3 py-2 text-[12.5px] font-bold leading-snug text-rose-deep">
          {fullLabel}
        </p>
      ) : null}
      <ul aria-label={t("agents.add.mode.restore")} className="grid min-w-0 gap-2 sm:grid-cols-2">
        {retired.map((seat) => (
          <RetiredCard
            key={seat.seatId}
            seat={seat}
            blocked={projectFull ? fullLabel : null}
            busy={restoringSeatId === seat.seatId}
            disabled={disabled}
            onRestore={() => onRestore(seat)}
          />
        ))}
      </ul>
    </>
  );
}

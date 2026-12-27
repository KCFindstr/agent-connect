/**
 * Who this phone chat is with: portrait, name and live state, always in view above the messages. The whole
 * name is the conversation picker, a native `<select>` laid over it, so a tap opens the phone's own list.
 * What is left of the agent's account limits and the way to its profile sit beside it.
 */
import type { SeatInstance, SubagentSummary } from "@acr/shared-types";
import { ChevronsUpDown, IdCard } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { projectCoordinator, useGuildStore, usePod, useRuntime, useSeat, useSubagent, useUiStore } from "../../stores";
import type { GuildSelectOption } from "../../ui";
import { CharacterPortraitFrame, GuildButton, PodShapeGlyph, cx, seatVisualFamily } from "../../ui";
import { quotaValueToneClass, useSeatQuota } from "../shared/AgentHoverCard";
import { IsolatedLabel } from "../shared/bidiSafe";
import { SEAT_LIVE_STATE_DOT, SEAT_LIVE_STATE_LABEL, seatLiveState } from "../shared/seatLiveState";
import type { PocketChatTarget } from "./pocketStore";

const PORTRAIT_PX = 38;

function Identity({ icon, name, dot, detail }: { icon: ReactElement; name: string; dot?: string; detail: string }): ReactElement {
  return (
    <>
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="pcr-display truncate text-[15.5px] leading-tight text-ink">
          <IsolatedLabel text={name} />
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-[12px] leading-tight text-ink-soft">
          {dot ? <span aria-hidden="true" className={cx("size-2 flex-none rounded-full", dot)} /> : null}
          <span className="min-w-0 truncate">{detail}</span>
        </span>
      </span>
    </>
  );
}

function SeatIdentity({ seat, child }: { seat: SeatInstance; child: SubagentSummary | null }): ReactElement {
  const { t } = useI18n();
  const runtime = useRuntime(seat.seatId);
  const fullDetail = useGuildStore((state) => state.capabilities.runtimeDetail === "full");
  const state = seatLiveState(seat, runtime, child, fullDetail);
  const name = child?.nickname ?? seat.displayName;
  return (
    <Identity
      icon={<CharacterPortraitFrame as="span" family={seatVisualFamily(seat)} name={name} seatRole={child ? "worker" : seat.seatRole} size={PORTRAIT_PX} showCrown={false} framed={false} className="flex-none" />}
      name={name}
      dot={SEAT_LIVE_STATE_DOT[state]}
      detail={`${t(SEAT_LIVE_STATE_LABEL[state])} · ${child ? t("inspector.childOf", { name: seat.displayName }) : t(`seat.role.${seat.seatRole}`)}`}
    />
  );
}

function PodIdentity({ projectId }: { projectId: string }): ReactElement | null {
  const { t } = useI18n();
  const pod = usePod(projectId);
  const coordinator = useGuildStore((state) => projectCoordinator(state.snapshot, projectId));
  if (!pod) return null;
  return (
    <Identity
      icon={<PodShapeGlyph pod={pod} size={PORTRAIT_PX - 4} />}
      name={pod.name}
      detail={[t("roster.projectTalk"), coordinator?.displayName].filter(Boolean).join(" · ")}
    />
  );
}

/** What is left of the account behind this chat, one line per limit; a tap opens the full quota page. */
function QuotaButton({ seat }: { seat: SeatInstance }): ReactElement | null {
  const { t } = useI18n();
  const rows = useSeatQuota(seat).filter((entry) => entry.percentText !== null).slice(0, 2);
  if (rows.length === 0) return null;
  const label = `${t("ledgers.accountQuota")}: ${rows.map((entry) => entry.accessible).join("; ")}`;
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => useUiStore.getState().setStatsOpen(true, "quotas")}
      className="pcr-tabular flex min-h-11 flex-none flex-col justify-center gap-0.5 rounded-xl px-1.5 text-[11.5px] font-extrabold leading-tight focus-visible:outline-2 focus-visible:outline-sky"
    >
      {rows.map(({ row, label: limit, percentText }) => (
        <span key={row.key} className="flex justify-between gap-1.5">
          <span className="max-w-[6rem] truncate text-ink-muted">{limit}</span>
          <span className={quotaValueToneClass(row.remaining)}>{percentText}</span>
        </span>
      ))}
    </button>
  );
}

export function PocketChatHeader({ target, value, options, onChange }: {
  target: PocketChatTarget;
  value: string;
  options: readonly GuildSelectOption<string>[];
  onChange: (value: string) => void;
}): ReactElement {
  const { t } = useI18n();
  const seat = useSeat(target.kind === "pod" ? null : target.seatId);
  const child = useSubagent(target.kind === "child" ? target.seatId : null, target.kind === "child" ? target.childId : null);
  const coordinator = useGuildStore((state) => (target.kind === "pod" ? projectCoordinator(state.snapshot, target.projectId) : null));
  const quotaSeat = seat ?? coordinator;
  const profileLabel = seat ? t("inspector.openProfile", { name: seat.displayName }) : "";
  return (
    <>
      <div className="relative -mx-1.5 flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-xl px-1.5 focus-within:outline-2 focus-within:outline-sky">
        {target.kind === "pod" ? <PodIdentity projectId={target.projectId} /> : seat ? <SeatIdentity seat={seat} child={child} /> : null}
        <ChevronsUpDown size={17} aria-hidden="true" className="flex-none text-ink-muted" />
        <select
          aria-label={t("pocket.thread")}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          // 16px text: iOS zooms the page into a smaller field.
          className="absolute inset-0 size-full cursor-pointer appearance-none text-[16px] opacity-0"
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      {quotaSeat ? <QuotaButton seat={quotaSeat} /> : null}
      {seat ? (
        <GuildButton size="sm" variant="ghost" iconOnly aria-label={profileLabel} title={profileLabel} onClick={() => useUiStore.getState().openInspector(seat.seatId, { childId: null, tab: "profile" })}>
          <IdCard />
        </GuildButton>
      ) : null}
    </>
  );
}

/** Row under the prompt field: files, the agent's model and its approval mode. */
import type { SeatInstance } from "@acr/shared-types";
import { ChevronDown, Paperclip } from "lucide-react";
import type { ReactElement } from "react";
import { useRef, useState } from "react";

import { useI18n } from "../../../i18n";
import { healthFor, liveSessionContextFor, useGuildStore, useHarnessHealth, useRuntime } from "../../../stores";
import { APPROVAL_MODE_VISUALS, GuildButton, GuildPopover, ShapeGlyph, cx, toneClass } from "../../../ui";
import { SeatModelButton } from "../../agents";
import { approvalEffectText } from "../../shared/approvalModes";
import { useFormatters } from "../../shared/format";
import { WorkspaceCheckoutActionsMenu } from "../WorkspaceCheckoutActionsMenu";
import { ApprovalModeSwitcher } from "../SeatModeControls";

function ModeButton({ seat }: { seat: SeatInstance }): ReactElement {
  const { t, locale } = useI18n();
  const health = useHarnessHealth((state) => healthFor(state.health, seat.harness));
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const visual = APPROVAL_MODE_VISUALS[seat.approvalMode];
  const label = `${t("approvalMode.label")}: ${t(visual.labelKey)}`;
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        title={approvalEffectText(health, seat.approvalMode, t, locale)}
        onClick={() => setOpen((value) => !value)}
        className={cx("pcr-badge pcr-badge--outline min-w-0 shrink", toneClass(visual.tone), seat.approvalMode === "full_control" && "pcr-chip-hazard")}
      >
        <ShapeGlyph shape={visual.shape} size={12} className="flex-none" />
        <span className="min-w-0 truncate">{t(visual.labelKey)}</span>
        <ChevronDown size={12} strokeWidth={3} aria-hidden="true" className="flex-none" />
      </button>
      <GuildPopover open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} prefer="above" label={t("approvalMode.label")} className="w-[19rem]">
        <ApprovalModeSwitcher seat={seat} layout="menu" />
      </GuildPopover>
    </>
  );
}

const RING_RADIUS = 4.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function ContextFillPill({ seat, onPrefillCompact }: { seat: SeatInstance; onPrefillCompact: (() => void) | null }): ReactElement | null {
  const { t } = useI18n();
  const { compact } = useFormatters();
  const runtime = useRuntime(seat.seatId);
  const meter = useGuildStore((s) => liveSessionContextFor(s.ledgers, seat.seatId, runtime));
  const catalog = useGuildStore((s) => s.commandCatalogsBySeat[seat.seatId] ?? null);
  if (!meter || meter.contextWindowLimit <= 0) return null;

  const rawRatio = meter.fillRatio > 0 ? meter.fillRatio : meter.contextTokensUsed / meter.contextWindowLimit;
  const percent = Math.min(100, Math.max(0, Math.round(rawRatio * 100)));
  const canCompact = Boolean(
    onPrefillCompact &&
      catalog?.entries.some(
        (entry) =>
          entry.execClass !== "pty_only" &&
          entry.execClass !== "blocked" &&
          entry.nativeSpelling.toLowerCase() === "/compact",
      ),
  );
  const tooltip = t(canCompact ? "composer.contextFill.tooltip" : "composer.contextFill.tooltipNoCompact", {
    used: compact(meter.contextTokensUsed),
    limit: compact(meter.contextWindowLimit),
    percent,
  });
  const toneClasses =
    percent >= 88
      ? "border-rose/60 bg-rose/10 text-rose-deep"
      : percent >= 70
        ? "border-amber/60 bg-amber/10 text-amber-deep"
        : "border-gold/45 bg-parchment-elevated/70 text-ink-muted";
  const dashOffset = RING_CIRCUMFERENCE * (1 - percent / 100);
  const content = (
    <>
      <svg width={12} height={12} viewBox="0 0 12 12" aria-hidden="true" className="size-3 flex-none -rotate-90">
        <circle cx={6} cy={6} r={RING_RADIUS} fill="none" stroke="currentColor" strokeOpacity={0.22} strokeWidth={2} />
        <circle
          cx={6}
          cy={6}
          r={RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
        />
      </svg>
      <span className="tabular-nums">{t("composer.contextFill.label", { percent })}</span>
    </>
  );
  const sharedClass = cx(
    "ms-auto inline-flex h-6 flex-none items-center gap-1 rounded-full border px-2 text-[11px] font-bold leading-none transition-colors",
    toneClasses,
  );

  if (canCompact && onPrefillCompact) {
    return (
      <button
        type="button"
        title={tooltip}
        aria-label={tooltip}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onPrefillCompact}
        className={cx(sharedClass, "cursor-pointer hover:border-gold-deep hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky")}
      >
        {content}
      </button>
    );
  }
  return (
    <span title={tooltip} aria-label={tooltip} className={sharedClass}>
      {content}
    </span>
  );
}

function CheckoutPill({ seat }: { seat: SeatInstance }): ReactElement | null {
  const { t } = useI18n();
  const workspace = useRuntime(seat.seatId)?.workspace;
  const split = useGuildStore((s) => s.snapshot?.projects.find((pod) => pod.id === seat.projectId)?.useWorktrees);
  if (!workspace) return null;
  const kind = t(workspace.kind === "worktree" ? "composer.isolated" :
    workspace.kind === "repository" && split ? "composer.main" : "composer.shared");
  const label = [kind, workspace.branch].filter(Boolean).join(" · ");
  return <WorkspaceCheckoutActionsMenu projectId={seat.projectId} seatId={seat.seatId} label={label} path={workspace.displayPath} branch={workspace.branch} />;
}

export interface ComposerToolbarProps {
  seat: SeatInstance | null;
  onPickFiles: (() => void) | null;
  onPrefillCompact?: (() => void) | null;
}

export function ComposerToolbar({ seat, onPickFiles, onPrefillCompact = null }: ComposerToolbarProps): ReactElement | null {
  const { t } = useI18n();
  if (seat === null && onPickFiles === null) return null;
  return (
    <div role="group" aria-label={t("composer.toolbar")} className="flex min-w-0 items-center gap-1.5">
      {onPickFiles ? (
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("composer.files.add")} title={t("composer.files.add")} onClick={onPickFiles}>
          <Paperclip />
        </GuildButton>
      ) : null}
      {seat ? (
        <>
          <SeatModelButton seat={seat} prefer="above" className="shrink" />
          <ModeButton seat={seat} />
          <CheckoutPill seat={seat} />
          <ContextFillPill seat={seat} onPrefillCompact={onPrefillCompact} />
        </>
      ) : null}
    </div>
  );
}
